/**
 * 备份导出服务：分页拼接、完整性校验、失败语义、只读保证。
 *
 * 重点验证「不静默产出残缺文件」：条数不符 / 重复 id / 页不连续时必须整体失败。
 * 残缺的备份比没有备份更危险——它会让人误以为有退路。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const supabaseState = vi.hoisted(() => ({
  client: null as unknown,
  userName: 'tester',
  isReady: true,
}));

vi.mock('./supabaseService', () => ({
  supabaseService: {
    get client() {
      return supabaseState.client;
    },
    get userName() {
      return supabaseState.userName;
    },
    get isReady() {
      return supabaseState.isReady;
    },
  },
}));

import {
  BACKUP_MAX_RETRIES,
  BACKUP_PAGE_SIZE,
  BackupExportError,
  backupExportService,
  buildBackupJson,
  collectBackupData,
} from './backupExportService';

type Row = Record<string, unknown>;

interface PageResult {
  data: Row[] | null;
  error: { message?: string; code?: string } | null;
  count?: number | null;
}

interface Call {
  table: string;
  op: 'select' | 'insert' | 'upsert' | 'update' | 'delete';
  eq?: [string, unknown];
  orders: [string, unknown][];
  range?: [number, number];
  withCount: boolean;
}

/**
 * 假 PostgREST 客户端。
 * `pages[table]` 按页序号（= range 起点 / PAGE_SIZE）索引；
 * 每页可以是单个结果，或结果数组（用于模拟「首次失败、重试成功」）。
 * 任何写操作都会被记录，并在「只读保证」用例中判失败。
 */
function makeClient(pages: Record<string, (PageResult | PageResult[])[]>) {
  const calls: Call[] = [];
  const attempts: Record<string, number> = {};

  const next = (table: string, from: number): PageResult => {
    const pageIdx = Math.floor(from / BACKUP_PAGE_SIZE);
    const entry = (pages[table] ?? [])[pageIdx];
    if (entry === undefined) {
      return { data: [], error: null, count: null };
    }
    const key = `${table}:${pageIdx}`;
    const n = attempts[key] ?? 0;
    attempts[key] = n + 1;
    const list = Array.isArray(entry) ? entry : [entry];
    // 重试用尽后重复最后一条
    return list[Math.min(n, list.length - 1)];
  };

  const client = {
    from(table: string) {
      const call: Call = { table, op: 'select', orders: [], withCount: false };

      const builder = {
        select(_cols: string, opts?: { count?: string }) {
          call.op = 'select';
          call.withCount = opts?.count === 'exact';
          calls.push(call);
          return builder;
        },
        eq(col: string, val: unknown) {
          call.eq = [col, val];
          return builder;
        },
        order(col: string, opts: unknown) {
          call.orders.push([col, opts]);
          return builder;
        },
        range(from: number, to: number) {
          call.range = [from, to];
          return Promise.resolve(next(table, from));
        },
        // 写操作：备份服务绝不允许调用。返回 rejected 以便测试立刻暴露。
        insert() {
          call.op = 'insert';
          calls.push(call);
          return Promise.reject(new Error('备份服务不允许 insert'));
        },
        upsert() {
          call.op = 'upsert';
          calls.push(call);
          return Promise.reject(new Error('备份服务不允许 upsert'));
        },
        update() {
          call.op = 'update';
          calls.push(call);
          return Promise.reject(new Error('备份服务不允许 update'));
        },
        delete() {
          call.op = 'delete';
          calls.push(call);
          return Promise.reject(new Error('备份服务不允许 delete'));
        },
      };
      return builder;
    },
  };

  return { client, calls };
}

const sentenceRow = (i: number): Row => ({
  id: `id-${i}`,
  english: `sentence ${i}`,
  chinese: `句子 ${i}`,
  addedat: 1700000000000 + i,
  updatedat: 1700000000000 + i,
  stability: 1.5,
  tts_audio_path_el: null,
});

const fullPage = (start: number): Row[] =>
  Array.from({ length: BACKUP_PAGE_SIZE }, (_, k) => sentenceRow(start + k));

const statsRow: Row = { id: 'stats-1', user_name: 'tester', total_points: 100 };

beforeEach(() => {
  supabaseState.userName = 'tester';
  supabaseState.isReady = true;
  supabaseState.client = null;
  vi.useRealTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('collectBackupData：分页与拼接', () => {
  it('多页按顺序拼接，条数与 count 一致', async () => {
    const { client } = makeClient({
      sentences: [
        { data: fullPage(0), error: null, count: BACKUP_PAGE_SIZE + 3 },
        { data: [sentenceRow(BACKUP_PAGE_SIZE), sentenceRow(BACKUP_PAGE_SIZE + 1), sentenceRow(BACKUP_PAGE_SIZE + 2)], error: null },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const data = await collectBackupData();

    expect(data.sentences).toHaveLength(BACKUP_PAGE_SIZE + 3);
    expect(data.sentences[0].id).toBe('id-0');
    expect(data.sentences[BACKUP_PAGE_SIZE].id).toBe(`id-${BACKUP_PAGE_SIZE}`);
    expect(data.userStats).toHaveLength(1);
    expect(data.pages).toBe(3);
  });

  it('首页带 count: exact，后续页不带', async () => {
    const { client, calls } = makeClient({
      sentences: [
        { data: fullPage(0), error: null, count: BACKUP_PAGE_SIZE + 1 },
        { data: [sentenceRow(BACKUP_PAGE_SIZE)], error: null },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await collectBackupData();

    const sentenceCalls = calls.filter(c => c.table === 'sentences');
    expect(sentenceCalls[0].withCount).toBe(true);
    expect(sentenceCalls[1].withCount).toBe(false);
  });

  it('sentences 排序带 id 兜底（updatedat 不唯一，仅按它分页会漏行/重复）', async () => {
    const { client, calls } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 1 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await collectBackupData();

    const sentenceCall = calls.find(c => c.table === 'sentences')!;
    expect(sentenceCall.orders.map(o => o[0])).toEqual(['updatedat', 'id']);
  });

  it('user_stats 也带稳定排序（保证分页稳定）', async () => {
    const { client, calls } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 1 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await collectBackupData();

    const statsCall = calls.find(c => c.table === 'user_stats')!;
    expect(statsCall.orders.map(o => o[0])).toEqual(['user_name']);
  });

  it('按 username / user_name 过滤，不导其他用户数据', async () => {
    const { client, calls } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 1 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await collectBackupData();

    expect(calls.find(c => c.table === 'sentences')!.eq).toEqual(['username', 'tester']);
    expect(calls.find(c => c.table === 'user_stats')!.eq).toEqual(['user_name', 'tester']);
  });

  it('末页行数不足一页时正常结束', async () => {
    const { client } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 1 }],
      user_stats: [{ data: [], error: null, count: 0 }],
    });
    supabaseState.client = client;

    const data = await collectBackupData();
    expect(data.sentences).toHaveLength(1);
    expect(data.userStats).toHaveLength(0);
  });

  it('回调进度，携带已拉取与预期条数', async () => {
    const { client } = makeClient({
      sentences: [
        { data: fullPage(0), error: null, count: BACKUP_PAGE_SIZE + 1 },
        { data: [sentenceRow(BACKUP_PAGE_SIZE)], error: null },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const seen: { table: string; page: number; fetched: number; expected: number }[] = [];
    await collectBackupData(p => seen.push({ ...p }));

    expect(seen[0]).toMatchObject({ table: 'sentences', page: 1, fetched: BACKUP_PAGE_SIZE, expected: BACKUP_PAGE_SIZE + 1 });
    expect(seen[1]).toMatchObject({ table: 'sentences', page: 2, fetched: BACKUP_PAGE_SIZE + 1 });
    expect(seen[2]).toMatchObject({ table: 'user_stats', page: 1, fetched: 1, expected: 1 });
  });
});

describe('完整性校验：不通过即整体失败', () => {
  it('条数与 count 不符 → 抛 INTEGRITY，不产出数据', async () => {
    const { client } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 999 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await expect(collectBackupData()).rejects.toMatchObject({
      name: 'BackupExportError',
      code: 'INTEGRITY',
    });
  });

  it('服务端静默截断（每页都不足但 count 更大）→ 抛 INTEGRITY', async () => {
    const { client } = makeClient({
      sentences: [
        { data: [sentenceRow(0)], error: null, count: 5000 },
        { data: [], error: null },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await expect(collectBackupData()).rejects.toMatchObject({ code: 'INTEGRITY' });
  });

  it('出现重复 id（分页漂移）→ 抛 INTEGRITY', async () => {
    const { client } = makeClient({
      sentences: [
        { data: fullPage(0), error: null, count: BACKUP_PAGE_SIZE + 1 },
        // 第二页重复了第一页的某条
        { data: [sentenceRow(0)], error: null },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await expect(collectBackupData()).rejects.toMatchObject({ code: 'INTEGRITY' });
  });

  it('首页未返回 count → 抛 INTEGRITY（无法确认完整性）', async () => {
    const { client } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: null }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await expect(collectBackupData()).rejects.toMatchObject({ code: 'INTEGRITY' });
  });
});

describe('失败语义与重试', () => {
  /**
   * 用假定时器推进重试间隔。
   * 先把 pending 转成 settled，避免断言在定时器推进期间产生未处理拒绝。
   */
  const settle = async (pending: Promise<unknown>, advanceMs: number) => {
    const settled = pending.then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    await vi.advanceTimersByTimeAsync(advanceMs);
    return settled;
  };

  it('某页网络失败 → 重试后仍失败则整体失败', async () => {
    vi.useFakeTimers();
    const { client } = makeClient({
      sentences: [
        { data: fullPage(0), error: null, count: BACKUP_PAGE_SIZE + 1 },
        { data: null, error: { message: 'Failed to fetch' } },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const settled = await settle(collectBackupData(), 10000);

    expect(settled.ok).toBe(false);
    expect(settled.ok === false && settled.error).toMatchObject({
      name: 'BackupExportError',
      code: 'NETWORK',
    });
    vi.useRealTimers();
  });

  it('重试成功后正常完成', async () => {
    vi.useFakeTimers();
    const { client } = makeClient({
      sentences: [
        [
          { data: null, error: { message: 'Failed to fetch' } },
          { data: [sentenceRow(0)], error: null, count: 1 },
        ],
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const settled = await settle(collectBackupData(), 10000);

    expect(settled.ok).toBe(true);
    expect(settled.ok && (settled.value as { sentences: Row[] }).sentences).toHaveLength(1);
    vi.useRealTimers();
  });

  it('重试次数不超过上限', async () => {
    vi.useFakeTimers();
    const { client, calls } = makeClient({
      sentences: [{ data: null, error: { message: 'Failed to fetch' } }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const settled = await settle(collectBackupData(), 20000);

    expect(settled.ok).toBe(false);
    expect(calls.filter(c => c.table === 'sentences')).toHaveLength(BACKUP_MAX_RETRIES + 1);
    vi.useRealTimers();
  });

  it('权限错误不重试（重试只会浪费时间）', async () => {
    const { client, calls } = makeClient({
      sentences: [{ data: null, error: { message: 'permission denied for table sentences', code: '42501' } }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await expect(collectBackupData()).rejects.toMatchObject({ code: 'PERMISSION' });
    expect(calls.filter(c => c.table === 'sentences')).toHaveLength(1);
  });

  it('项目暂停错误给出 Resume 指引', async () => {
    const { client } = makeClient({
      sentences: [{ data: null, error: { message: 'Project is paused', code: '503' } }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const error = await collectBackupData().then(
      () => null,
      (e: unknown) => e as BackupExportError
    );
    expect(error).not.toBeNull();
    expect(error?.code).toBe('PAUSED');
    expect(error?.hint).toContain('Resume');
  });

  it('云同步未就绪 → NOT_READY，不发任何请求', async () => {
    const { client, calls } = makeClient({});
    supabaseState.client = client;
    supabaseState.isReady = false;

    await expect(collectBackupData()).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(calls).toHaveLength(0);
  });
});

describe('只读保证', () => {
  it('全程只出现 select，无任何写操作', async () => {
    const { client, calls } = makeClient({
      sentences: [
        { data: fullPage(0), error: null, count: BACKUP_PAGE_SIZE + 1 },
        { data: [sentenceRow(BACKUP_PAGE_SIZE)], error: null },
      ],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    await collectBackupData();

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.op === 'select')).toBe(true);
  });
});

describe('JSON 输出', () => {
  it('保留原始字段名、类型与 null，meta.counts 与实际一致', async () => {
    const { client } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 1 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const data = await collectBackupData();
    const parsed = JSON.parse(buildBackupJson(data));

    expect(parsed.meta.counts).toEqual({ sentences: 1, user_stats: 1 });
    expect(parsed.meta.userName).toBe('tester');
    expect(parsed.meta.schemaVersion).toBe(1);
    expect(parsed.sentences[0].tts_audio_path_el).toBeNull();
    expect(typeof parsed.sentences[0].stability).toBe('number');
    expect(parsed.user_stats[0].total_points).toBe(100);
  });
});

describe('backupExportService：落地与命名', () => {
  it('JSON 文件名带日期与条数，且成功落地', async () => {
    const { client } = makeClient({
      sentences: [{ data: [sentenceRow(0), sentenceRow(1)], error: null, count: 2 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const createObjectURL = vi.fn(() => 'blob:mock');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('navigator', { ...navigator, share: undefined, canShare: undefined });

    const result = await backupExportService.exportJson();

    expect(result.filename).toMatch(/^D3S_Backup_\d{4}-\d{2}-\d{2}_2条\.json$/);
    expect(result.sentenceCount).toBe(2);
    expect(result.statsCount).toBe(1);
    expect(result.byteSize).toBeGreaterThan(0);
    expect(click).toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it('校验不通过时不落地任何文件', async () => {
    const { client } = makeClient({
      sentences: [{ data: [sentenceRow(0)], error: null, count: 999 }],
      user_stats: [{ data: [statsRow], error: null, count: 1 }],
    });
    supabaseState.client = client;

    const createObjectURL = vi.fn(() => 'blob:mock');
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await expect(backupExportService.exportJson()).rejects.toMatchObject({ code: 'INTEGRITY' });
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});

/**
 * Supabase 全量备份导出服务（纯只读）。
 *
 * 定位：免费版 Supabase 没有自动备份（Free 计划 Automatic backups / PITR 均为 Not included），
 * 本服务提供一条手动、只读的灾备导出路径，防「数据被清空 / 表被 drop」。
 *
 * 关键约束（改动前请先读）：
 *   1. **只读**。本文件只允许出现 `select`。不 insert / upsert / update / delete，
 *      不触碰 dbService（本地 IndexedDB）、syncQueueService、deviceService.canUploadSync()。
 *      只读查询不产生 WAL，对免费版 2 GB 固定磁盘最友好；桌面端（downloadOnly）也能正常执行。
 *   2. **不复用 `fetchCloudSentences`**（supabaseService.ts:659）。原因有三：
 *        - 它是 private，外部拿不到；
 *        - 它服务于 syncSentencesWithFreshData，其返回的 deletedLocalIds 会被
 *          SyncContext.tsx:73 / storageSyncService.ts:137 执行 dbService.delete（真删本地）；
 *        - 它按 english.toLowerCase() 建 Map 去重，会丢行——备份必须逐行原样导出。
 *      本服务改用公开 getter `supabaseService.client` / `supabaseService.userName` 直接查询。
 *   3. **不静默产出残缺文件**。条数 / 重复 id / 页连续性三项校验任一不通过即整体失败，
 *      不生成任何文件。残缺的备份比没有备份更危险——它会让人误以为有退路。
 *   4. **排序必须带唯一键兜底**。updatedat 不唯一，仅按它做 range 分页会在边界漏行或重复，
 *      所以固定用 (updatedat, id) 双键。
 */

import { supabaseService } from './supabaseService';

/** 备份文件结构版本。将来字段语义变化时递增，便于识别旧文件。 */
export const BACKUP_SCHEMA_VERSION = 1;

/**
 * 单页条数。刻意远小于服务端 Max Rows（当前 5000），
 * 避免备份建立在「上限刚好够」之上——那正是本次要防的截断问题。
 */
export const BACKUP_PAGE_SIZE = 1000;

/** 分页硬上限，防止服务端异常导致死循环。对应 5 万条。 */
export const BACKUP_MAX_PAGES = 50;

/** 单页失败后的重试次数（不含首次）。重试是幂等的：只是重发同一 range 请求。 */
export const BACKUP_MAX_RETRIES = 2;

/** 重试间隔（毫秒）。 */
export const BACKUP_RETRY_DELAY = 2000;

export type BackupErrorCode =
  | 'NOT_READY'
  | 'PERMISSION'
  | 'PAUSED'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'INTEGRITY'
  | 'UNKNOWN';

export class BackupExportError extends Error {
  readonly code: BackupErrorCode;
  readonly hint: string;

  constructor(code: BackupErrorCode, message: string, hint: string = '') {
    super(message);
    this.name = 'BackupExportError';
    this.code = code;
    this.hint = hint;
  }
}

export interface BackupProgress {
  /** 当前正在拉取的表 */
  table: 'sentences' | 'user_stats';
  /** 已完成的页序号（从 1 开始） */
  page: number;
  /** 本表已累计行数 */
  fetched: number;
  /** 本表服务端声明的总行数（首页 count: 'exact' 拿到） */
  expected: number;
}

export interface BackupData {
  userName: string;
  exportedAt: Date;
  sentences: Record<string, unknown>[];
  userStats: Record<string, unknown>[];
}

export interface BackupExportResult {
  filename: string;
  /** 行数与体积，用于 UI 回显与肉眼核对 */
  sentenceCount: number;
  statsCount: number;
  byteSize: number;
  /** 本次实际请求的页数 */
  pages: number;
}

/** 数据库原始行。刻意不套 CloudSentenceData：备份要反映库里的真实列，而不是 TS 接口。 */
type DbRow = Record<string, unknown>;

/** 时间戳字段：Excel 中额外渲染可读列，原始数值列保留。 */
const TIMESTAMP_FIELDS = ['addedat', 'updatedat', 'nextreviewdate', 'lastreviewedat', 'learnedat'] as const;

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 归一化 PostgREST / 网络错误，供 UI 给出可操作提示。 */
function classifyError(error: { message?: string; code?: string } | null | undefined): BackupExportError {
  const raw = error?.message || '未知错误';
  const code = error?.code || '';
  const lower = `${raw} ${code}`.toLowerCase();

  if (code === '42501' || lower.includes('permission denied') || lower.includes('row-level security')) {
    return new BackupExportError(
      'PERMISSION',
      `云端拒绝读取：${raw}`,
      '请检查 Supabase 的 RLS 策略与 anon 角色的 GRANT。'
    );
  }
  if (lower.includes('paused') || lower.includes('project is not active') || code === '503') {
    return new BackupExportError(
      'PAUSED',
      `项目可能已被暂停：${raw}`,
      '免费版闲置 1 周会自动暂停，请前往 Supabase 控制台 Resume 后重试。'
    );
  }
  if (lower.includes('超时') || lower.includes('timeout') || lower.includes('timed out')) {
    return new BackupExportError(
      'TIMEOUT',
      `请求超时：${raw}`,
      '网络较慢，可稍后重试。导出不会产生残缺文件。'
    );
  }
  if (lower.includes('failed to fetch') || lower.includes('network') || lower.includes('networkerror')) {
    return new BackupExportError(
      'NETWORK',
      `网络异常：${raw}`,
      '请检查网络后重试。若项目已闲置超过 1 周，也可能是被暂停了。'
    );
  }
  return new BackupExportError('UNKNOWN', `导出失败：${raw}`);
}

/** 只有瞬时错误才值得重试。权限/暂停/校验类错误重试只会浪费时间。 */
function isRetryable(error: BackupExportError): boolean {
  return error.code === 'TIMEOUT' || error.code === 'NETWORK' || error.code === 'UNKNOWN';
}

/**
 * 拉取单页。带有限重试；重试只重发同一 range，不产生重复数据。
 * 首页额外带 count: 'exact'，用于后续完整性校验。
 */
async function fetchPage(
  table: 'sentences' | 'user_stats',
  from: number,
  to: number,
  withCount: boolean
): Promise<{ rows: DbRow[]; count: number | null }> {
  const client = supabaseService.client;
  if (!client) {
    throw new BackupExportError('NOT_READY', '云同步未配置', '请先在设置页配置 Supabase 连接。');
  }

  let lastError: BackupExportError | null = null;

  for (let attempt = 0; attempt <= BACKUP_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await delay(BACKUP_RETRY_DELAY);
    }

    let query = client
      .from(table)
      .select('*', withCount ? { count: 'exact' } : undefined)
      .eq(table === 'sentences' ? 'username' : 'user_name', supabaseService.userName);

    // 稳定排序：updatedat 不唯一，必须补 id 兜底，否则 range 分页会在边界漏行/重复。
    // user_stats 按 user_name 排序（该列一定存在，且查询已按它过滤），保证分页稳定。
    if (table === 'sentences') {
      query = query.order('updatedat', { ascending: true }).order('id', { ascending: true });
    } else {
      query = query.order('user_name', { ascending: true });
    }

    const { data, error, count } = await query.range(from, to);

    if (error) {
      lastError = classifyError(error);
      if (!isRetryable(lastError)) {
        throw lastError;
      }
      continue;
    }

    return { rows: (data ?? []) as DbRow[], count: count ?? null };
  }

  throw lastError ?? new BackupExportError('UNKNOWN', '导出失败：未知错误');
}

/** 拉取一张表的全部行，并在返回前完成完整性校验。 */
async function fetchTable(
  table: 'sentences' | 'user_stats',
  onProgress?: (p: BackupProgress) => void
): Promise<{ rows: DbRow[]; pages: number }> {
  const rows: DbRow[] = [];
  const seenIds = new Set<string>();
  // expectedCount 只在首页校验通过后赋值；用独立变量避免 number | null 泄漏到进度回调
  let expectedCount: number | null = null;
  let pages = 0;

  for (let page = 0; page < BACKUP_MAX_PAGES; page++) {
    const from = page * BACKUP_PAGE_SIZE;
    const to = from + BACKUP_PAGE_SIZE - 1;
    const result = await fetchPage(table, from, to, page === 0);
    pages = page + 1;

    if (page === 0) {
      if (result.count === null) {
        throw new BackupExportError(
          'INTEGRITY',
          `${table} 未返回总行数，无法校验完整性`,
          '已中止导出，避免产出无法确认完整性的备份。'
        );
      }
      expectedCount = result.count;
    }

    for (const row of result.rows) {
      const id = row.id;
      if (typeof id === 'string' && id) {
        if (seenIds.has(id)) {
          throw new BackupExportError(
            'INTEGRITY',
            `${table} 出现重复 id（${id}），分页可能发生漂移`,
            '已中止导出。导出期间云端数据可能被修改，请重试。'
          );
        }
        seenIds.add(id);
      }
      rows.push(row);
    }

    if (expectedCount !== null) {
      onProgress?.({ table, page: pages, fetched: rows.length, expected: expectedCount });
    }

    // 末页：行数不足一页即结束
    if (result.rows.length < BACKUP_PAGE_SIZE) {
      break;
    }

    if (page === BACKUP_MAX_PAGES - 1) {
      throw new BackupExportError(
        'INTEGRITY',
        `${table} 超过分页上限（${BACKUP_MAX_PAGES} 页），疑似服务端异常`,
        '已中止导出，避免产出残缺备份。'
      );
    }
  }

  if (expectedCount !== null && rows.length !== expectedCount) {
    throw new BackupExportError(
      'INTEGRITY',
      `${table} 条数不符：服务端声明 ${expectedCount} 条，实际拉到 ${rows.length} 条`,
      '已中止导出，避免产出残缺备份。请重试。'
    );
  }

  return { rows, pages };
}

/**
 * 拉取备份所需的全部云端数据。
 * 范围刻意只含 sentences + user_stats；排除音频、sync_signals、performance_metrics、
 * daily_selections、dictation_records 以及本地独有的 d3s_* 数据。
 */
export async function collectBackupData(onProgress?: (p: BackupProgress) => void): Promise<BackupData & { pages: number }> {
  if (!supabaseService.isReady) {
    throw new BackupExportError('NOT_READY', '云同步未配置或未就绪', '请先在设置页配置 Supabase 连接并填写同步用户名。');
  }

  const sentencesResult = await fetchTable('sentences', onProgress);
  const statsResult = await fetchTable('user_stats', onProgress);

  return {
    userName: supabaseService.userName,
    exportedAt: new Date(),
    sentences: sentencesResult.rows,
    userStats: statsResult.rows,
    pages: sentencesResult.pages + statsResult.pages,
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

function formatLocalDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDateForFilename(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** JSON 备份内容。字段名、类型、null 全部原样保留，不做任何转换。 */
export function buildBackupJson(data: BackupData): string {
  return JSON.stringify(
    {
      meta: {
        schemaVersion: BACKUP_SCHEMA_VERSION,
        app: 'daily-three-sentences',
        exportedAt: data.exportedAt.toISOString(),
        exportedAtLocal: formatLocalDateTime(data.exportedAt),
        userName: data.userName,
        source: 'supabase',
        counts: {
          sentences: data.sentences.length,
          user_stats: data.userStats.length,
        },
        note: '只读备份。不含音频、sync_signals、performance_metrics、daily_selections、dictation_records 及本地独有数据。',
      },
      sentences: data.sentences,
      user_stats: data.userStats,
    },
    null,
    2
  );
}

/**
 * Excel 可读副本。
 * 保真度限制（xlsx 0.18.5 社区版）：null 与空串不可区分、浮点可能截断。
 * 因此时间戳额外渲染可读列，原始数值列保留。Excel 不可用于恢复，JSON 才是权威备份。
 */
export async function buildBackupWorkbook(data: BackupData): Promise<ArrayBuffer> {
  const XLSX = await import('xlsx');

  const metaSheet = XLSX.utils.json_to_sheet([
    { 项目: '结构版本', 值: BACKUP_SCHEMA_VERSION },
    { 项目: '应用', 值: 'daily-three-sentences' },
    { 项目: '导出时间（UTC）', 值: data.exportedAt.toISOString() },
    { 项目: '导出时间（本地）', 值: formatLocalDateTime(data.exportedAt) },
    { 项目: '同步用户名', 值: data.userName },
    { 项目: 'sentences 条数', 值: data.sentences.length },
    { 项目: 'user_stats 条数', 值: data.userStats.length },
    { 项目: '说明', 值: '只读备份。Excel 仅供查看，JSON 才是权威备份。' },
  ]);

  const toSheetRows = (rows: DbRow[], withReadableTime: boolean): DbRow[] =>
    rows.map(row => {
      const out: DbRow = { ...row };
      if (withReadableTime) {
        for (const field of TIMESTAMP_FIELDS) {
          const v = row[field];
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            out[`${field}_可读`] = formatLocalDateTime(new Date(v));
          }
        }
      }
      return out;
    });

  const sentencesSheet = XLSX.utils.json_to_sheet(toSheetRows(data.sentences, true));
  const statsSheet = XLSX.utils.json_to_sheet(toSheetRows(data.userStats, false));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, metaSheet, '备份信息');
  XLSX.utils.book_append_sheet(wb, sentencesSheet, 'Sentences');
  XLSX.utils.book_append_sheet(wb, statsSheet, 'UserStats');

  return XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
}

function buildFilename(data: BackupData, ext: 'json' | 'xlsx'): string {
  return `D3S_Backup_${formatDateForFilename(data.exportedAt)}_${data.sentences.length}条.${ext}`;
}

/**
 * 落地文件。优先 navigator.share（移动端），降级 <a download>。
 * 与 ManagePage.tsx:1016-1034 的既有模式保持一致。
 */
async function deliver(blob: Blob, filename: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.share && navigator.canShare) {
    try {
      const file = new File([blob], filename, { type: blob.type });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: '数据备份导出' });
        return;
      }
    } catch {
      // 用户取消或分享失败 → 降级为直接下载
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function runExport(
  format: 'json' | 'xlsx',
  onProgress?: (p: BackupProgress) => void
): Promise<BackupExportResult> {
  const data = await collectBackupData(onProgress);
  const filename = buildFilename(data, format);

  const blob =
    format === 'json'
      ? new Blob([buildBackupJson(data)], { type: 'application/json;charset=utf-8' })
      : new Blob([await buildBackupWorkbook(data)], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });

  await deliver(blob, filename);

  return {
    filename,
    sentenceCount: data.sentences.length,
    statsCount: data.userStats.length,
    byteSize: blob.size,
    pages: data.pages,
  };
}

export const backupExportService = {
  /** 导出 JSON（权威备份，保留类型与 null） */
  exportJson: (onProgress?: (p: BackupProgress) => void) => runExport('json', onProgress),
  /** 导出 Excel（可读副本，不可用于恢复） */
  exportExcel: (onProgress?: (p: BackupProgress) => void) => runExport('xlsx', onProgress),
};

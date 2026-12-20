/**
 * 桶清单快照单元测试。
 *
 * 守的是一条边界：「清单拉不到」不等于「桶里没有」。拉取失败必须返回 { ok: false }，
 * 由调用方回退到逐条探测，绝不能返回一个空清单让调用方误以为桶是空的。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  supabase: { isReady: true, userName: 'tester', client: null as unknown },
  list: vi.fn(),
}));

vi.mock('./supabaseService', () => ({ supabaseService: state.supabase }));

import { getBucketSnapshot, invalidateBucketSnapshot, resetBucketSnapshotForTests } from './ttsBucketIndex';

const PREFIXES = ['elevenlabs/', 'elevenlabs/v2/', 'minimax/'];

const page = (names: string[]) => ({ data: names.map(name => ({ name, id: `id-${name}` })), error: null });

const useClient = () => {
  state.supabase.client = { storage: { from: () => ({ list: state.list }) } };
};

describe('ttsBucketIndex 桶清单快照', () => {
  beforeEach(() => {
    resetBucketSnapshotForTests();
    state.list.mockReset();
    state.supabase.isReady = true;
    state.supabase.client = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('三个前缀各拉一次，文件夹占位条目不计入', async () => {
    useClient();
    state.list.mockImplementation(async (prefix: string) => {
      if (prefix === 'elevenlabs/') return { data: [{ name: 'v2', id: null }, { name: 'old.mp3', id: 'a' }], error: null };
      if (prefix === 'elevenlabs/v2/') return page(['new.wav']);
      return page(['mm.mp3']);
    });

    const snapshot = await getBucketSnapshot();

    expect(state.list).toHaveBeenCalledTimes(3);
    expect(state.list.mock.calls.map(c => c[0])).toEqual(PREFIXES);
    expect(snapshot.ok && Array.from(snapshot.paths)).toEqual([
      'elevenlabs/old.mp3', 'elevenlabs/v2/new.wav', 'minimax/mm.mp3',
    ]);
  });

  it('单页满 1000 条时继续翻页', async () => {
    useClient();
    const first = Array.from({ length: 1000 }, (_, i) => `f${i}.wav`);
    let v2Calls = 0;
    state.list.mockImplementation(async (prefix: string) => {
      if (prefix !== 'elevenlabs/v2/') return page([]);
      v2Calls++;
      return v2Calls === 1 ? page(first) : page(['extra.wav']);
    });

    const snapshot = await getBucketSnapshot();

    const v2Offsets = state.list.mock.calls.filter(c => c[0] === 'elevenlabs/v2/');
    expect(v2Offsets.map(c => c[1].offset)).toEqual([0, 1000]);
    expect(snapshot.ok && snapshot.paths.size).toBe(1001);
  });

  it('list 报错 → { ok: false }（不可用），不返回空清单', async () => {
    useClient();
    state.list.mockResolvedValue({ data: null, error: { message: 'Forbidden' } });

    const snapshot = await getBucketSnapshot();

    expect(snapshot).toEqual({ ok: false });
  });

  it('list 抛异常 → { ok: false }', async () => {
    useClient();
    state.list.mockRejectedValue(new Error('network down'));

    expect(await getBucketSnapshot()).toEqual({ ok: false });
  });

  it('list 挂死超过时间上限 → { ok: false }', async () => {
    vi.useFakeTimers();
    useClient();
    state.list.mockImplementation(() => new Promise(() => {}));

    const pending = getBucketSnapshot();
    await vi.advanceTimersByTimeAsync(8001);

    expect(await pending).toEqual({ ok: false });
  });

  it('未配置云端 / 未登录 → { ok: false }', async () => {
    state.supabase.client = null;
    expect(await getBucketSnapshot()).toEqual({ ok: false });
  });

  it('有效期内复用缓存，不重复拉取', async () => {
    useClient();
    state.list.mockResolvedValue(page([]));

    await getBucketSnapshot();
    await getBucketSnapshot();

    expect(state.list).toHaveBeenCalledTimes(3);
  });

  it('invalidate 后下一次重新拉取', async () => {
    useClient();
    state.list.mockResolvedValue(page([]));

    await getBucketSnapshot();
    invalidateBucketSnapshot();
    await getBucketSnapshot();

    expect(state.list).toHaveBeenCalledTimes(6);
  });

  it('并发调用共享同一次拉取', async () => {
    useClient();
    state.list.mockResolvedValue(page([]));

    await Promise.all([getBucketSnapshot(), getBucketSnapshot(), getBucketSnapshot()]);

    expect(state.list).toHaveBeenCalledTimes(3);
  });
});

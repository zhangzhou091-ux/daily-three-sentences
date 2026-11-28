/**
 * 弱网：云端登记查询（lookupCloudAudioPaths）的 10 秒预算。
 *
 * 修复前：网络断掉时每次要等包装器的 30 秒响应头超时；响应头到了、数据卡住时没有上限。
 * 修复后：最多 10 秒。超时必须归「无法确认」（unconfirmed），绝不能归「查到没有」（none）——
 * 否则守卫会以为云端没有这条音频，放行重复生成。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const localFindByEnglish = vi.fn();
/** (signal) => Promise<{ data, error }>，模拟查询链的 .single() */
const cloudSingle = vi.fn();
const abortSignal = vi.fn();

vi.mock('./dbService', () => ({
  dbService: {
    findByEnglish: (...args: unknown[]) => localFindByEnglish(...args),
    put: vi.fn(async () => undefined),
  },
}));

vi.mock('./supabaseService', () => ({
  supabaseService: {
    isReady: true,
    userName: 'tester',
    client: {
      from: () => ({
        select: () => ({
          ilike: () => ({
            limit: () => ({
              abortSignal: (signal: AbortSignal) => {
                abortSignal(signal);
                return { eq: () => ({ single: () => cloudSingle(signal) }) };
              },
            }),
          }),
        }),
      }),
    },
  },
}));

import { lookupCloudAudioPaths } from './cloudAudioPaths';

const TEXT = 'Hello world';
const LOOKUP_TIMEOUT_MS = 10000;

describe('lookupCloudAudioPaths：云端登记查询的预算', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localFindByEnglish.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('查到登记 → found（预算不改变正常路径）', async () => {
    cloudSingle.mockResolvedValue({ data: { tts_audio_path_el: 'elevenlabs/v2/a.wav', tts_audio_path_mm: null }, error: null });
    expect(await lookupCloudAudioPaths(TEXT)).toEqual({ status: 'found', pathEl: 'elevenlabs/v2/a.wav', pathMm: null });
    expect(abortSignal).toHaveBeenCalledTimes(1);
    expect(abortSignal.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
  });

  it('云端明确 0 行（PGRST116）→ 查到没有', async () => {
    cloudSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } });
    expect(await lookupCloudAudioPaths(TEXT)).toEqual({ status: 'none' });
  });

  it('数据卡住：10 秒后被切断，归「无法确认」，不是「查到没有」', async () => {
    vi.useFakeTimers();
    // 响应头到了、数据卡住：请求被中止时，PostgREST 把异常转成 { data: null, error: { code: '' } }
    cloudSingle.mockImplementation((signal: AbortSignal) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ data: null, error: { code: '', message: 'AbortError: The operation was aborted.' } }), { once: true });
    }));

    let outcome: { status: string } | null = null;
    const pending = lookupCloudAudioPaths(TEXT).then(r => {
      outcome = { status: r.status };
    });

    await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS - 1);
    expect(outcome).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(outcome).toEqual({ status: 'unconfirmed' });
  });

  it('响应头一直不到：10 秒后归「无法确认」（不再是 30 秒）', async () => {
    vi.useFakeTimers();
    // 请求挂死、直到被中止才以 AbortError 抛出
    cloudSingle.mockImplementation((signal: AbortSignal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));

    let outcome: { status: string } | null = null;
    const started = Date.now();
    let settledAt = -1;
    const pending = lookupCloudAudioPaths(TEXT).then(r => {
      outcome = { status: r.status };
      settledAt = Date.now() - started;
    });

    await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS - 1);
    expect(outcome).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(outcome).toEqual({ status: 'unconfirmed' });
    expect(settledAt).toBe(LOOKUP_TIMEOUT_MS);
  });
});

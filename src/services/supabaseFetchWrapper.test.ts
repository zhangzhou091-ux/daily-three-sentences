/**
 * 弱网：Supabase fetch 包装器转发调用方的中止信号。
 *
 * 修复前包装器写死自己的信号，调用方传入的信号被丢弃——各下载点的 10 秒预算传不到网络层。
 * 本文件两部分：
 *   1. 包装器本身（4 条）
 *   2. 经真实 Supabase 客户端（storage-js / postgrest-js）走完整链路（2 条），
 *      证明信号确实能穿过 SDK 到达底层 fetch。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { fetchWithTimeout } from './supabaseService';
import { getSupabaseConfig } from '../constants';

const TIMEOUT = getSupabaseConfig().TIMEOUT;
const URL_REST = 'https://demo.supabase.co/rest/v1/sentences';

type Seen = { url: string; signal: AbortSignal | null | undefined };

/** 底层 fetch 收到的每一个信号 */
const seen: Seen[] = [];

/** headers-never：响应头一直不到；body-hangs：响应头立即到，读数据直到被中止才结束 */
let mode: 'headers-never' | 'body-hangs' = 'headers-never';

/**
 * 真实 fetch 以 DOMException（属于 Error）拒绝。jsdom 的 DOMException 不算 Error 的实例，
 * 而包装器按 `instanceof Error` 判断中止原因，所以这里用 Error 模拟浏览器的行为。
 */
class AbortError extends Error {
  name = 'AbortError';
}

const abortError = () => new AbortError('Aborted');

const nativeFetch = vi.fn((url: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
  const signal = init?.signal ?? undefined;
  seen.push({ url: String(url), signal });
  if (signal?.aborted) return Promise.reject(abortError());

  // 读数据：直到请求被中止，以 AbortError 结束（与真实 fetch 一致）
  const body = () => new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });

  return new Promise<Response>((resolve, reject) => {
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    if (mode === 'headers-never') return;
    resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: (name: string) => (name === 'content-type' ? 'application/json' : null) },
      text: body,
      json: body,
      blob: body,
    } as unknown as Response);
  });
});

const makeClient = () =>
  createClient('https://demo.supabase.co', 'anon-key', {
    global: {
      fetch: (url, options) => fetchWithTimeout(url, options || {}, TIMEOUT),
    },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

describe('fetchWithTimeout：转发调用方的中止信号', () => {
  beforeEach(() => {
    seen.length = 0;
    nativeFetch.mockClear();
    mode = 'headers-never';
    vi.stubGlobal('fetch', nativeFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('调用方中途中止 → 发到网络层的信号变为已中止', async () => {
    const caller = new AbortController();
    const pending = fetchWithTimeout(URL_REST, { signal: caller.signal });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    expect(nativeFetch).toHaveBeenCalledTimes(1);
    const wire = seen[0].signal;
    expect(wire).toBeInstanceOf(AbortSignal);
    expect(wire).not.toBe(caller.signal);
    expect(wire?.aborted).toBe(false);

    caller.abort();

    expect(wire?.aborted).toBe(true);
    await assertion;
  });

  it('调用方一开始就中止 → 原生 fetch 没被调用，直接以 AbortError 结束', async () => {
    const caller = new AbortController();
    caller.abort();

    await expect(fetchWithTimeout(URL_REST, { signal: caller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(nativeFetch).not.toHaveBeenCalled();
  });

  it('不传信号 → 行为不变：响应头超时仍是 30 秒', async () => {
    vi.useFakeTimers();
    const pending = fetchWithTimeout(URL_REST, {});
    const assertion = expect(pending).rejects.toThrow(`请求超时 (${TIMEOUT}ms)`);
    let settled = false;
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    // 超时由包装器自己的定时器触发：中止的是发给网络层的信号
    expect(seen[0].signal?.aborted).toBe(true);
  });

  it('响应头已到、调用方中止 → 读数据的 Promise 在中止后结束', async () => {
    mode = 'body-hangs';
    const caller = new AbortController();
    const response = await fetchWithTimeout(URL_REST, { signal: caller.signal });

    const reading = response.blob();
    const assertion = expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    caller.abort();

    await assertion;
  });
});

describe('经真实 Supabase 客户端：信号穿过 SDK 到达底层 fetch', () => {
  beforeEach(() => {
    seen.length = 0;
    nativeFetch.mockClear();
    mode = 'body-hangs';
    vi.stubGlobal('fetch', nativeFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('Storage 下载 .download(path, {}, { signal})：调用方中止能中断读数据', async () => {
    const client = makeClient();
    const caller = new AbortController();

    const pending = client.storage.from('tts-audio-cache').download('elevenlabs/v2/a.wav', {}, { signal: caller.signal });
    // storage-js 被中止时直接以 AbortError 拒绝；产品的 downloadByPathDetailed 用 catch 接住并归为失败
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].url).toContain('/storage/v1/object/');
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
    expect(seen[0].signal?.aborted).toBe(false);

    caller.abort();

    expect(seen[0].signal?.aborted).toBe(true);
    await assertion;
  });

  it('PostgREST 查询 .abortSignal(signal)：中止后的错误码是空串，不是 PGRST116（不会被当成「查到没有」）', async () => {
    const client = makeClient();
    const caller = new AbortController();

    const pending = client
      .from('sentences')
      .select('tts_audio_path_el, tts_audio_path_mm')
      .ilike('english', 'hello')
      .limit(1)
      .abortSignal(caller.signal)
      .single();
    const assertion = expect(pending).resolves.toMatchObject({ data: null, error: { code: '' } });

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].url).toContain('/rest/v1/sentences');
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);

    caller.abort();

    expect(seen[0].signal?.aborted).toBe(true);
    await assertion;
  });
});

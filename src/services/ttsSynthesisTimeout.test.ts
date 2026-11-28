/**
 * 弱网：合成接口六个方法「响应头已到、数据卡住」的超时用例。
 *
 * 背景：请求分两步——先收响应头，再收数据。修复前计时器在响应头到达时就停，数据卡住会一直等。
 * 修复后两段各自计时：响应头预算不变，读数据统一 BODY_READ_TIMEOUT_MS（30 秒）。
 *
 * 各方法的真实上限（响应头预算 + 数据预算）：
 *   ElevenLabs speak（good 网络）50 秒 / MiniMax speak 60 秒
 *   ElevenLabs fetchAudioBlob 50 秒 / MiniMax fetchAudioBlob 60 秒
 *   ElevenLabs fetchVoices 38 秒 / MiniMax validateApiKey 45 秒
 *
 * 网络质量固定为 good：连通性探测的 HEAD 请求由桩立即回应（延迟远低于 800ms 阈值）。
 * 全部用假计时器推进，「秒」都是假时钟上的时间。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const elGet = vi.fn();
const elGetStale = vi.fn();
const elPut = vi.fn();

vi.mock('./elevenLabsCacheService', () => ({
  elevenLabsCacheService: {
    get: (...args: unknown[]) => elGet(...args),
    getStale: (...args: unknown[]) => elGetStale(...args),
    put: (...args: unknown[]) => elPut(...args),
    findByText: vi.fn(async () => null),
    formatSize: (n: number) => `${n} B`,
  },
}));

vi.mock('./ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    get: vi.fn(async () => null),
    put: vi.fn(async () => true),
    checkCloudAudioExists: vi.fn(async () => ({ exists: false })),
  },
}));

vi.mock('./audioUnlockService', () => ({
  isIOSAudio: () => false,
}));

const EL_TTS = 'https://api.elevenlabs.io/v1/text-to-speech/';
const EL_VOICES = 'https://api.elevenlabs.io/v1/voices';
const MM_TTS = 'https://api.minimaxi.com/v1/t2a_v2';

const AUDIO_BYTES = new Uint8Array([1, 2, 3, 4]);
const AUDIO_HEX = '01020304';
const API_VOICES = [{ voice_id: 'voice-from-api', name: 'API Voice' }];

/** headersMs：响应头多久到；bodyMs：数据多久读完。'stuck' 表示永远不来，直到请求被中止 */
type Plan = { headersMs: number | 'stuck'; bodyMs: number | 'stuck'; status?: number };
let plan: Plan = { headersMs: 0, bodyMs: 0, status: 200 };

/** 发到网络层的全部中止信号：成功结束后它们都不应再被中止 */
const seenSignals: AbortSignal[] = [];

type PlanValue<T> = { ms: number | 'stuck'; produce: () => T };

/** 到点给出值；'stuck' 则一直等到请求被中止，以 AbortError 结束（与真实 fetch 一致） */
const delayed = <T>(stage: PlanValue<T>, signal: AbortSignal | undefined): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const fail = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal?.aborted) {
      fail();
      return;
    }
    signal?.addEventListener('abort', fail, { once: true });
    if (stage.ms === 'stuck') return;
    const timer = setTimeout(() => {
      try {
        resolve(stage.produce());
      } catch (err) {
        reject(err);
      }
    }, stage.ms);
    // 被中止后不用再留着这个定时器
    signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
  });

const installNetwork = () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      if (signal) seenSignals.push(signal);

      // ElevenLabs 的网络质量探测（HEAD）：立即回应 → good
      if (init?.method === 'HEAD') {
        return { ok: true, status: 200, headers: { get: (): string | null => null } };
      }

      await delayed({ ms: plan.headersMs, produce: () => undefined }, signal);
      const status = plan.status ?? 200;
      const base = { ok: status < 400, status, headers: { get: (): string | null => null } };
      const body = <T>(produce: () => T) => delayed({ ms: plan.bodyMs, produce }, signal);

      if (url.startsWith(EL_TTS)) {
        return { ...base, text: () => body(() => '{"detail":{"message":"server error"}}'), blob: () => body(() => new Blob([AUDIO_BYTES], { type: 'audio/mpeg' })) };
      }
      if (url === EL_VOICES) {
        return { ...base, json: () => body(() => ({ voices: API_VOICES })) };
      }
      if (url === MM_TTS) {
        return {
          ...base,
          json: () => body(() => (status < 400 ? { base_resp: { status_code: 0 }, data: { audio: AUDIO_HEX } } : { base_resp: { status_msg: 'bad key' } })),
        };
      }
      throw new Error(`意外的请求 ${url}`);
    })
  );
};

// ── Audio 桩：src 赋值后异步触发 oncanplay；play() 成功后触发 onended ──
let playBehavior: 'ok' | 'refuse' = 'ok';

class FakeAudio {
  oncanplay: (() => void) | null = null;
  onloadeddata: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onpause: (() => void) | null = null;
  preload = '';
  loop = false;
  playbackRate = 1;
  crossOrigin = '';
  readyState = 4;
  paused = true;
  duration = 1;
  currentSrc = '';
  error: MediaError | null = null;
  private _src = '';

  async play(): Promise<void> {
    if (playBehavior === 'refuse') {
      throw new DOMException('播放被拒绝', 'NotAllowedError');
    }
    queueMicrotask(() => this.onended?.());
  }

  load(): void {}
  pause(): void {}
  removeAttribute(): void {}

  set src(value: string) {
    this._src = value;
    if (value) queueMicrotask(() => this.oncanplay?.());
  }
  get src(): string {
    return this._src;
  }
}

// ── 假时钟上观察一个 Promise：何时结束、结果是什么 ──
type Watch<T> = { done: boolean; at: number; value: T | undefined; error: unknown };

const watch = <T>(p: Promise<T>): Watch<T> => {
  const w: Watch<T> = { done: false, at: -1, value: undefined, error: undefined };
  p.then(
    v => {
      w.done = true;
      w.at = Date.now() - t0;
      w.value = v;
    },
    e => {
      w.done = true;
      w.at = Date.now() - t0;
      w.error = e;
    }
  );
  return w;
};

const STEP_MS = 25;

/** 用例起点对应的假时钟时刻（毫秒） */
let t0 = 0;

/** 推进到 w 结束或到达 untilMs */
const drive = async <T>(w: Watch<T>, untilMs: number): Promise<void> => {
  while (!w.done && Date.now() - t0 < untilMs) {
    await vi.advanceTimersByTimeAsync(STEP_MS);
  }
  if (!w.done) throw new Error(`${untilMs}ms 内没有结束`);
};

const outcome = <T>(w: Watch<T>): T => {
  if (!w.done) throw new Error('尚未结束');
  if (w.error !== undefined) throw w.error;
  return w.value as T;
};

/** 断言：请求在 [earliestMs, limitMs] 内结束（按它真正结束的那一刻算），并返回结果 */
const settleWithin = async <T>(w: Watch<T>, limitMs: number, earliestMs: number): Promise<T> => {
  await drive(w, limitMs);
  expect(w.at).toBeGreaterThanOrEqual(earliestMs);
  expect(w.at).toBeLessThanOrEqual(limitMs);
  return outcome(w);
};

/** 推进 ms 后仍未结束 */
const stillPendingAfter = async <T>(w: Watch<T>, ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  expect(w.done).toBe(false);
};

const load = async () => {
  // 每个用例一份新的模块实例：语音列表缓存、请求去重表等模块级状态互不串扰
  vi.resetModules();
  const [{ elevenLabsService }, { minimaxTtsService }] = await Promise.all([import('./elevenLabsService'), import('./minimaxTtsService')]);
  return { el: elevenLabsService, mm: minimaxTtsService };
};

type Services = Awaited<ReturnType<typeof load>>;

const EL_KEY = 'sk_test_key';
const EL_VOICE = 'voice-el';
const MM_KEY = 'mm_key';
const MM_VOICE = 'voice-mm';

/** 六个方法各调一次，返回各自的观察对象 */
const runSix = async (s: Services, text: string) => {
  const elTimeout = vi.fn();
  const mmTimeout = vi.fn();
  return {
    elSpeak: watch(s.el.speak(`el speak ${text}`, EL_KEY, EL_VOICE)),
    mmSpeak: watch(s.mm.speak(`mm speak ${text}`, MM_KEY, MM_VOICE)),
    elFetch: watch(s.el.fetchAudioBlob(`el fetch ${text}`, EL_KEY, EL_VOICE, 'eleven_v3', { onTimeout: elTimeout })),
    mmFetch: watch(s.mm.fetchAudioBlob(`mm fetch ${text}`, MM_KEY, MM_VOICE, undefined, { onTimeout: mmTimeout })),
    voices: watch(s.el.fetchVoices(EL_KEY)),
    validate: watch(s.mm.validateApiKey(MM_KEY)),
    elTimeout,
    mmTimeout,
  };
};

type SixRun = ReturnType<typeof runSix> extends Promise<infer R> ? R : never;

const expectSixSucceeded = (r: SixRun) => {
  expect(outcome(r.elSpeak)).toEqual({ success: true, fromCache: false });
  expect(outcome(r.mmSpeak)).toEqual({ success: true });
  const elBlob = outcome(r.elFetch);
  expect(elBlob).toBeInstanceOf(Blob);
  expect((elBlob as Blob).size).toBe(AUDIO_BYTES.byteLength);
  const mmBlob = outcome(r.mmFetch);
  expect(mmBlob).toBeInstanceOf(Blob);
  expect((mmBlob as Blob).size).toBe(AUDIO_BYTES.byteLength);
  expect(outcome(r.voices)).toEqual(API_VOICES);
  expect(outcome(r.validate)).toEqual({ valid: true });
  expect(r.elTimeout).not.toHaveBeenCalled();
  expect(r.mmTimeout).not.toHaveBeenCalled();
};

describe('合成接口：响应头已到、数据卡住', () => {
  const hadObjectUrl = typeof URL.createObjectURL === 'function';

  beforeAll(() => {
    if (!hadObjectUrl) {
      URL.createObjectURL = () => 'blob:mock';
      URL.revokeObjectURL = () => {};
    }
  });

  afterAll(() => {
    if (!hadObjectUrl) {
      delete (URL as unknown as Record<string, unknown>).createObjectURL;
      delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('Audio', FakeAudio);
    installNetwork();
    t0 = Date.now();
    seenSignals.length = 0;
    playBehavior = 'ok';
    plan = { headersMs: 0, bodyMs: 0, status: 200 };
    elGet.mockResolvedValue(null);
    elGetStale.mockResolvedValue(null);
    elPut.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('ElevenLabs speak：数据卡住 → 50 秒内结束，归「请求超时」，不是「播放失败」', async () => {
    const s = await load();
    // 响应头在第 19 秒才到（预算 20 秒），之后数据卡住（预算 30 秒）
    plan = { headersMs: 19000, bodyMs: 'stuck' };
    const w = watch(s.el.speak('data stuck el speak', EL_KEY, EL_VOICE));

    await vi.advanceTimersByTimeAsync(48999);
    expect(w.done).toBe(false);

    const result = await settleWithin(w, 50000, 49000);
    expect(result.success).toBe(false);
    expect(result.error).toBe('请求超时（30秒），请检查网络连接');
    expect(result.error).not.toContain('播放失败');
    // 数据阶段超时也会去试陈旧缓存（增强：有可播的旧音频就播出来）
    expect(elGetStale).toHaveBeenCalled();
  });

  it('ElevenLabs speak：错误体卡住 → 返回「请求超时」，不是「API 错误」', async () => {
    const s = await load();
    plan = { headersMs: 0, bodyMs: 'stuck', status: 500 };
    const w = watch(s.el.speak('error body stuck', EL_KEY, EL_VOICE));

    await stillPendingAfter(w, 29999);

    const result = await settleWithin(w, 30000, 30000);
    expect(result.success).toBe(false);
    expect(result.error).toBe('请求超时（30秒），请检查网络连接');
    expect(result.error).not.toContain('API 错误');
  });

  it('MiniMax speak：数据卡住 → 60 秒内结束，归「请求超时」', async () => {
    const s = await load();
    // 响应头在第 29 秒才到（预算 30 秒），之后数据卡住（预算 30 秒）
    plan = { headersMs: 29000, bodyMs: 'stuck' };
    const w = watch(s.mm.speak('data stuck mm speak', MM_KEY, MM_VOICE));

    await vi.advanceTimersByTimeAsync(58999);
    expect(w.done).toBe(false);

    const result = await settleWithin(w, 60000, 59000);
    expect(result).toEqual({ success: false, error: '请求超时，请检查网络连接后重试' });
  });

  it('ElevenLabs fetchAudioBlob：数据卡住 → 50 秒内返回 null，onTimeout 被调 1 次', async () => {
    const s = await load();
    plan = { headersMs: 19000, bodyMs: 'stuck' };
    const onTimeout = vi.fn();
    const w = watch(s.el.fetchAudioBlob('data stuck el fetch', EL_KEY, EL_VOICE, 'eleven_v3', { onTimeout }));

    await stillPendingAfter(w, 48999);

    expect(await settleWithin(w, 50000, 49000)).toBeNull();
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('MiniMax fetchAudioBlob：数据卡住 → 60 秒内返回 null，onTimeout 被调 1 次', async () => {
    const s = await load();
    plan = { headersMs: 29000, bodyMs: 'stuck' };
    const onTimeout = vi.fn();
    const w = watch(s.mm.fetchAudioBlob('data stuck mm fetch', MM_KEY, MM_VOICE, undefined, { onTimeout }));

    await stillPendingAfter(w, 58999);

    expect(await settleWithin(w, 60000, 59000)).toBeNull();
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('ElevenLabs fetchVoices：数据卡住 → 38 秒内返回预设列表', async () => {
    const s = await load();
    // 响应头在第 7 秒才到（预算 8 秒），之后数据卡住
    plan = { headersMs: 7000, bodyMs: 'stuck' };
    const w = watch(s.el.fetchVoices(EL_KEY));

    await stillPendingAfter(w, 36999);

    const voices = await settleWithin(w, 38000, 37000);
    expect(voices.length).toBeGreaterThan(0);
    expect(voices.map(v => v.voice_id)).not.toContain('voice-from-api');
  });

  it('MiniMax validateApiKey：数据卡住 → 45 秒内返回「验证请求超时」', async () => {
    const s = await load();
    // 响应头在第 14 秒才到（预算 15 秒），之后数据卡住
    plan = { headersMs: 14000, bodyMs: 'stuck' };
    const w = watch(s.mm.validateApiKey(MM_KEY));

    await stillPendingAfter(w, 43999);

    expect(await settleWithin(w, 45000, 44000)).toEqual({ valid: false, error: '验证请求超时，请检查网络连接' });
  });

  it('对照：响应头一直不到 → 各按响应头预算超时，文案与修复前相同', async () => {
    const s = await load();
    plan = { headersMs: 'stuck', bodyMs: 'stuck' };
    const r = await runSix(s, 'headers stuck');

    // ElevenLabs：speak 20 秒、fetchAudioBlob 20 秒、fetchVoices 8 秒
    expect(await settleWithin(r.elSpeak, 20000, 20000)).toEqual({ success: false, error: '请求超时（20秒），请检查网络连接' });
    expect(await settleWithin(r.elFetch, 20000, 20000)).toBeNull();
    expect(r.elTimeout).toHaveBeenCalledTimes(1);
    const voices = await settleWithin(r.voices, 8000, 8000);
    expect(voices.map(v => v.voice_id)).not.toContain('voice-from-api');

    // MiniMax：speak 30 秒、fetchAudioBlob 30 秒、validateApiKey 15 秒
    expect(await settleWithin(r.mmSpeak, 30000, 30000)).toEqual({ success: false, error: '请求超时，请检查网络连接后重试' });
    expect(await settleWithin(r.mmFetch, 30000, 30000)).toBeNull();
    expect(r.mmTimeout).toHaveBeenCalledTimes(1);
    expect(await settleWithin(r.validate, 15000, 15000)).toEqual({ valid: false, error: '验证请求超时，请检查网络连接' });

    // 六个方法都在各自响应头预算内结束（最长的 MiniMax 30 秒）
    expect(Date.now() - t0).toBe(30000);
  });

  it('对照：数据读得慢但在 30 秒内读完 → 六个方法照常成功，之后也不会被误中止', async () => {
    const s = await load();
    plan = { headersMs: 0, bodyMs: 10000 };
    const r = await runSix(s, 'slow body');

    await drive(r.elSpeak, 11000);
    expectSixSucceeded(r);

    // 90 秒长于任何一段预算：请求已成功结束，不应再有定时器去中止信号
    await vi.advanceTimersByTimeAsync(90000);
    expect(seenSignals.filter(signal => signal.aborted)).toHaveLength(0);
  });

  it('对照：正常返回 → 六个方法照常成功', async () => {
    const s = await load();
    const r = await runSix(s, 'normal');

    await drive(r.elSpeak, 1000);
    expectSixSucceeded(r);

    await vi.advanceTimersByTimeAsync(90000);
    expect(seenSignals.filter(signal => signal.aborted)).toHaveLength(0);
  });

  it('对照：播放被浏览器拒绝 → 返回「播放失败」，不是「请求超时」', async () => {
    const s = await load();
    playBehavior = 'refuse';

    const elResult = await settleWithin(watch(s.el.speak('play refused el', EL_KEY, EL_VOICE)), 1e9, 0);
    expect(elResult.success).toBe(false);
    expect(elResult.error).toMatch(/^播放失败/);
    expect(elResult.error).not.toContain('请求超时');

    const mmResult = await settleWithin(watch(s.mm.speak('play refused mm', MM_KEY, MM_VOICE)), 1e9, 0);
    expect(mmResult).toEqual({ success: false, error: '请先点击页面后重试（浏览器安全策略）' });
  });
});

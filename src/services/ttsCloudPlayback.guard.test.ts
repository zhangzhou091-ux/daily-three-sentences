/**
 * 引擎服务层的「云端音频播放失败」守卫。
 *
 * 场景：ttsCloudCacheService.get（按哈希路径）下载成功 = 云端存在的正面证明。
 * 此时若播放失败（iOS 音频会话被占用等），不得再调合成接口——否则每次重试都消耗一次额度，
 * 且新生成的音频同样播不出。
 *
 * 对照：本地缓存播放失败不是云端证据，仍允许走合成接口（本地缓存分支不改）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const elLocalGet = vi.fn();
const elLocalGetStale = vi.fn();
const elLocalPut = vi.fn();
/** 云端按哈希路径的下载 / 上传（两个引擎服务共用同一个模拟） */
const cloudGet = vi.fn();
const cloudPut = vi.fn();

vi.mock('./elevenLabsCacheService', () => ({
  elevenLabsCacheService: {
    get: (...args: unknown[]) => elLocalGet(...args),
    getStale: (...args: unknown[]) => elLocalGetStale(...args),
    put: (...args: unknown[]) => elLocalPut(...args),
    formatSize: () => '1.0 KB',
  },
}));

vi.mock('./ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    get: (...args: unknown[]) => cloudGet(...args),
    put: (...args: unknown[]) => cloudPut(...args),
  },
}));

/**
 * 播放被浏览器拒绝的 Audio 桩：src 赋值 / load() 后触发 oncanplay，play() 以 NotAllowedError 拒绝。
 * 服务层在非 iOS 上会显式调用 load()，所以 load() 也要触发一次。
 */
class RefusingAudio {
  oncanplay: (() => void) | null = null;
  onloadeddata: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onpause: (() => void) | null = null;
  preload = '';
  loop = false;
  volume = 1;
  crossOrigin = '';
  playbackRate = 1;
  currentTime = 0;
  readyState = 4;
  paused = true;
  duration = 1;
  error: { code: number } | null = null;
  private _src = '';
  set src(value: string) {
    this._src = value;
    queueMicrotask(() => this.onloadeddata?.());
    queueMicrotask(() => this.oncanplay?.());
  }
  get src() { return this._src; }
  get currentSrc() { return this._src; }
  play(): Promise<void> {
    return Promise.reject(new DOMException('The play() request was interrupted', 'NotAllowedError'));
  }
  pause() {}
  load() {
    queueMicrotask(() => this.onloadeddata?.());
    queueMicrotask(() => this.oncanplay?.());
  }
  removeAttribute() {}
}

const AUDIO = new Blob(['audio'], { type: 'audio/mpeg' });

/** 合成接口调用记录；/v1/voices 是网络质量探测，不计入 */
const synthCalls: string[] = [];
const fetchMock = vi.fn(async (url: string) => {
  if (typeof url === 'string' && url.includes('/v1/voices')) {
    return { ok: true, status: 200, headers: new Headers() } as unknown as Response;
  }
  synthCalls.push(url);
  return {
    ok: false,
    status: 500,
    headers: new Headers(),
    text: async () => 'server error',
    json: async () => ({}),
  } as unknown as Response;
});

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const originalFetch = globalThis.fetch;

const installPlaybackStub = () => {
  vi.stubGlobal('Audio', RefusingAudio);
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
};

const restorePlaybackStub = () => {
  vi.unstubAllGlobals();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
};

describe('ElevenLabs 服务层 › 云端音频播放失败', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthCalls.length = 0;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    installPlaybackStub();
    elLocalGet.mockResolvedValue(null);
    elLocalGetStale.mockResolvedValue(null);
    elLocalPut.mockResolvedValue(undefined);
    cloudPut.mockResolvedValue(true);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    restorePlaybackStub();
  });

  it('云端按哈希路径取回、播放被拒绝 → 返回失败，合成接口 0 次', async () => {
    cloudGet.mockResolvedValue(AUDIO);

    const result = await elevenLabsService.speak('Cloud sentence that cannot be played', 'sk_test', 'voice-1');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR });
    expect(cloudGet).toHaveBeenCalledTimes(1);
    expect(synthCalls).toHaveLength(0);
  });

  it('本地缓存播放失败不是云端证据 → 仍可调合成接口', async () => {
    elLocalGet.mockResolvedValue(AUDIO);
    cloudGet.mockResolvedValue(null);

    const result = await elevenLabsService.speak('Local sentence that cannot be played', 'sk_test', 'voice-1');

    expect(synthCalls.length).toBeGreaterThanOrEqual(1);
    expect(synthCalls[0]).toContain('/v1/text-to-speech/voice-1');
    expect(result.error).not.toBe(CLOUD_AUDIO_PLAY_FAILED_ERROR);
  });

  it('本地与云端都没有 → 调合成接口（行为不变）', async () => {
    cloudGet.mockResolvedValue(null);

    await elevenLabsService.speak('Brand new sentence', 'sk_test', 'voice-1');

    expect(synthCalls.length).toBeGreaterThanOrEqual(1);
  });
});

describe('MiniMax 服务层 › 云端音频播放失败', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthCalls.length = 0;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    installPlaybackStub();
    cloudGet.mockResolvedValue(null);
    cloudPut.mockResolvedValue(true);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    restorePlaybackStub();
  });

  it('云端按哈希路径取回、播放被拒绝 → 返回失败，合成接口 0 次', async () => {
    cloudGet.mockResolvedValue(AUDIO);

    const result = await minimaxTtsService.speak('MiniMax cloud sentence that cannot be played', 'sk_test', 'voice-1');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR });
    expect(cloudGet).toHaveBeenCalledTimes(1);
    expect(synthCalls).toHaveLength(0);
  });

  it('云端没有 → 调合成接口（行为不变）', async () => {
    cloudGet.mockResolvedValue(null);

    await minimaxTtsService.speak('MiniMax brand new sentence', 'sk_test', 'voice-1');

    expect(synthCalls.length).toBeGreaterThanOrEqual(1);
    expect(synthCalls[0]).toContain('/v1/t2a_v2');
  });
});

import { elevenLabsService } from './elevenLabsService';
import { minimaxTtsService } from './minimaxTtsService';
import { CLOUD_AUDIO_PLAY_FAILED_ERROR } from './ttsGuardMessages';

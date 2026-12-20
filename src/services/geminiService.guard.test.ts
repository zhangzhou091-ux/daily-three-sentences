/**
 * v3.1 播放守卫单元测试：第 3 项（耐心下载）、第 4 项（HEAD-blocked）、第 1 项（预取·下载版）。
 *
 * 被测对象是 geminiService 里「即将调 TTS API 之前」的那段决策，全部依赖整体模拟，
 * 只验证三件事：何时绝不调合成接口、何时放行、预取在任何情况下都不调合成接口。
 *
 * 耐心下载有真实的轮间退避（0.5s + 1.5s），所以走完整预算的用例各需约 2 秒，属预期。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const downloadDetailed = vi.fn();
const downloadPublic = vi.fn();
const verifyDetailed = vi.fn();
const clearMetadata = vi.fn();
const downloadByPath = vi.fn();
const updateAudioPath = vi.fn();
const resolveUnregistered = vi.fn();
const elSpeak = vi.fn();
const elFetch = vi.fn();
const mmSpeak = vi.fn();
const mmFetch = vi.fn();
const edgeSpeak = vi.fn();
const localFindByEnglish = vi.fn();
const cloudSingle = vi.fn();
const playBlob = vi.fn();
const cacheGet = vi.fn();

const state = {
  settings: {} as Record<string, unknown>,
  playerActivated: false,
};

vi.mock('./ttsCloudCacheService', () => ({
  escapeLikePattern: (text: string) => text.replace(/[%_]/g, '\\$&'),
  ttsCloudCacheService: {
    downloadByPathDetailed: (...args: unknown[]) => downloadDetailed(...args),
    downloadViaPublicUrl: (...args: unknown[]) => downloadPublic(...args),
    verifyFileExistsDetailed: (...args: unknown[]) => verifyDetailed(...args),
    // 真实实现是 async，总会返回 Promise；替身同步返回 undefined 会让后面的 .catch 抛错
    clearSentenceAudioMetadata: async (...args: unknown[]) => { clearMetadata(...args); },
    downloadByPath: (...args: unknown[]) => downloadByPath(...args),
    // A4 孤儿自愈：哈希命中后补写 sentences 表登记
    updateSentenceAudioPath: (...args: unknown[]) => updateAudioPath(...args),
    // 桶清单：未设定返回值时返回 undefined，守卫按「用不上」回退到逐条探测
    resolveUnregisteredAudio: (...args: unknown[]) => resolveUnregistered(...args),
    getAnyEngine: vi.fn(async () => null),
  },
}));

// 登记查询默认走真实实现；只有「守卫内部意外出错」的用例会让它抛错，用来冲进守卫最外层的 catch
vi.mock('./cloudAudioPaths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cloudAudioPaths')>();
  return { ...actual, lookupCloudAudioPaths: vi.fn(actual.lookupCloudAudioPaths) };
});

vi.mock('./elevenLabsService', () => ({
  getModelIdForEngine: () => 'eleven_multilingual_v2',
  // 与真实实现保持一致：按路径找旧录音时要把每个模型的路径都找一遍
  EL_MODEL_VARIANTS: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
  // 与真实实现保持一致：geminiService 用它判断「是否 ElevenLabs 系引擎」
  isElevenLabsEngine: (engine: string) =>
    engine === 'elevenlabs' || engine === 'eleven_multilingual_v2' || engine === 'eleven_v4',
  getElevenLabsEngineLabel: (engine: string) => {
    if (engine === 'eleven_multilingual_v2') return 'ElevenLabs Multilingual V2';
    if (engine === 'eleven_v4') return 'ElevenLabs v4';
    return 'ElevenLabs';
  },
  elevenLabsService: {
    getDefaultVoiceId: () => 'voice-el',
    getDefaultVoice: () => 'voice-el',
    speak: (...args: unknown[]) => elSpeak(...args),
    fetchAudioBlob: (...args: unknown[]) => elFetch(...args),
  },
}));

vi.mock('./minimaxTtsService', () => ({
  minimaxTtsService: {
    getDefaultVoiceId: () => 'voice-mm',
    getCachedAudio: vi.fn(async () => null),
    findByText: vi.fn(async () => null),
    setCachedAudio: vi.fn(async () => undefined),
    speak: (...args: unknown[]) => mmSpeak(...args),
    fetchAudioBlob: (...args: unknown[]) => mmFetch(...args),
  },
}));

vi.mock('./edgeTtsService', () => ({
  edgeTtsService: {
    getDefaultVoice: () => 'en-US-AvaMultilingualNeural',
    speechRateToSSML: () => '',
    speak: (...args: unknown[]) => edgeSpeak(...args),
    fetchAudioBlob: vi.fn(),
  },
}));

vi.mock('./storage', () => ({
  storageService: { getSettings: () => state.settings },
}));

vi.mock('./mediaSessionService', () => ({
  mediaSessionService: new Proxy({}, { get: () => vi.fn() }),
}));

vi.mock('./continuousAudioPlayer', () => ({
  continuousAudioPlayer: {
    isActivated: () => state.playerActivated,
    playBlob: (...args: unknown[]) => playBlob(...args),
    getAudioElement: () => ({ loop: false, playbackRate: 1 }),
    stop: vi.fn(),
  },
}));

vi.mock('./dbService', () => ({
  dbService: { findByEnglish: (...args: unknown[]) => localFindByEnglish(...args), put: vi.fn() },
}));

vi.mock('./elevenLabsCacheService', () => ({
  elevenLabsCacheService: { get: (...args: unknown[]) => cacheGet(...args), findByText: vi.fn(async () => null), put: vi.fn() },
}));

vi.mock('./cryptoService', () => ({
  cryptoService: { decrypt: vi.fn(async (v: string) => v) },
}));

vi.mock('./supabaseService', () => ({
  supabaseService: {
    client: {
      from: () => ({
        select: () => ({
          // abortSignal：登记查询现在带 10 秒预算（2.4b），链上多这一环
          ilike: () => ({ limit: () => ({ abortSignal: () => ({ eq: () => ({ single: () => cloudSingle() }) }) }) }),
        }),
      }),
    },
    userName: 'tester',
  },
}));

import { geminiService, CLOUD_AUDIO_BLOCKED_ERROR, CLOUD_AUDIO_PLAY_FAILED_ERROR, CLOUD_AUDIO_UNCONFIRMED_ERROR } from './geminiService';
import { generateHashAudioPath, lookupCloudAudioPaths } from './cloudAudioPaths';
import { supabaseService } from './supabaseService';
import { forgetHashNotFound } from './ttsHashCandidates';

const lookupPaths = vi.mocked(lookupCloudAudioPaths);

const EL_PATH = 'elevenlabs/v2/sentence.wav';
const AUDIO = new Blob(['audio'], { type: 'audio/wav' });

/** 当前测试设置下（ ElevenLabs 选型、默认音色、模型 eleven_multilingual_v2 ）按哈希推算的路径 */
const hashElPath = (text: string) => generateHashAudioPath(text, 'voice-el', 'elevenlabs', 'eleven_multilingual_v2');
const hashMmPath = (text: string) => generateHashAudioPath(text, 'voice-mm', 'minimax');
/** 同一句在另外两个 ElevenLabs 模型下的哈希路径（旧录音可能是它们生成的） */
const hashElV3Path = (text: string) => generateHashAudioPath(text, 'voice-el', 'elevenlabs', 'eleven_v3');
const hashElV4Path = (text: string) => generateHashAudioPath(text, 'voice-el', 'elevenlabs', 'eleven_v4');

/**
 * 播放被浏览器拒绝的 Audio 桩（jsdom 没有 Audio）：
 * src 赋值后触发 oncanplay，play() 以 NotAllowedError 拒绝——模拟 iOS 音频会话被占用等「音频环境坏」的情形。
 */
class RefusingAudio {
  oncanplay: (() => void) | null = null;
  onloadeddata: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  preload = '';
  loop = false;
  playbackRate = 1;
  readyState = 4;
  paused = true;
  duration = 1;
  error: MediaError | null = null;
  private _src = '';
  set src(value: string) {
    this._src = value;
    queueMicrotask(() => this.oncanplay?.());
  }
  get src() { return this._src; }
  play(): Promise<void> {
    return Promise.reject(new DOMException('The play() request was interrupted', 'NotAllowedError'));
  }
  pause() {}
  load() {}
  removeAttribute() {}
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

const useElevenLabs = () => {
  state.settings = {
    ttsEngine: 'elevenlabs',
    speechRate: 1,
    elevenLabsApiKey: 'test-key',
    elevenLabsVoiceId: '',
    minimaxApiKey: 'test-key',
    minimaxVoiceId: '',
  };
};

const networkFailsEverything = () => {
  downloadByPath.mockResolvedValue(null);
  downloadDetailed.mockResolvedValue({ error: true });
  downloadPublic.mockResolvedValue(null);
};

/** 模拟「请求挂死」的下载：只有 signal 被中止（或进来时已中止）才以 failureValue 返回 */
const hangingDownload = (failureValue: unknown) => (_path: string, signal?: AbortSignal) => new Promise(resolve => {
  if (!signal || signal.aborted) { resolve(failureValue); return; }
  const timer = setTimeout(() => resolve(failureValue), 60000);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(failureValue); });
});

describe('播放守卫 › HEAD-blocked（第 4 项）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = false;
    networkFailsEverything();
    cloudSingle.mockResolvedValue({ data: null, error: null });
    elSpeak.mockResolvedValue({ success: true });
    edgeSpeak.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('云端已有 + 下载全部失败 + 探测确认存在 → 拦截，绝不调合成接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const result = await geminiService.speak('Sentence that exists in the cloud');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('拦截前跑满耐心下载：3 轮 ×（SDK → 直链），不是 1 次就放弃', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const started = Date.now();
    await geminiService.speak('Patient download runs all rounds');

    expect(downloadDetailed).toHaveBeenCalledTimes(3);
    expect(downloadPublic).toHaveBeenCalledTimes(3);
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it('登记在手 + 下载全部失败 + 探测无法确认（unknown）→ 不生成（分不清是取不回还是登记是孤儿），不清登记', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('unknown');

    const result = await geminiService.speak('Sentence whose existence cannot be confirmed');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('探测本身抛异常 → 按无法确认处理，守卫不崩，不生成', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockRejectedValue(new TypeError('Failed to fetch'));

    const result = await geminiService.speak('Sentence whose probe throws');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('登记在手 + 探测无法确认 + 免费引擎（EdgeTTS）→ 照常生成，拦截只会白白制造静音', async () => {
    state.settings.ttsEngine = 'edgeTts';
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('unknown');

    const result = await geminiService.speak('Edge TTS sentence whose probe is unknown');

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('登记在手 + 探测无法确认 → 取音频（fetchAudioBlob）返回 null，不调合成接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('unknown');

    const blob = await geminiService.fetchAudioBlob('Fetch blob whose probe is unknown');

    expect(blob).toBeNull();
    expect(elFetch).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
  });

  it('拦截记忆：登记在手被「无法确认」拦下后，同一句 30 秒内再次进入 → 立即返回，不重复下载', async () => {
    const text = 'Registered sentence remembered as unconfirmed';
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('unknown');

    const first = await geminiService.speak(text);
    const downloadsAfterFirst = downloadDetailed.mock.calls.length;
    const second = await geminiService.speak(text);

    expect(first).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(second).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(downloadsAfterFirst).toBeGreaterThan(0);
    expect(downloadDetailed).toHaveBeenCalledTimes(downloadsAfterFirst);
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('登记在手 + 下载全部失败 + 探测确认不存在 → 清陈旧元数据后放行（合法自愈不被误伤）', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('notFound');

    const result = await geminiService.speak('Registered sentence whose probe confirms it is gone');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    expect(clearMetadata).toHaveBeenCalledWith('Registered sentence whose probe confirms it is gone', 'elevenlabs');
  });

  it('确认孤儿（404）→ 清陈旧元数据后放行（合法自愈），不做存在性探测', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const result = await geminiService.speak('Sentence whose cloud file is gone');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    expect(clearMetadata).toHaveBeenCalledWith('Sentence whose cloud file is gone', 'elevenlabs');
    expect(verifyDetailed).not.toHaveBeenCalled();
  });

  it('前两轮失败、第三轮才取回 → 直接播放，不调合成接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadDetailed.mockResolvedValueOnce({ error: true }).mockResolvedValueOnce({ error: true }).mockResolvedValue({ blob: AUDIO });
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Sentence recovered on a later round');

    expect(result).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
  });

  it('直链兜底取回 → 播放，不调合成接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadPublic.mockResolvedValue(AUDIO);
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Sentence recovered via public url');

    expect(result).toEqual({ success: true });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(downloadPublic).toHaveBeenCalledTimes(1);
  });

  it('拦截记忆：同一句短期内再次进入守卫 → 立即拦截，不重复 6 次下载 + 探测', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    await geminiService.speak('Sentence blocked and remembered');
    expect(downloadDetailed).toHaveBeenCalledTimes(3);

    const started = Date.now();
    const again = await geminiService.speak('Sentence blocked and remembered');

    expect(again).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(downloadDetailed).toHaveBeenCalledTimes(3);
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('同一句并发进入守卫（取音频竞速 + speak 兜底）→ 共用一次下载，不叠加请求', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const [first, second] = await Promise.all([
      geminiService.speak('Concurrent guard entry shares work'),
      geminiService.speak('Concurrent guard entry shares work'),
    ]);

    expect(first).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(second).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(downloadDetailed).toHaveBeenCalledTimes(3);
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
  });

  it('非计费引擎（EdgeTTS）即使云端取不回也放行——拦截只会白白制造静音', async () => {
    state.settings.ttsEngine = 'edgeTts';
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const result = await geminiService.speak('Edge TTS sentence with unreachable cloud audio');

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
  });

  // ── 触发控制：只有「在线 + 已确认本地和云端都没有」才允许生成 ──

  const goOffline = () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

  it('离线 + 计费引擎 → 不生成，且不发任何云端请求（查登记、下载、探测都没有）', async () => {
    goOffline();
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const started = Date.now();
    const result = await geminiService.speak('Offline sentence with cloud audio');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
    expect(cloudSingle).not.toHaveBeenCalled();
    expect(downloadByPath).not.toHaveBeenCalled();
    expect(downloadDetailed).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
    // 立即提示，不空等任何网络预算
    expect(Date.now() - started).toBeLessThan(500);
  });

  it.each(['elevenlabs', 'eleven_multilingual_v2', 'eleven_v4', 'minimax'] as const)(
    '离线 + 计费引擎（%s）→ 不生成',
    async (engine) => {
      goOffline();
      state.settings.ttsEngine = engine;
      localFindByEnglish.mockResolvedValue(null);
      cloudSingle.mockResolvedValue({ data: null, error: null });

      const result = await geminiService.speak(`Offline sentence for ${engine}`);

      expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
      expect(elSpeak).not.toHaveBeenCalled();
      expect(mmSpeak).not.toHaveBeenCalled();
      expect(cloudSingle).not.toHaveBeenCalled();
    },
  );

  it('离线 + 本地有缓存 → 照常播本地录音，不生成、不发云端请求', async () => {
    goOffline();
    cacheGet.mockResolvedValueOnce(AUDIO);
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Offline sentence with local cache');

    expect(result).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(cloudSingle).not.toHaveBeenCalled();
    expect(downloadDetailed).not.toHaveBeenCalled();
  });

  it('离线 + 免费引擎（EdgeTTS）→ 不受触发控制影响，照常生成', async () => {
    goOffline();
    state.settings.ttsEngine = 'edgeTts';

    const result = await geminiService.speak('Offline sentence read by Edge TTS');

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
  });

  it('离线拦截不记 30 秒记忆：联网后同一句立即正常走守卫，有旧录音就播旧的', async () => {
    const text = 'Offline first then online again';
    const offlineSpy = goOffline();
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    const first = await geminiService.speak(text);
    expect(first).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });

    // 只还原离线状态，其余替身保持不变
    offlineSpy.mockRestore();
    downloadDetailed.mockResolvedValue({ blob: AUDIO });
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);
    const second = await geminiService.speak(text);

    expect(second).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('离线 + 不久前已被「云端已有」拦截过 → 同样不生成，不重复下载探测', async () => {
    const text = 'Blocked first, then offline';
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');
    await geminiService.speak(text);
    const downloads = downloadDetailed.mock.calls.length;

    goOffline();
    const again = await geminiService.speak(text);

    expect(again.success).toBe(false);
    expect(downloadDetailed.mock.calls.length).toBe(downloads);
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('离线 + 取音频（fetchAudioBlob）→ 返回 null，不调合成接口、不发云端请求', async () => {
    goOffline();
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });

    const blob = await geminiService.fetchAudioBlob('Fetch blob while offline');

    expect(blob).toBeNull();
    expect(elFetch).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
    expect(cloudSingle).not.toHaveBeenCalled();
    expect(downloadByPath).not.toHaveBeenCalled();
  });

  it('守卫入口的离线保险：前面的短路判断时在线、走到守卫时已离线 → 守卫内不下载、不探测、不生成', async () => {
    // 第一次读 navigator.onLine（缓存阶段的短路）还是在线，之后都离线。
    // 缓存阶段照常查了一次登记、试了一次下载（那时还在线），守卫入口把后面的步骤全部拦住
    let reads = 0;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => reads++ === 0);
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });

    const result = await geminiService.speak('Goes offline right before the guard');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(downloadDetailed).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('守卫内部意外出错 → 按「无法确认」处理，计费引擎不生成，并记 30 秒记忆', async () => {
    // 让守卫里的一步直接抛错：一次朗读会查两次登记（缓存阶段一次、守卫里一次），
    // 缓存阶段那次失败会被吞掉，守卫里这次冲到最外层的 catch。用 Once，不外溢到后面的用例
    const boom = new Error('unexpected guard failure');
    lookupPaths.mockRejectedValueOnce(boom);
    lookupPaths.mockRejectedValueOnce(boom);

    const first = await geminiService.speak('Guard blows up internally');
    const second = await geminiService.speak('Guard blows up internally');

    expect(first).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(second).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    // 第一次朗读查了两次登记；第二次朗读只有缓存阶段查了一次（这次查得通），守卫命中 30 秒记忆没再查
    expect(lookupPaths).toHaveBeenCalledTimes(3);
    expect(downloadDetailed).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('守卫内部意外出错 + 免费引擎（EdgeTTS）→ 照常生成', async () => {
    state.settings.ttsEngine = 'edgeTts';
    const boom = new Error('unexpected guard failure');
    lookupPaths.mockRejectedValueOnce(boom);
    lookupPaths.mockRejectedValueOnce(boom);

    const result = await geminiService.speak('Guard blows up internally on Edge TTS');

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
  });

  it('本地与云端都没有音频登记 → 发存在性探测（HEAD）确认没有后放行', async () => {
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: null });
    // 登记查不到不等于文件不存在：按哈希候选探一次 Storage，全部确认不存在才放行
    verifyDetailed.mockResolvedValue('notFound');

    const result = await geminiService.speak('Brand new sentence never generated');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    // 不走完整下载管线，只发轻量 HEAD 探测（当前音色 × 全部模型 + MiniMax）
    expect(downloadDetailed).not.toHaveBeenCalled();
    expect(verifyDetailed).toHaveBeenCalledTimes(4);
  });

  it("本地 'pending' 占位符不是真实路径 → 不按它下载，改按哈希路径找；确认找不到则放行，不误拦截", async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'pending', ttsAudioPathMm: null });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const result = await geminiService.speak('Sentence with pending placeholder');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    expect(downloadDetailed.mock.calls.length).toBeGreaterThan(0);
    expect(downloadDetailed.mock.calls.every(([path]) => path !== 'pending')).toBe(true);
    expect(clearMetadata).not.toHaveBeenCalled();
  }, 10000);

  it("本地 'pending' 占位符 + 哈希路径下载全部失败 + 探测无法确认 → 同样不生成（文件可能已上传、只是这次问不出来）", async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'pending', ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('unknown');

    const result = await geminiService.speak('Pending sentence whose probes are unknown');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(downloadDetailed.mock.calls.every(([path]) => path !== 'pending')).toBe(true);
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('fetchAudioBlob 被拦截 → 返回 null，不调任何合成接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const blob = await geminiService.fetchAudioBlob('Fetch blob path gets blocked');

    expect(blob).toBeNull();
    expect(elFetch).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('每次下载尝试都把 AbortSignal 传给下载层（超时才可能生效）', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    await geminiService.speak('Signal is forwarded on every attempt');

    expect(downloadDetailed).toHaveBeenCalledTimes(3);
    for (const call of downloadDetailed.mock.calls) {
      expect(call[0]).toBe(EL_PATH);
      expect(call[1]).toBeInstanceOf(AbortSignal);
    }
    for (const call of downloadPublic.mock.calls) {
      expect(call[1]).toBeInstanceOf(AbortSignal);
    }
  });

  it('单次请求挂死超过上限时会被中止——下载层不会无限等待', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');
    // 模拟「请求挂死、直到被外部中止」：只有收到 abort 才返回
    let sawAbort = false;
    downloadPublic.mockImplementation(hangingDownload(null));
    downloadDetailed.mockImplementation((_path: string, signal?: AbortSignal) => new Promise(resolve => {
      if (!signal || signal.aborted) { resolve({ error: true }); return; }
      const timer = setTimeout(() => resolve({ error: true }), 60000);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        sawAbort = true;
        resolve({ error: true });
      });
    }));
    state.playerActivated = false;

    const started = Date.now();
    const result = await geminiService.speak('Hanging request gets aborted');

    expect(sawAbort).toBe(true);
    // 首个请求拿满 10s 预算 → 预算耗尽 → 直接进入探测（不为挂死的连接白等）
    expect(Date.now() - started).toBeLessThan(13500);
    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
  }, 20000);

  it('慢但在动的下载：首个请求允许用满预算完成，不被 4s 上限砍断', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    // 「慢但在动」：6 秒后才拿到音频（超过 4s 的常规单次上限，但小于 10s 预算）
    downloadDetailed.mockImplementation((_path: string, signal?: AbortSignal) => new Promise(resolve => {
      const timer = setTimeout(() => resolve({ blob: AUDIO }), 6000);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve({ error: true }); });
    }));
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Slow but progressing download completes');

    expect(result).toEqual({ success: true });
    expect(downloadDetailed).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
  }, 20000);
});

describe('预取（下载版）› 任何情况下都不调合成接口（第 1 项硬约束）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = false;
    networkFailsEverything();
    cloudSingle.mockResolvedValue({ data: null, error: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('本地与云端都没有 → no-cloud-audio，不调任何合成/上传接口', async () => {
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: null });

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence with no audio anywhere');

    expect(outcome).toBe('no-cloud-audio');
    expect(elFetch).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
    expect(mmSpeak).not.toHaveBeenCalled();
  });

  it('有登记但下载失败 → download-failed，不调任何合成/上传接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence with network failure');

    expect(outcome).toBe('download-failed');
    expect(elFetch).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('下载成功 → hit，不调合成接口', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadDetailed.mockResolvedValue({ blob: AUDIO });

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence that downloads');

    expect(outcome).toBe('hit');
    expect(elFetch).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('云端元数据查询抛异常 → download-failed（不猜测、不生成）', async () => {
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockRejectedValue(new TypeError('Failed to fetch'));

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence when metadata lookup throws');

    expect(outcome).toBe('download-failed');
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('本地数据库查询抛错 → 降级查云端；云端也失败 → download-failed（不把「没查成」当成「没有」）', async () => {
    localFindByEnglish.mockRejectedValue(new Error('IndexedDB unavailable'));
    cloudSingle.mockRejectedValue(new TypeError('Failed to fetch'));

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence when both lookups fail');

    expect(outcome).toBe('download-failed');
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('本地数据库查询抛错、云端明确查无登记 → no-cloud-audio（云端给了确定结论）', async () => {
    localFindByEnglish.mockRejectedValue(new Error('IndexedDB unavailable'));
    cloudSingle.mockResolvedValue({ data: null, error: null });

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence when local lookup fails but cloud confirms none');

    expect(outcome).toBe('no-cloud-audio');
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('请求被中止（预取超时 / 离开页面）→ download-failed，无副作用', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    const controller = new AbortController();
    controller.abort();
    downloadDetailed.mockImplementation(async (_path: string, signal?: AbortSignal) => (signal?.aborted ? { error: true } : { blob: AUDIO }));

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence aborted midway', { signal: controller.signal });

    expect(outcome).toBe('download-failed');
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('云端查询返回 error 而不抛异常（Supabase 的常见失败形态）→ download-failed，不是 no-cloud-audio', async () => {
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: { code: '08006', message: 'connection timeout' } });

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence when cloud lookup returns an error');

    // 报成 no-cloud-audio 会让预取服务把这句标为已处理并清零连续失败计数
    expect(outcome).toBe('download-failed');
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('云端明确查无此句（PGRST116）→ no-cloud-audio', async () => {
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } });

    const outcome = await geminiService.fetchCachedAudioOnly('Prefetch sentence the cloud confirms absent');

    expect(outcome).toBe('no-cloud-audio');
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('空文本 → no-cloud-audio，不发任何请求', async () => {
    const outcome = await geminiService.fetchCachedAudioOnly('   ');
    expect(outcome).toBe('no-cloud-audio');
    expect(localFindByEnglish).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });
});

describe('取回后播放失败 › 云端已确认存在，计费引擎不再生成', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = false;
    networkFailsEverything();
    cloudSingle.mockResolvedValue({ data: null, error: null });
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadDetailed.mockResolvedValue({ blob: AUDIO });
    elSpeak.mockResolvedValue({ success: true });
    mmSpeak.mockResolvedValue({ success: true });
    edgeSpeak.mockResolvedValue({ success: true });
    vi.stubGlobal('Audio', RefusingAudio);
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('守卫取回云端音频、播放被浏览器拒绝 → 返回失败，合成接口 0 次', async () => {
    const result = await geminiService.speak('Sentence recovered from cloud but playback refused');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR });
    expect(downloadDetailed).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('MiniMax 选型下同样拦截', async () => {
    state.settings.ttsEngine = 'minimax';

    const result = await geminiService.speak('MiniMax sentence recovered but playback refused');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR });
    expect(mmSpeak).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
  });

  it('免费引擎（EdgeTTS）播放失败 → 照常放行，拦截只会白白制造静音', async () => {
    state.settings.ttsEngine = 'edgeTts';

    const result = await geminiService.speak('Edge TTS sentence recovered but playback refused');

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
  });

  it('拦截不写拦截记忆：下次重试仍会重新下载（播放失败不代表取不回）', async () => {
    await geminiService.speak('Sentence whose playback fails once');
    downloadDetailed.mockClear();

    await geminiService.speak('Sentence whose playback fails once');

    expect(downloadDetailed).toHaveBeenCalledTimes(1);
  });
});

describe('登记路径拿不到 › 按哈希路径再找一遍（查询失败 / pending）', () => {
  const TEXT = 'Sentence registered under another voice';
  const NETWORK_ERROR = { code: '08006', message: 'connection timeout' };

  /** 只有哈希路径上有文件 */
  const hashOnly = () => {
    downloadDetailed.mockImplementation(async (path: string) => (
      path === hashElPath(TEXT) ? { blob: AUDIO } : { error: true }
    ));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);
    networkFailsEverything();
    cloudSingle.mockResolvedValue({ data: null, error: null });
    elSpeak.mockResolvedValue({ success: true });
    localFindByEnglish.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('云端查询网络失败（返回 error）→ 仍按哈希路径下载，取回后不调合成接口', async () => {
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    hashOnly();

    const result = await geminiService.speak(TEXT);

    expect(result).toEqual({ success: true });
    expect(downloadDetailed.mock.calls[0][0]).toBe(hashElPath(TEXT));
    expect(elSpeak).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
  });

  it('云端查询抛异常 → 同样按哈希路径下载', async () => {
    cloudSingle.mockRejectedValue(new TypeError('Failed to fetch'));
    hashOnly();

    const result = await geminiService.speak(TEXT);

    expect(result).toEqual({ success: true });
    expect(downloadDetailed).toHaveBeenCalledWith(hashElPath(TEXT), expect.anything());
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('云端登记为 pending（上传已完成、路径尚未回写）→ 按哈希路径取回，不调合成接口', async () => {
    cloudSingle.mockResolvedValue({ data: { tts_audio_path_el: 'pending', tts_audio_path_mm: null }, error: null });
    hashOnly();

    const result = await geminiService.speak(TEXT);

    expect(result).toEqual({ success: true });
    expect(downloadDetailed.mock.calls.every(([path]) => path !== 'pending')).toBe(true);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('MiniMax 音色的哈希路径也能取回', async () => {
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    downloadDetailed.mockImplementation(async (path: string) => (
      path === hashMmPath(TEXT) ? { blob: AUDIO } : { error: true }
    ));

    const result = await geminiService.speak(TEXT);

    expect(result).toEqual({ success: true });
    expect(downloadDetailed).toHaveBeenCalledWith(hashMmPath(TEXT), expect.anything());
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('旧录音是别的 ElevenLabs 模型生成的 → 也能按路径取回，不调合成接口（当前模型排第一）', async () => {
    const text = 'Sentence recorded under another ElevenLabs model';
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    downloadDetailed.mockImplementation(async (path: string) => (
      path === hashElV3Path(text) ? { blob: AUDIO } : { notFound: true }
    ));
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: true });
    // 先试当前模型（eleven_multilingual_v2）的路径，没有；再在 v3 的路径上找到，后面的不再试
    expect(downloadDetailed.mock.calls.map(([path]) => path)).toEqual([hashElPath(text), hashElV3Path(text)]);
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('登记查不到 + 按路径找过的文件都不存在 → 计费引擎不生成（分不清是新句子还是旧录音没查到），不清登记', async () => {
    const text = 'Sentence whose registration lookup fails and no file is found';
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    // ElevenLabs 三个模型的路径各一条 + MiniMax 一条；404 是确定结论，不重试、不探测
    expect(downloadDetailed.mock.calls.map(([path]) => path)).toEqual([
      hashElPath(text), hashElV3Path(text), hashElV4Path(text), hashMmPath(text),
    ]);
    expect(downloadPublic).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('登记查不到 + 下载全部失败 + 探测也无法确认 → 同样不生成', async () => {
    const text = 'Sentence whose registration lookup fails and probes are unknown';
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    verifyDetailed.mockResolvedValue('unknown');

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('登记查不到 + 没找到录音 + 免费引擎（EdgeTTS）→ 照常生成，拦截只会白白制造静音', async () => {
    const text = 'Edge TTS sentence whose registration lookup fails';
    state.settings.ttsEngine = 'edgeTts';
    edgeSpeak.mockResolvedValue({ success: true });
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
  });

  it('拦截记忆：登记查不到被拦后，同一句 30 秒内再次进入 → 立即返回，不重复下载', async () => {
    const text = 'Sentence remembered as unconfirmed';
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const first = await geminiService.speak(text);
    const downloadsAfterFirst = downloadDetailed.mock.calls.length;
    const second = await geminiService.speak(text);

    expect(first).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(second).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(downloadsAfterFirst).toBeGreaterThan(0);
    expect(downloadDetailed).toHaveBeenCalledTimes(downloadsAfterFirst);
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('取音频（fetchAudioBlob）遇到登记查不到 + 没找到录音 → 返回 null，不调任何合成接口', async () => {
    const text = 'Fetch blob path whose registration lookup fails';
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const blob = await geminiService.fetchAudioBlob(text);

    expect(blob).toBeNull();
    expect(elFetch).not.toHaveBeenCalled();
    expect(mmFetch).not.toHaveBeenCalled();
    expect(elSpeak).not.toHaveBeenCalled();
  });

  it('哈希路径下载全败、探测确认存在 → 拦截，不调合成接口', async () => {
    cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    verifyDetailed.mockResolvedValue('exists');

    const result = await geminiService.speak(TEXT);

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(clearMetadata).not.toHaveBeenCalled();
  });

  it('云端明确查无此句（PGRST116）→ 发存在性探测（HEAD）确认没有后放行', async () => {
    cloudSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } });
    // 登记查不到不等于文件不存在：按哈希候选探一次 Storage（文件可能已上传、登记丢失或回写失败）
    verifyDetailed.mockResolvedValue('notFound');
    // 换一句：上一条用例的拦截记忆按句子缓存 30 秒，同一句会直接命中记忆
    const result = await geminiService.speak('Sentence the cloud confirms absent');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    expect(downloadDetailed).not.toHaveBeenCalled();
    expect(verifyDetailed).toHaveBeenCalledTimes(4);
  });
});

/**
 * Phase B：没有任何可用登记路径时，按哈希候选探一次 Storage（孤儿文件兜底）。
 *
 * 覆盖「文件已上传、登记丢失/回写失败」：这类句子在 A 上线前会被判「没有」而重新生成扣费。
 */
describe('播放守卫 › Phase B 哈希兜底探测（登记为 none / 路径不可用）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);
    networkFailsEverything();
    // 登记查不到（none）：本地没有、云端明确 0 行
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: null });
    elSpeak.mockResolvedValue({ success: true });
    edgeSpeak.mockResolvedValue({ success: true });
    updateAudioPath.mockResolvedValue({ localOk: true, cloudOk: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('① 哈希命中 → 播放旧录音，合成接口 0 次', async () => {
    const text = 'Orphan sentence whose registration was lost';
    verifyDetailed.mockImplementation(async (path: string) => (
      path === hashElPath(text) ? 'exists' : 'notFound'
    ));
    downloadByPath.mockResolvedValue(AUDIO);

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
    // 轻量 HEAD 探测，不走完整下载管线
    expect(downloadDetailed).not.toHaveBeenCalled();
  });

  it('② 全部 404 → 放行生成', async () => {
    const text = 'Brand new sentence with no file anywhere';
    verifyDetailed.mockResolvedValue('notFound');

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    expect(verifyDetailed).toHaveBeenCalledTimes(4);
  });

  it('③ 探测 unknown → 拦截，计费引擎不生成', async () => {
    const text = 'Sentence whose hash probes cannot be confirmed';
    verifyDetailed.mockResolvedValue('unknown');

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('④ 命中后触发登记补写（孤儿自愈），补写失败不阻断播放', async () => {
    const text = 'Orphan sentence to be re-registered';
    verifyDetailed.mockResolvedValue('exists');
    downloadByPath.mockResolvedValue(AUDIO);
    updateAudioPath.mockRejectedValue(new Error('registration write failed'));

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(updateAudioPath).toHaveBeenCalledTimes(1);
    expect(updateAudioPath.mock.calls[0][0]).toBe(text);
    expect(updateAudioPath.mock.calls[0][4]).toBe(hashElPath(text));
  });

  it('⑤ 免费引擎跳过 Phase B（不存在重复扣费）', async () => {
    state.settings.ttsEngine = 'edgeTts';
    verifyDetailed.mockResolvedValue('unknown');

    const result = await geminiService.speak('Edge TTS sentence never probed by hash');

    expect(result).toEqual({ success: true });
    expect(edgeSpeak).toHaveBeenCalledTimes(1);
    expect(verifyDetailed).not.toHaveBeenCalled();
  });

  it('⑥ 未连接云端跳过 Phase B（本地模式没有可探测的 Storage）', async () => {
    const client = supabaseService.client;
    (supabaseService as { client: unknown }).client = null;
    try {
      const result = await geminiService.speak('Local only sentence skipped by hash probe');

      expect(result).toEqual({ success: true });
      expect(elSpeak).toHaveBeenCalledTimes(1);
      expect(verifyDetailed).not.toHaveBeenCalled();
    } finally {
      (supabaseService as { client: unknown }).client = client;
    }
  });

  it('⑦ 「已确认不存在」记忆命中 → 不重复探测', async () => {
    const text = 'Sentence probed once then remembered as absent';
    verifyDetailed.mockResolvedValue('notFound');

    await geminiService.speak(text);
    expect(verifyDetailed).toHaveBeenCalledTimes(4);

    const again = await geminiService.speak(text);

    expect(again).toEqual({ success: true });
    // 第二次直接放行，不再重发一轮探测
    expect(verifyDetailed).toHaveBeenCalledTimes(4);
  });

  it('⑧ 上传成功后记忆被清：同一句再次进入会重新探测', async () => {
    const text = 'Sentence probed absent then uploaded';
    verifyDetailed.mockResolvedValue('notFound');
    await geminiService.speak(text);
    expect(verifyDetailed).toHaveBeenCalledTimes(4);

    // 上传成功 / 登记写回成功会清掉「已确认不存在」记忆（真实实现里在 ttsCloudCacheService）
    forgetHashNotFound(text);

    await geminiService.speak(text);

    expect(verifyDetailed).toHaveBeenCalledTimes(8);
  });
});

/**
 * 弱网：登记路径下载的 10 秒预算。
 * 修复前这两步下载没有任何超时，数据卡住时会一直等；修复后到点被切断，流程进入下一步（播放守卫）。
 * 下方用例走假时钟（真实等待要 10 秒以上）。
 */
describe('登记路径下载的预算（弱网）', () => {
  /** 假时钟上推进到 promise 结束，返回结束时相对起点的毫秒数 */
  const drive = async <T>(p: Promise<T>, withinMs: number): Promise<{ at: number; value: T }> => {
    const started = Date.now();
    const state: { at: number; value: T | undefined; error: unknown } = { at: -1, value: undefined, error: undefined };
    p.then(
      v => {
        state.at = Date.now() - started;
        state.value = v;
      },
      e => {
        state.at = Date.now() - started;
        state.error = e;
      }
    );
    while (state.at < 0 && Date.now() - started < withinMs) {
      await vi.advanceTimersByTimeAsync(25);
    }
    if (state.at < 0) throw new Error(`${withinMs}ms 内没有结束`);
    if (state.error !== undefined) throw state.error;
    return { at: state.at, value: state.value as T };
  };

  /** 登记路径 10 秒 + 守卫 3 轮失败（退避 500ms + 1500ms）≈ 12 秒 */
  const REGISTERED_TIMEOUT_MS = 10000;

  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = false;
    networkFailsEverything();
    cloudSingle.mockResolvedValue({ data: null, error: null });
    elSpeak.mockResolvedValue({ success: true });
    elFetch.mockResolvedValue(AUDIO);
    // 探测「无法确认」→ 守卫不放行计费引擎（见下方各用例的单独设置）
    verifyDetailed.mockResolvedValue('unknown');
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('播放第一步的登记路径下载卡住 → 10 秒后被切断，进入下一步', async () => {
    vi.useFakeTimers();
    // 守卫里探测确认文件不在 → 清登记后合法放行。这里只验证「到点被切断并进入守卫」，
    // 所以给一个明确结论；探测无法确认时不放行，由「HEAD-blocked」那组用例覆盖
    verifyDetailed.mockResolvedValue('notFound');
    downloadByPath.mockImplementation(hangingDownload(null));

    const r = await drive(geminiService.speak('Registered path hangs on speak'), 30000);

    expect(r.at).toBeGreaterThanOrEqual(REGISTERED_TIMEOUT_MS);
    expect(r.at).toBeLessThan(REGISTERED_TIMEOUT_MS + 3000);
    // 这一步把中止信号传给了下载层，到点由它切断
    expect(downloadByPath).toHaveBeenCalledTimes(1);
    expect(downloadByPath.mock.calls[0][0]).toBe(EL_PATH);
    expect(downloadByPath.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    // 之后照常进入播放守卫（3 轮下载 + 探测）
    expect(r.value).toEqual({ success: true });
    expect(downloadDetailed).toHaveBeenCalledTimes(3);
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
    expect(clearMetadata).toHaveBeenCalledWith('Registered path hangs on speak', 'elevenlabs');
    expect(elSpeak).toHaveBeenCalledTimes(1);
  });

  it('取音频的登记路径下载卡住 → 10 秒后被切断，进入下一步', async () => {
    vi.useFakeTimers();
    // 同上：探测给明确结论（文件不在 → 清登记后合法放行），只验证到点切断并进入守卫
    verifyDetailed.mockResolvedValue('notFound');
    downloadByPath.mockImplementation(hangingDownload(null));

    const r = await drive(geminiService.fetchAudioBlob('Registered path hangs on fetch'), 30000);

    expect(r.at).toBeGreaterThanOrEqual(REGISTERED_TIMEOUT_MS);
    expect(r.at).toBeLessThan(REGISTERED_TIMEOUT_MS + 3000);
    expect(downloadByPath).toHaveBeenCalledTimes(1);
    expect(downloadByPath.mock.calls[0][0]).toBe(EL_PATH);
    expect(downloadByPath.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    expect(downloadDetailed).toHaveBeenCalledTimes(3);
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
    expect(r.value).toBe(AUDIO);
    expect(elFetch).toHaveBeenCalledTimes(1);
  });

  it('登记路径下载返回失败结果 → 不进成功分支（失败结果不是音频，不会被当成命中）', async () => {
    // 用真实的 downloadByPath：「失败结果 → null」的映射就在它里面。
    // 下载层的三态结果里 { error: true } 也是真值，若映射写错，这里会把它当成音频去播
    const actual = await vi.importActual<typeof import('./ttsCloudCacheService')>('./ttsCloudCacheService');
    vi.spyOn(actual.ttsCloudCacheService, 'downloadByPathDetailed').mockResolvedValue({ error: true });
    downloadByPath.mockImplementation((...args: Parameters<typeof actual.ttsCloudCacheService.downloadByPath>) =>
      actual.ttsCloudCacheService.downloadByPath(...args)
    );
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Registered path download fails');

    // 失败结果没被当成音频；进入守卫后下载全败、探测无法确认 → 计费引擎不生成
    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
    expect(downloadByPath).toHaveBeenCalledTimes(1);
    expect(playBlob).not.toHaveBeenCalled();
    expect(verifyDetailed).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
  });
});

describe('播放守卫 › 桶清单命中（登记为 none）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useElevenLabs();
    state.playerActivated = true;
    playBlob.mockResolvedValue(undefined);
    networkFailsEverything();
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: null });
    elSpeak.mockResolvedValue({ success: true });
    updateAudioPath.mockResolvedValue({ localOk: true, cloudOk: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('① 索引 / 清单找到旧录音 → 下载播放，不调合成接口，也不做逐条探测', async () => {
    const text = 'Sentence found through the reverse index';
    const path = 'elevenlabs/v2/old-voice-recording.wav';
    resolveUnregistered.mockResolvedValue({ status: 'found', path, engine: 'elevenlabs', voice: 'voice-old', modelId: 'eleven_v3' });
    downloadByPath.mockResolvedValue(AUDIO);

    const result = await geminiService.speak(text);

    expect(result).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(verifyDetailed).not.toHaveBeenCalled();
    // 候选参数覆盖全部已知音色 + 旧版格式
    const [, opts] = resolveUnregistered.mock.calls[0] as [string, Record<string, unknown>];
    expect(opts.includeLegacyV1).toBe(true);
    expect(Array.isArray(opts.historicalElevenLabsVoiceIds)).toBe(true);
    // 孤儿自愈：把命中的旧录音补写登记
    expect(updateAudioPath).toHaveBeenCalledWith(text, 'voice-old', 'elevenlabs', 'eleven_v3', path);
  });

  it('② 索引 / 清单找到旧录音却取不回 → 拦截，计费引擎不生成', async () => {
    resolveUnregistered.mockResolvedValue({ status: 'found', path: 'elevenlabs/v2/x.wav', engine: 'elevenlabs', voice: '' });
    downloadByPath.mockResolvedValue(null);

    const result = await geminiService.speak('Sentence whose old recording cannot be fetched');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(playBlob).not.toHaveBeenCalled();
  });

  it('③ 索引与清单确认没有 → 继续原有的逐条探测（此处全部 404 → 放行）', async () => {
    resolveUnregistered.mockResolvedValue({ status: 'none' });
    verifyDetailed.mockResolvedValue('notFound');

    const result = await geminiService.speak('Sentence the index says has no recording');

    expect(result).toEqual({ success: true });
    expect(verifyDetailed).toHaveBeenCalledTimes(4);
    expect(elSpeak).toHaveBeenCalledTimes(1);
  });

  it('④ 索引 / 清单查询本身出错 → 不影响原有流程', async () => {
    resolveUnregistered.mockRejectedValue(new Error('index down'));
    verifyDetailed.mockResolvedValue('notFound');

    const result = await geminiService.speak('Sentence while the index is broken');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
  });
});

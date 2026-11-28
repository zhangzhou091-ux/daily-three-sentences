/**
 * 「切到 eleven_v4 后，学习页播放已有录音的句子会不会重新生成」——专项回归锁。
 *
 * 背景：geminiService.guard.test.ts 的 41 条守卫用例把模型固定为 eleven_multilingual_v2
 *（mock: getModelIdForEngine: () => 'eleven_multilingual_v2'），验证的是「有登记就取回旧录音、
 * 不调合成接口」。该场景与 v4 同构，但没有任何一条用例直接用 eleven_v4 去配「v3 生成的旧录音」。
 * 本文件补上这个组合，防止后续改动把「模型感知」误扩散到不该按模型区分的判定上。
 *
 * 被测不变量（与产品实现的边界规则一致）：
 *   1. 云端/本地已有录音（不论是哪个模型生成的）→ 取回并播放，绝不调 v4 合成接口，不扣额度；
 *   2. 确认已有但取不回（HEAD 探测 exists）→ 拦截，绝不调 v4 合成接口；
 *   3. 确认没有 → 才调 v4 合成，且请求体的 model_id 必须是 eleven_v4。
 *
 * 关键实现细节（决定了本文件断言打在哪）：
 *   - tryUnifiedCacheFirst 第一步 elevenLabsCacheService.get(text, voiceId, modelId) 的缓存键
 *     含 modelId（generateCacheKey: text|voiceId|modelId），切 v4 后精确命中必然 miss；
 *   - 真正兜住「旧录音照播」的是紧随其后的 findByText(text)——它只按 textPreview 过滤，
 *     不按 modelId 过滤，能捞到 v3 的录音；
 *   - 云端登记查（lookupCloudAudioPaths）按 sentences 表的 tts_audio_path_el / _mm 两列取路径，
 *     同样不看 modelId。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const downloadDetailed = vi.fn();
const downloadPublic = vi.fn();
const verifyDetailed = vi.fn();
const clearMetadata = vi.fn();
const downloadByPath = vi.fn();
const elSpeak = vi.fn();
const elFetch = vi.fn();
const mmSpeak = vi.fn();
const mmFetch = vi.fn();
const edgeSpeak = vi.fn();
const localFindByEnglish = vi.fn();
const cloudSingle = vi.fn();
const playBlob = vi.fn();
/** 本地缓存：精确命中（按 modelId）与模糊命中（不按 modelId）分开控制 */
const cacheGet = vi.fn();
const cacheFindByText = vi.fn();

const state = {
  settings: {} as Record<string, unknown>,
  playerActivated: false,
};

vi.mock('./ttsCloudCacheService', () => ({
  escapeLikePattern: (text: string) => text.replace(/[%_]/, '\\$&'),
  ttsCloudCacheService: {
    downloadByPathDetailed: (...args: unknown[]) => downloadDetailed(...args),
    downloadViaPublicUrl: (...args: unknown[]) => downloadPublic(...args),
    verifyFileExistsDetailed: (...args: unknown[]) => verifyDetailed(...args),
    // 真实实现是 async，总会返回 Promise；替身同步返回 undefined 会让后面的 .catch 抛错
    clearSentenceAudioMetadata: async (...args: unknown[]) => { clearMetadata(...args); },
    downloadByPath: (...args: unknown[]) => downloadByPath(...args),
    getAnyEngine: vi.fn(async () => null),
  },
}));

vi.mock('./elevenLabsService', () => ({
  // 本文件的核心：模型固定为 eleven_v4
  getModelIdForEngine: () => 'eleven_v4',
  // 与真实实现保持一致：按路径找旧录音时要把每个模型的路径都找一遍
  EL_MODEL_VARIANTS: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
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
  elevenLabsCacheService: {
    get: (...args: unknown[]) => cacheGet(...args),
    findByText: (...args: unknown[]) => cacheFindByText(...args),
    // syncToLocalCache 会对 put 的返回值调 .catch()，必须返回 Promise，否则产生未处理的拒绝
    put: vi.fn(async () => true),
  },
}));

vi.mock('./cryptoService', () => ({
  cryptoService: { decrypt: vi.fn(async (v: string) => v) },
}));

vi.mock('./supabaseService', () => ({
  supabaseService: {
    client: {
      from: () => ({
        select: () => ({
          ilike: () => ({ limit: () => ({ abortSignal: () => ({ eq: () => ({ single: () => cloudSingle() }) }) }) }),
        }),
      }),
    },
    userName: 'tester',
  },
}));

import { geminiService, CLOUD_AUDIO_BLOCKED_ERROR, CLOUD_AUDIO_UNCONFIRMED_ERROR } from './geminiService';
import { generateHashAudioPath } from './cloudAudioPaths';

const EL_PATH = 'elevenlabs/v2/sentence.wav';
const AUDIO = new Blob(['audio'], { type: 'audio/wav' });
/** 弱网：云端登记查询失败（无法确认这句有没有录音） */
const NETWORK_ERROR = { code: '08006', message: 'connection timeout' };
const hashPathFor = (text: string, modelId: string) => generateHashAudioPath(text, 'voice-el', 'elevenlabs', modelId);

/** 选中 v4 引擎 */
const useElevenV4 = () => {
  state.settings = {
    ttsEngine: 'eleven_v4',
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

describe('v4 播放守卫 › 已有旧模型录音时不得重新生成', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useElevenV4();
    state.playerActivated = true;
    networkFailsEverything();
    cloudSingle.mockResolvedValue({ data: null, error: null });
    elSpeak.mockResolvedValue({ success: true });
    edgeSpeak.mockResolvedValue({ success: true });
    // 默认：本地缓存两种命中都没有
    cacheGet.mockResolvedValue(null);
    cacheFindByText.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('本地缓存精确命中按 modelId 查（切 v4 后 v3 录音必然 miss），兜底靠不按模型过滤的模糊命中', async () => {
    // 精确命中：缓存键含 modelId，切 v4 后取不到 v3 那份 → miss
    cacheGet.mockResolvedValue(null);
    // 模糊命中：只按 textPreview 过滤 → 捞到 v3 的旧录音
    cacheFindByText.mockResolvedValue(AUDIO);
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Sentence recorded with v3');

    expect(result).toEqual({ success: true });
    // 确实先按 v4 查了精确缓存（证明这条链路的模型感知是对的，不是压根没查）
    expect(cacheGet).toHaveBeenCalledWith('Sentence recorded with v3', 'voice-el', 'eleven_v4');
    // 兜底的模糊命中把旧录音捞出来了
    expect(cacheFindByText).toHaveBeenCalledWith('Sentence recorded with v3');
    expect(playBlob).toHaveBeenCalledTimes(1);
    // 关键断言：没有调 v4 合成接口，不扣额度
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('云端登记的是 v3 录音 + 选 v4 → 按登记路径取回播放，不调 v4 合成', async () => {
    // 登记路径不按模型过滤：v3 的路径照样被查到
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadByPath.mockResolvedValue(AUDIO);
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Sentence registered with v3');

    expect(result).toEqual({ success: true });
    expect(downloadByPath).toHaveBeenCalled();
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('云端确认已有但取不回（HEAD 探测 exists）→ 拦截，绝不调 v4 合成', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    verifyDetailed.mockResolvedValue('exists');

    const result = await geminiService.speak('Sentence whose v3 audio cannot be fetched');

    expect(result).toEqual({ success: false, error: CLOUD_AUDIO_BLOCKED_ERROR });
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('云端登记的是 MiniMax 录音 + 选 v4 → 播 MiniMax 那份，不用 v4 再合成一遍', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: null, ttsAudioPathMm: 'minimax/v2/sentence.wav' });
    downloadByPath.mockResolvedValue(AUDIO);
    playBlob.mockResolvedValue(undefined);

    const result = await geminiService.speak('Sentence registered with minimax');

    expect(result).toEqual({ success: true });
    expect(playBlob).toHaveBeenCalledTimes(1);
    expect(elSpeak).not.toHaveBeenCalled();
    expect(elFetch).not.toHaveBeenCalled();
  });

  it('确认没有任何录音 + 选 v4 → 才调合成，且 model_id 必须是 eleven_v4', async () => {
    localFindByEnglish.mockResolvedValue(null);
    cloudSingle.mockResolvedValue({ data: null, error: null });
    verifyDetailed.mockResolvedValue('notFound');

    const result = await geminiService.speak('Brand new sentence for v4');

    expect(result).toEqual({ success: true });
    expect(elSpeak).toHaveBeenCalledTimes(1);
    // speak(text, apiKey, voiceId, loop, modelId, speechRate) —— 第 5 个参数是 modelId
    const call = elSpeak.mock.calls[0] as unknown[];
    expect(call[4]).toBe('eleven_v4');
  });

  it('旧录音文件确认已不存在（404）→ 清登记后用 v4 重新生成（原有自愈逻辑）', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: EL_PATH, ttsAudioPathMm: null });
    downloadDetailed.mockResolvedValue({ notFound: true });

    const result = await geminiService.speak('Sentence whose v3 file is gone');

    expect(result).toEqual({ success: true });
    expect(clearMetadata).toHaveBeenCalledWith('Sentence whose v3 file is gone', 'elevenlabs');
    // 重新生成时用的确实是 v4
    const call = elSpeak.mock.calls[0] as unknown[];
    expect(call[4]).toBe('eleven_v4');
  });

  /**
   * 弱网专项：本地句子记录里没有录音路径、云端登记查询又失败时，守卫改按路径找旧录音。
   * 旧录音是 v3 生成的，只在 v3 的路径上；只找 v4 的路径必然找不到，找不到就生成会重复扣额度。
   */
  describe('弱网查不到登记', () => {
    beforeEach(() => {
      localFindByEnglish.mockResolvedValue(null);
      cloudSingle.mockResolvedValue({ data: null, error: NETWORK_ERROR });
    });

    it('旧录音是 v3 生成的 + 选 v4 → 按 v3 的路径取回旧录音，不用 v4 再生成', async () => {
      const text = 'Sentence recorded with v3 under weak network';
      const v3Path = hashPathFor(text, 'eleven_v3');
      downloadDetailed.mockImplementation(async (path: string) => (
        path === v3Path ? { blob: AUDIO } : { notFound: true }
      ));
      playBlob.mockResolvedValue(undefined);

      const result = await geminiService.speak(text);

      expect(result).toEqual({ success: true });
      // 先试 v4 自己的路径（当前模型排第一），没有；再在 v3 的路径上找到
      expect(downloadDetailed.mock.calls.map(([path]) => path)).toEqual([hashPathFor(text, 'eleven_v4'), v3Path]);
      expect(playBlob).toHaveBeenCalledTimes(1);
      expect(elSpeak).not.toHaveBeenCalled();
      expect(elFetch).not.toHaveBeenCalled();
    });

    it('各模型的路径上都没有文件 + 选 v4 → 无法区分是新句子还是旧录音没查到，不生成，提示稍后重试', async () => {
      const text = 'Sentence with no file on any model path under weak network';
      downloadDetailed.mockResolvedValue({ notFound: true });

      const result = await geminiService.speak(text);

      expect(result).toEqual({ success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR });
      // v4、v3、多语言 V2 三条路径 + MiniMax 一条，各试一次
      expect(downloadDetailed.mock.calls.map(([path]) => path)).toEqual([
        hashPathFor(text, 'eleven_v4'), hashPathFor(text, 'eleven_v3'), hashPathFor(text, 'eleven_multilingual_v2'),
        generateHashAudioPath(text, 'voice-mm', 'minimax'),
      ]);
      expect(elSpeak).not.toHaveBeenCalled();
      expect(elFetch).not.toHaveBeenCalled();
    });
  });
});

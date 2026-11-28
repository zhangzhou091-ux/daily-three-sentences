/**
 * TTS 引擎 → ElevenLabs model_id 的映射规则，以及不同模型之间的缓存隔离。
 *
 * 三条硬约束：
 * 1. 既有选项行为不能变：'elevenlabs' 仍是 eleven_v3，'eleven_multilingual_v2' 仍是 eleven_multilingual_v2。
 * 2. 新增选项 'eleven_v4' 映射到 eleven_v4。
 * 3. 未登记的取值（旧存档脏值、其它引擎）必须回退 eleven_v3，绝不静默切到新模型 ——
 *    换模型等于换缓存文件，必须由用户显式选择。
 *
 * 缓存隔离：v3 与 v4 的云端缓存键必须不同，否则同一句文本会命中错误的音频。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./elevenLabsCacheService', () => ({
  elevenLabsCacheService: {
    get: vi.fn(async () => null),
    getStale: vi.fn(async () => null),
    put: vi.fn(async () => true),
    clear: vi.fn(async () => 0),
    formatSize: vi.fn(() => '0 B'),
  },
}));

vi.mock('./ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    get: vi.fn(async () => null),
    put: vi.fn(async () => true),
  },
}));

vi.mock('./dbService', () => ({
  dbService: {
    findByEnglish: vi.fn(async () => null),
    put: vi.fn(async () => undefined),
  },
}));

vi.mock('./supabaseService', () => ({
  supabaseService: {
    isReady: true,
    userName: 'tester',
    client: null,
  },
}));

import {
  ELEVEN_MULTILINGUAL_V2_MODEL,
  ELEVEN_V4_MODEL,
  elevenLabsService,
  getElevenLabsEngineLabel,
  getModelIdForEngine,
  isElevenLabsEngine,
} from './elevenLabsService';
import { generateCloudCacheKey, generateStoragePath } from './cloudAudioPaths';

describe('getModelIdForEngine', () => {
  it('既有选项 elevenlabs 仍映射 eleven_v3（不得被新模型顶掉）', () => {
    expect(getModelIdForEngine('elevenlabs')).toBe('eleven_v3');
  });

  it('既有选项 eleven_multilingual_v2 仍映射 eleven_multilingual_v2', () => {
    expect(getModelIdForEngine('eleven_multilingual_v2')).toBe(ELEVEN_MULTILINGUAL_V2_MODEL);
  });

  it('新增选项 eleven_v4 映射 eleven_v4', () => {
    expect(getModelIdForEngine('eleven_v4')).toBe(ELEVEN_V4_MODEL);
  });

  it('非 ElevenLabs 引擎回退 eleven_v3', () => {
    expect(getModelIdForEngine('minimax')).toBe('eleven_v3');
    expect(getModelIdForEngine('edgeTts')).toBe('eleven_v3');
    expect(getModelIdForEngine('webSpeech')).toBe('eleven_v3');
  });

  it('旧存档里的脏值回退 eleven_v3，不静默切到新模型', () => {
    expect(getModelIdForEngine('')).toBe('eleven_v3');
    expect(getModelIdForEngine('eleven_v5')).toBe('eleven_v3');
    expect(getModelIdForEngine('undefined')).toBe('eleven_v3');
  });
});

describe('isElevenLabsEngine', () => {
  it('三个 ElevenLabs 系引擎都算 EL', () => {
    expect(isElevenLabsEngine('elevenlabs')).toBe(true);
    expect(isElevenLabsEngine('eleven_multilingual_v2')).toBe(true);
    expect(isElevenLabsEngine('eleven_v4')).toBe(true);
  });

  it('其它引擎不算 EL', () => {
    expect(isElevenLabsEngine('minimax')).toBe(false);
    expect(isElevenLabsEngine('edgeTts')).toBe(false);
    expect(isElevenLabsEngine('webSpeech')).toBe(false);
    expect(isElevenLabsEngine('')).toBe(false);
  });
});

describe('getElevenLabsEngineLabel', () => {
  it('每个 EL 系引擎都有可区分的显示名', () => {
    expect(getElevenLabsEngineLabel('elevenlabs')).toBe('ElevenLabs');
    expect(getElevenLabsEngineLabel('eleven_multilingual_v2')).toBe('ElevenLabs Multilingual V2');
    expect(getElevenLabsEngineLabel('eleven_v4')).toBe('ElevenLabs v4');
  });

  it('未知引擎回退到默认显示名', () => {
    expect(getElevenLabsEngineLabel('minimax')).toBe('ElevenLabs');
  });
});

describe('不同模型的云端缓存隔离', () => {
  const TEXT = 'The first move is what sets everything in motion.';
  const VOICE = 'voice-el';

  it('v3 与 v4 的缓存键不同', () => {
    const keyV3 = generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', 'eleven_v3');
    const keyV4 = generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', 'eleven_v4');
    expect(keyV3).not.toBe(keyV4);
  });

  it('v4 与 multilingual_v2 的缓存键不同', () => {
    const keyV2 = generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', ELEVEN_MULTILINGUAL_V2_MODEL);
    const keyV4 = generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', ELEVEN_V4_MODEL);
    expect(keyV2).not.toBe(keyV4);
  });

  it('不同模型落到不同的存储路径', () => {
    const pathV3 = generateStoragePath('elevenlabs', generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', 'eleven_v3'));
    const pathV4 = generateStoragePath('elevenlabs', generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', 'eleven_v4'));
    expect(pathV3).not.toBe(pathV4);
    expect(pathV4.startsWith('elevenlabs/v2/')).toBe(true);
  });

  it('同一模型的缓存键稳定可复现', () => {
    const a = generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', ELEVEN_V4_MODEL);
    const b = generateCloudCacheKey(TEXT, VOICE, 'elevenlabs', ELEVEN_V4_MODEL);
    expect(a).toBe(b);
  });
});

describe('请求体带上所选模型（端到端）', () => {
  const API_KEY = `sk_${'0'.repeat(40)}`;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const stubFetch = () => {
    // 用普通对象而非真实 Response：jsdom 的 Response.blob() 依赖 stream，Node 环境下不可用
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
        blob: () => Promise.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' })),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, calls };
  };

  /** 取出第一次 fetch 的请求体 */
  const readRequestBody = (calls: Array<{ url: string; init?: RequestInit }>): Record<string, unknown> => {
    expect(calls.length).toBeGreaterThan(0);
    const body = calls[0].init?.body;
    expect(typeof body).toBe('string');
    return JSON.parse(String(body)) as Record<string, unknown>;
  };

  it('选 eleven_v4 时请求体的 model_id 就是 eleven_v4', async () => {
    const { fetchMock, calls } = stubFetch();
    await elevenLabsService.fetchAudioBlob('Hello there', API_KEY, 'voice-el', ELEVEN_V4_MODEL);

    expect(fetchMock).toHaveBeenCalled();
    expect(calls[0].url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice-el?output_format=mp3_44100_128');
    const body = readRequestBody(calls);
    expect(body.model_id).toBe('eleven_v4');
    // 官方把 output_format 列为查询参数，请求体里不再携带
    expect(body.output_format).toBeUndefined();
  });

  it('不传模型时仍用 eleven_v3（既有行为不变）', async () => {
    const { calls } = stubFetch();
    await elevenLabsService.fetchAudioBlob('Hello there', API_KEY, 'voice-el');

    const body = readRequestBody(calls);
    expect(body.model_id).toBe('eleven_v3');
  });

  it('选 multilingual_v2 时请求体的 model_id 就是 multilingual_v2', async () => {
    const { calls } = stubFetch();
    await elevenLabsService.fetchAudioBlob('Hello there', API_KEY, 'voice-el', ELEVEN_MULTILINGUAL_V2_MODEL);

    const body = readRequestBody(calls);
    expect(body.model_id).toBe('eleven_multilingual_v2');
  });
});

/**
 * 清除语音缓存单元测试：删除范围必须与检查范围同宽，且清掉云端登记。
 *
 * 守的是两条边界：
 * - 换音色后的旧录音如果删不掉，这句话会被检查链永久拦住（有语音 → 禁止生成，又清除不了）；
 * - 云端登记如果不清，同步时会被原样写回，「清除」等于没清。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  deleteBySentence: vi.fn(async (_sentence: unknown, _hashOpts?: unknown) => ({ el: false, mm: false })),
  clearMetadata: vi.fn(async (_text: string, _engine: string) => undefined),
  clearLocal: vi.fn(async (_id: string) => ({}) as unknown),
  getSettings: vi.fn((): Record<string, unknown> => ({ ttsEngine: 'elevenlabs', elevenLabsVoiceId: 'voice-current' })),
}));

vi.mock('./elevenLabsCacheService', () => ({ elevenLabsCacheService: { deleteByText: async () => 0 } }));
vi.mock('./minimaxTtsService', () => ({
  minimaxTtsService: {
    deleteCacheByText: async () => 0,
    getDefaultVoiceId: () => 'voice-mm',
    getVoices: () => [{ id: 'voice-mm' }, { id: 'voice-mm-old' }],
  },
}));
vi.mock('./ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    deleteBySentence: (sentence: unknown, hashOpts?: unknown) => mocks.deleteBySentence(sentence, hashOpts),
    clearSentenceAudioMetadata: (text: string, engine: string) => mocks.clearMetadata(text, engine),
  },
}));
vi.mock('./storage', () => ({
  storageService: {
    clearSentenceAudio: (id: string) => mocks.clearLocal(id),
    getSettings: mocks.getSettings,
  },
}));
vi.mock('./elevenLabsService', () => ({
  EL_MODEL_VARIANTS: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
  getModelIdForEngine: () => 'eleven_multilingual_v2',
  elevenLabsService: { getDefaultVoiceId: () => 'voice-current' },
}));

import type { Sentence } from '../types';
import { sentenceAudioService } from './sentenceAudioService';
import { isHashNotFoundRemembered, rememberHashNotFound } from './ttsHashCandidates';
import { resetVoiceHistoryForTests, rememberUsedElevenLabsVoice } from './ttsVoiceHistory';

const SENTENCE = {
  id: 's1',
  english: 'Delete me thoroughly.',
  chinese: '',
  addedAt: 0,
  intervalIndex: 0,
  nextReviewDate: 0,
  timesReviewed: 0,
  tags: [],
  lastReviewedAt: 0,
  masteryLevel: 0,
  wrongDictations: 0,
  updatedAt: 0,
} satisfies Sentence;

describe('sentenceAudioService 清除语音', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    resetVoiceHistoryForTests();
  });

  it('① 删除时传入与检查链同一组候选（全部已知音色 + 旧版格式）', async () => {
    rememberUsedElevenLabsVoice('voice-used-once');

    await sentenceAudioService.deleteSentenceAudio(SENTENCE);

    expect(mocks.deleteBySentence).toHaveBeenCalledTimes(1);
    const [, hashOpts] = mocks.deleteBySentence.mock.calls[0];
    expect(hashOpts).toMatchObject({
      elevenLabsVoiceId: 'voice-current',
      historicalMinimaxVoiceIds: ['voice-mm', 'voice-mm-old'],
      includeLegacyV1: true,
    });
    expect((hashOpts as { historicalElevenLabsVoiceIds: string[] }).historicalElevenLabsVoiceIds).toContain('voice-used-once');
  });

  it('② 云端登记（两列）清掉，且登记先于本地清除', async () => {
    const order: string[] = [];
    mocks.clearMetadata.mockImplementation(async () => { order.push('metadata'); });
    mocks.clearLocal.mockImplementation(async () => { order.push('local'); return {}; });

    const result = await sentenceAudioService.deleteSentenceAudio(SENTENCE);

    expect(mocks.clearMetadata.mock.calls.map(c => c[1]).sort()).toEqual(['elevenlabs', 'minimax']);
    expect(order).toEqual(['metadata', 'metadata', 'local']);
    expect(result.metaCleared).toBe(true);
  });

  it('③ 候选参数构造失败时仍按登记路径删除，不中断流程', async () => {
    mocks.getSettings.mockImplementation(() => { throw new Error('settings broken'); });

    const result = await sentenceAudioService.deleteSentenceAudio(SENTENCE);

    expect(mocks.deleteBySentence).toHaveBeenCalledWith(SENTENCE, undefined);
    expect(result.success).toBe(true);
  });

  it('④ 清除后「已确认不存在」的记忆失效，可以立即重新生成', async () => {
    const key = `${SENTENCE.english.trim()}@@elevenlabs|eleven_multilingual_v2,eleven_v3,eleven_v4|voice-current|`;
    rememberHashNotFound(key);
    expect(isHashNotFoundRemembered(key)).toBe(true);

    await sentenceAudioService.deleteSentenceAudio(SENTENCE);

    expect(isHashNotFoundRemembered(key)).toBe(false);
  });
});

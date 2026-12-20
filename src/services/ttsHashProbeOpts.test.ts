/**
 * 检查链与删除链共用的候选参数单元测试。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./elevenLabsService', () => ({
  EL_MODEL_VARIANTS: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
  getModelIdForEngine: (engine: string) => (engine === 'eleven_v4' ? 'eleven_v4' : 'eleven_v3'),
  elevenLabsService: { getDefaultVoiceId: () => 'voice-default' },
}));
vi.mock('./minimaxTtsService', () => ({
  minimaxTtsService: {
    getDefaultVoiceId: () => 'voice-mm',
    getVoices: () => [{ id: 'voice-mm' }, { id: 'voice-mm-b' }],
  },
}));

import { buildFullHashProbeOpts } from './ttsHashProbeOpts';
import { resetVoiceHistoryForTests, rememberUsedElevenLabsVoice } from './ttsVoiceHistory';

describe('buildFullHashProbeOpts', () => {
  beforeEach(() => {
    localStorage.clear();
    resetVoiceHistoryForTests();
  });

  it('当前音色排第一，并带上全部已知音色与旧版格式', async () => {
    rememberUsedElevenLabsVoice('voice-used-before');

    const opts = await buildFullHashProbeOpts({
      ttsEngine: 'eleven_v4',
      elevenLabsVoiceId: 'voice-current',
      minimaxVoiceId: 'voice-mm-mine',
    });

    expect(opts).toMatchObject({
      engine: 'eleven_v4',
      modelId: 'eleven_v4',
      modelIds: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
      elevenLabsVoiceId: 'voice-current',
      minimaxVoiceId: 'voice-mm-mine',
      historicalMinimaxVoiceIds: ['voice-mm', 'voice-mm-b'],
      includeLegacyV1: true,
    });
    expect(opts.historicalElevenLabsVoiceIds).toContain('voice-used-before');
  });

  it('未设置音色时回退默认音色', async () => {
    const opts = await buildFullHashProbeOpts({});

    expect(opts.elevenLabsVoiceId).toBe('voice-default');
    expect(opts.minimaxVoiceId).toBe('voice-mm');
    expect(opts.engine).toBe('elevenlabs');
  });
});

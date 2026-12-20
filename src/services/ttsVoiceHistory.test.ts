/**
 * 音色来源记录单元测试：已知音色 = 默认音色 ∪ 账号音色 ∪ 本机用过的音色。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getKnownElevenLabsVoiceIds,
  rememberAccountElevenLabsVoices,
  rememberUsedElevenLabsVoice,
  resetVoiceHistoryForTests,
} from './ttsVoiceHistory';
import { DEFAULT_VOICES } from './elevenLabsVoices';

describe('ttsVoiceHistory 音色来源记录', () => {
  beforeEach(() => {
    localStorage.clear();
    resetVoiceHistoryForTests();
  });

  it('未记录时只有默认音色', () => {
    expect(getKnownElevenLabsVoiceIds()).toEqual(DEFAULT_VOICES.map(v => v.voice_id));
  });

  it('记下账号音色与本机用过的音色后并入已知集合，且去重', () => {
    const custom = 'custom-voice-0001';
    const used = 'used-voice-0002';

    rememberAccountElevenLabsVoices([custom, DEFAULT_VOICES[0].voice_id, '', null]);
    rememberUsedElevenLabsVoice(used);
    rememberUsedElevenLabsVoice(used);
    rememberUsedElevenLabsVoice('   ');

    const known = getKnownElevenLabsVoiceIds();
    expect(known).toContain(custom);
    expect(known).toContain(used);
    expect(new Set(known).size).toBe(known.length);
    expect(known).toHaveLength(DEFAULT_VOICES.length + 2);
  });

  it('存储内容损坏时回退到默认音色，不抛错', () => {
    localStorage.setItem('tts-account-elevenlabs-voices', '{not json');
    localStorage.setItem('tts-used-elevenlabs-voices', JSON.stringify({ a: 1 }));

    expect(getKnownElevenLabsVoiceIds()).toEqual(DEFAULT_VOICES.map(v => v.voice_id));
  });
});

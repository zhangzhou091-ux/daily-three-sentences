/**
 * 哈希兜底候选（叶子模块）单元测试。
 *
 * 只验证三件事：候选集合的构成、候选路径与上传算法逐字一致、记忆键随音色 / 模型变化。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  buildHashCandidates,
  hashCandidateKey,
  rememberHashNotFound,
  isHashNotFoundRemembered,
  forgetHashNotFound,
  type HashCandidateOpts,
} from './ttsHashCandidates';
import { generateHashAudioPath } from './cloudAudioPaths';
import { RECOMMENDED_VOICE_IDS } from './elevenLabsVoices';

const MODEL_VARIANTS = ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'];

const baseOpts = (overrides: Partial<HashCandidateOpts> = {}): HashCandidateOpts => ({
  engine: 'elevenlabs',
  modelId: 'eleven_multilingual_v2',
  modelIds: MODEL_VARIANTS,
  elevenLabsVoiceId: 'voice-el',
  minimaxVoiceId: 'voice-mm',
  ...overrides,
});

describe('ttsHashCandidates 候选集合构成', () => {
  it('ElevenLabs 当前模型排第一，其余变体各一条，MiniMax 一条', () => {
    const candidates = buildHashCandidates('hello world', baseOpts());

    expect(candidates.map(c => c.engine)).toEqual(['elevenlabs', 'elevenlabs', 'elevenlabs', 'minimax']);
    expect(candidates.map(c => c.modelId)).toEqual(['eleven_multilingual_v2', 'eleven_v3', 'eleven_v4', undefined]);
    // 哈希候选恒为「非登记路径」：404 时不得清 sentences 表的登记
    expect(candidates.every(c => c.registered === false)).toBe(true);
  });

  it('换当前模型时，该模型排到第一位，总数不变', () => {
    const candidates = buildHashCandidates('hello world', baseOpts({ modelId: 'eleven_v4' }));

    expect(candidates.map(c => c.modelId)).toEqual(['eleven_v4', 'eleven_v3', 'eleven_multilingual_v2', undefined]);
  });

  it('未传 MiniMax 音色时只有 ElevenLabs 候选', () => {
    const candidates = buildHashCandidates('hello world', baseOpts({ minimaxVoiceId: undefined }));

    expect(candidates.every(c => c.engine === 'elevenlabs')).toBe(true);
    expect(candidates).toHaveLength(3);
  });

  it('未传音色时回退默认音色，未传模型时回退变体第一条', () => {
    const candidates = buildHashCandidates('hello world', {
      engine: 'elevenlabs',
      modelIds: MODEL_VARIANTS,
    });

    expect(candidates[0].voice).toBe(RECOMMENDED_VOICE_IDS[0]);
    expect(candidates[0].modelId).toBe('eleven_v3');
  });
});

describe('ttsHashCandidates 候选路径与上传算法一致', () => {
  it('每条候选路径都等于 generateHashAudioPath 的产物', () => {
    const text = '  hello world  ';
    const candidates = buildHashCandidates(text, baseOpts());

    expect(candidates[0].path).toBe(generateHashAudioPath('hello world', 'voice-el', 'elevenlabs', 'eleven_multilingual_v2'));
    expect(candidates[1].path).toBe(generateHashAudioPath('hello world', 'voice-el', 'elevenlabs', 'eleven_v3'));
    expect(candidates[2].path).toBe(generateHashAudioPath('hello world', 'voice-el', 'elevenlabs', 'eleven_v4'));
    expect(candidates[3].path).toBe(generateHashAudioPath('hello world', 'voice-mm', 'minimax'));
  });

  it('文本首尾空白不影响候选路径（上传前同样会 trim）', () => {
    expect(buildHashCandidates(' hello ', baseOpts())).toEqual(buildHashCandidates('hello', baseOpts()));
  });
});

describe('ttsHashCandidates 记忆键', () => {
  it('换音色 / 换模型后记忆键变化，旧记忆不再命中', () => {
    const key = hashCandidateKey('hello world', baseOpts());

    expect(hashCandidateKey('hello world', baseOpts({ elevenLabsVoiceId: 'voice-other' }))).not.toBe(key);
    expect(hashCandidateKey('hello world', baseOpts({ modelId: 'eleven_v4' }))).not.toBe(key);
    expect(hashCandidateKey('hello world', baseOpts({ minimaxVoiceId: 'voice-mm-2' }))).not.toBe(key);
    expect(hashCandidateKey('other text', baseOpts())).not.toBe(key);
  });

  it('同一组参数得到同一个键（trim 后比较）', () => {
    expect(hashCandidateKey(' hello ', baseOpts())).toBe(hashCandidateKey('hello', baseOpts()));
  });
});

describe('ttsHashCandidates 已确认不存在记忆', () => {
  const key = (text: string, opts = baseOpts()) => hashCandidateKey(text, opts);

  beforeEach(() => {
    forgetHashNotFound('hello world');
    forgetHashNotFound('other text');
  });

  it('未记录时不命中；记录后命中', () => {
    expect(isHashNotFoundRemembered(key('hello world'))).toBe(false);
    rememberHashNotFound(key('hello world'));
    expect(isHashNotFoundRemembered(key('hello world'))).toBe(true);
  });

  it('换音色后记忆不命中（键随音色变化）', () => {
    rememberHashNotFound(key('hello world'));
    expect(isHashNotFoundRemembered(key('hello world', baseOpts({ elevenLabsVoiceId: 'voice-other' })))).toBe(false);
  });

  it('按文本清除：同一句在所有音色 / 模型下的记忆一并失效', () => {
    rememberHashNotFound(key('hello world'));
    rememberHashNotFound(key('hello world', baseOpts({ modelId: 'eleven_v4' })));
    rememberHashNotFound(key('other text'));

    forgetHashNotFound('hello world');

    expect(isHashNotFoundRemembered(key('hello world'))).toBe(false);
    expect(isHashNotFoundRemembered(key('hello world', baseOpts({ modelId: 'eleven_v4' })))).toBe(false);
    // 别的句子不受影响
    expect(isHashNotFoundRemembered(key('other text'))).toBe(true);
  });

  it('online 事件清空记忆（网络恢复后重新探测）', () => {
    rememberHashNotFound(key('hello world'));
    expect(isHashNotFoundRemembered(key('hello world'))).toBe(true);

    window.dispatchEvent(new Event('online'));

    expect(isHashNotFoundRemembered(key('hello world'))).toBe(false);
  });

  it('TTL 过期后不再命中', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    rememberHashNotFound(key('hello world'));
    expect(isHashNotFoundRemembered(key('hello world'))).toBe(true);

    now.mockReturnValue(1_000 + 30_001);
    expect(isHashNotFoundRemembered(key('hello world'))).toBe(false);
    now.mockRestore();
  });
});

describe('ttsHashCandidates 历史音色与旧版格式扩展', () => {
  const expanded = (overrides: Partial<HashCandidateOpts> = {}): HashCandidateOpts =>
    baseOpts({
      historicalElevenLabsVoiceIds: ['voice-old-a', 'voice-old-b'],
      historicalMinimaxVoiceIds: ['voice-mm-old'],
      includeLegacyV1: true,
      ...overrides,
    });

  it('不传扩展参数时，候选与改动前逐条相同（回归基准）', () => {
    const candidates = buildHashCandidates('hello world', baseOpts()).map(c => c.path);
    const expected = [
      generateHashAudioPath('hello world', 'voice-el', 'elevenlabs', 'eleven_multilingual_v2'),
      generateHashAudioPath('hello world', 'voice-el', 'elevenlabs', 'eleven_v3'),
      generateHashAudioPath('hello world', 'voice-el', 'elevenlabs', 'eleven_v4'),
      generateHashAudioPath('hello world', 'voice-mm', 'minimax'),
    ];

    expect(candidates).toEqual(expected);
    // 记忆键同样不变
    expect(hashCandidateKey('hello world', baseOpts())).toBe(
      'hello world@@elevenlabs|eleven_multilingual_v2,eleven_v3,eleven_v4|voice-el|voice-mm'
    );
  });

  it('历史音色的候选排在当前音色之后，且每个音色都覆盖全部模型', () => {
    const candidates = buildHashCandidates('hello world', expanded({ includeLegacyV1: false }));

    expect(candidates.map(c => c.voice)).toEqual([
      'voice-el', 'voice-el', 'voice-el',
      'voice-old-a', 'voice-old-a', 'voice-old-a',
      'voice-old-b', 'voice-old-b', 'voice-old-b',
      'voice-mm', 'voice-mm-old',
    ]);
    const oldA = candidates.find(c => c.voice === 'voice-old-a' && c.modelId === 'eleven_v3');
    expect(oldA?.path).toBe(generateHashAudioPath('hello world', 'voice-old-a', 'elevenlabs', 'eleven_v3'));
    expect(oldA?.registered).toBe(false);
  });

  it('历史音色里重复当前音色时去重', () => {
    const candidates = buildHashCandidates('hello world', expanded({
      historicalElevenLabsVoiceIds: ['voice-el', 'voice-old-a', 'voice-old-a'],
      includeLegacyV1: false,
    }));

    expect(candidates.filter(c => c.voice === 'voice-el')).toHaveLength(3);
    expect(candidates.filter(c => c.voice === 'voice-old-a')).toHaveLength(3);
  });

  it('开启旧版格式后，每条现行路径追加一条 elevenlabs/<key>.mp3', () => {
    const v2 = buildHashCandidates('hello world', baseOpts());
    const withV1 = buildHashCandidates('hello world', baseOpts({ includeLegacyV1: true }));

    expect(withV1).toHaveLength(v2.length * 2 - 1);
    expect(withV1[1].path).toMatch(/^elevenlabs\/elevenlabs_[a-z0-9]+_\d+\.mp3$/);
    expect(withV1[1].path).not.toContain('/v2/');
    // MiniMax 没有旧版格式，不追加
    expect(withV1.filter(c => c.engine === 'minimax')).toHaveLength(1);
  });

  it('记忆键随音色集合与旧版格式开关变化；集合顺序不同视为同一组', () => {
    const plain = hashCandidateKey('hello world', baseOpts());
    const a = hashCandidateKey('hello world', expanded());
    const b = hashCandidateKey('hello world', expanded({ historicalElevenLabsVoiceIds: ['voice-old-b', 'voice-old-a'] }));

    expect(a).not.toBe(plain);
    expect(a).toBe(b);
    expect(hashCandidateKey('hello world', expanded({ includeLegacyV1: false }))).not.toBe(a);
  });
});

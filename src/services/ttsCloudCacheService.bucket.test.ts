/**
 * 「Supabase 已有语音即禁止生成」检查链单元测试。
 *
 * 覆盖三件事：
 * 1. 桶清单命中（换音色后的旧录音）→ 判定已存在；清单不可用 → 回退到改动前的逐条探测；
 * 2. 登记指向的文件已不存在时不再直接放行，而是继续按桶清单找这句话的其他文件；
 * 3. 登记写入只写登记列；清除语音时删除范围与检查范围同宽。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  supabase: { isReady: true, userName: 'tester', client: null as unknown },
  list: vi.fn(),
  remove: vi.fn(),
  lookup: { data: null as unknown, error: null as unknown },
  update: { error: null as unknown, count: 1 as number | null },
  updates: [] as unknown[],
}));

vi.mock('./supabaseService', () => ({ supabaseService: state.supabase }));
vi.mock('./dbService', () => ({
  dbService: { findByEnglish: vi.fn(async () => null), put: vi.fn(async () => undefined) },
}));

import { ttsCloudCacheService } from './ttsCloudCacheService';
import { generateHashAudioPath } from './cloudAudioPaths';
import { forgetHashNotFound, type HashCandidateOpts } from './ttsHashCandidates';
import { resetBucketSnapshotForTests } from './ttsBucketIndex';

const PUBLIC_URL = 'https://demo.supabase.co/storage/v1/object/public/tts-audio-cache/x';

const TEXT = 'The sauce is sweet and a little salty.';

const PROBE: HashCandidateOpts = {
  engine: 'elevenlabs',
  modelId: 'eleven_multilingual_v2',
  modelIds: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
  elevenLabsVoiceId: 'voice-current',
  minimaxVoiceId: 'voice-mm',
  historicalElevenLabsVoiceIds: ['voice-current', 'voice-sarah'],
  historicalMinimaxVoiceIds: ['voice-mm'],
  includeLegacyV1: true,
};

const currentPath = (model = 'eleven_multilingual_v2') =>
  generateHashAudioPath(TEXT, 'voice-current', 'elevenlabs', model);
const sarahPath = () => generateHashAudioPath(TEXT, 'voice-sarah', 'elevenlabs', 'eleven_v3');
const mmPath = () => generateHashAudioPath(TEXT, 'voice-mm', 'minimax');

/** 链式查询桩：single() 返回登记查询结果 */
const makeChain = () => {
  const self: Record<string, unknown> = {};
  Object.assign(self, {
    ilike: () => self,
    limit: () => self,
    abortSignal: () => self,
    eq: () => self,
    single: async () => state.lookup,
  });
  return self;
};

const useClient = () => {
  state.supabase.client = {
    storage: {
      from: () => ({
        list: (...args: unknown[]) => state.list(...args),
        remove: (...args: unknown[]) => state.remove(...args),
        getPublicUrl: (path: string) => ({ data: { publicUrl: `${PUBLIC_URL}/${path}` } }),
        download: async () => ({ data: null, error: { message: 'not found' } }),
      }),
    },
    from: () => ({
      select: () => makeChain(),
      update: (payload: unknown) => ({
        eq: () => ({ ilike: async () => { state.updates.push(payload); return state.update; } }),
      }),
    }),
  };
};

type FakeResponse = { ok: boolean; status: number; body?: string };
const makeResponse = (r: FakeResponse) => ({
  ok: r.ok,
  status: r.status,
  headers: { get: () => null },
  text: async () => r.body ?? '',
  blob: async () => new Blob(['audio']),
  body: null,
});
const stubFetch = (respond: (url: string, init?: RequestInit) => FakeResponse) => {
  const fn = vi.fn(async (url: string, init?: RequestInit) => makeResponse(respond(url, init)));
  vi.stubGlobal('fetch', fn);
  return fn;
};
const existsEverywhere = () => stubFetch(() => ({ ok: true, status: 200 }));
const notFoundEverywhere = () => stubFetch(() => ({ ok: false, status: 404, body: '' }));
/** 只有指定路径存在（按 HEAD / Range 的调用序号无法区分路径，这里用 URL 判断） */
const onlyTheseExist = (paths: string[]) => {
  const marks = paths.map(p => p.split('/').pop()!.replace(/\.(wav|mp3)$/, ''));
  return stubFetch(url => (marks.some(m => url.includes(m)) ? { ok: true, status: 200 } : { ok: false, status: 404, body: '' }));
};

const listBucket = (paths: string[]) => {
  state.list.mockImplementation(async (prefix: string) => ({
    data: paths.filter(p => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map(name => ({ name: name.slice(prefix.length), id: `id-${name}` })),
    error: null,
  }));
};

describe('ttsCloudCacheService › 桶清单检查链', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    resetBucketSnapshotForTests();
    forgetHashNotFound(TEXT);
    useClient();
    // 默认：本地与云端都没有登记、清单为空
    state.lookup = { data: null, error: null };
    state.update = { error: null, count: 1 };
    state.updates = [];
    listBucket([]);
  });

  it('① 换音色：登记为空，桶里有旧音色的录音 → 已存在，且零探测请求', async () => {
    listBucket([sarahPath()]);
    const fetchMock = existsEverywhere();

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result.exists).toBe(true);
    expect(result.path).toBe(sarahPath());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('② 清单里有旧版格式（mp3）或 MiniMax 文件时同样命中', async () => {
    const legacy = `elevenlabs/${currentPath('eleven_v3').split('/').pop()!.replace(/\.wav$/, '.mp3')}`;
    listBucket([legacy, mmPath()]);

    const byLegacy = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });
    expect(byLegacy.path).toBe(legacy);
  });

  it('③ 清单可用且没有任何候选 → 明确「没有」，零探测请求', async () => {
    const fetchMock = existsEverywhere();

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result).toEqual({ exists: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('④ 清单不可用 → 回退到改动前的逐条探测，且只探当前音色的候选', async () => {
    state.list.mockResolvedValue({ data: null, error: { message: 'Forbidden' } });
    const fetchMock = notFoundEverywhere();

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result).toEqual({ exists: false });
    // 每个候选 HEAD + Range 各一次；候选 = 当前音色 × 3 模型 + MiniMax × 1 = 4 条
    expect(fetchMock).toHaveBeenCalledTimes(8);
    const urls = fetchMock.mock.calls.map(c => String(c[0]));
    const sarahMark = sarahPath().split('/').pop()!.replace('.wav', '');
    expect(urls.some(u => u.includes(sarahMark))).toBe(false);
  });

  it('⑤ 清单不可用且探测问不出结果 → 无法确认，不放行', async () => {
    state.list.mockResolvedValue({ data: null, error: { message: 'Forbidden' } });
    stubFetch(() => { throw new TypeError('network down'); });

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result).toEqual({ exists: false, error: true });
  });
});

describe('ttsCloudCacheService › 登记指向的文件已不存在（不得直接放行）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    resetBucketSnapshotForTests();
    forgetHashNotFound(TEXT);
    useClient();
    listBucket([]);
  });

  it('⑥ 登记路径 404，但桶里还有这句话其他音色的文件 → 仍然禁止生成', async () => {
    const registered = `elevenlabs/v2/registered-but-deleted.wav`;
    state.lookup = { data: { tts_audio_path_el: registered, tts_audio_path_mm: null }, error: null };
    notFoundEverywhere();
    listBucket([sarahPath()]);

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result).toEqual({ exists: true, engine: 'elevenlabs', path: sarahPath() });
  });

  it('⑦ 登记路径 404，桶里也没有其他文件 → 保持原行为：按孤儿登记放行', async () => {
    state.lookup = { data: { tts_audio_path_el: 'elevenlabs/v2/registered-but-deleted.wav', tts_audio_path_mm: null }, error: null };
    notFoundEverywhere();

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result).toEqual({ exists: false });
  });

  it('⑧ 登记路径存在 → 直接判定已存在，不做其他查询', async () => {
    state.lookup = { data: { tts_audio_path_el: 'elevenlabs/v2/there.wav', tts_audio_path_mm: null }, error: null };
    existsEverywhere();

    const result = await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: PROBE });

    expect(result.exists).toBe(true);
    expect(state.list).not.toHaveBeenCalled();
  });
});

describe('ttsCloudCacheService › 登记写入', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    resetBucketSnapshotForTests();
    useClient();
    state.updates = [];
    state.update = { error: null, count: 1 };
  });

  it('⑨ 只写登记列（不再有同请求的索引写入）', async () => {
    const result = await ttsCloudCacheService.updateSentenceAudioPath(TEXT, 'voice-current', 'elevenlabs', 'eleven_v3', 'elevenlabs/v2/x.wav');

    expect(result.cloudOk).toBe(true);
    expect(state.updates).toEqual([{ tts_audio_path_el: 'elevenlabs/v2/x.wav', updatedat: expect.any(Number) }]);
  });

  it('⑩ MiniMax 登记写进 tts_audio_path_mm 列', async () => {
    const result = await ttsCloudCacheService.updateSentenceAudioPath(TEXT, 'voice-mm', 'minimax', '', 'minimax/x.mp3');

    expect(result.cloudOk).toBe(true);
    expect(state.updates).toEqual([{ tts_audio_path_mm: 'minimax/x.mp3', updatedat: expect.any(Number) }]);
  });

  it('⑪ 匹配 0 行 → 视为可重试失败（不留下有文件无登记的孤儿）', async () => {
    state.update = { error: null, count: 0 };

    const result = await ttsCloudCacheService.updateSentenceAudioPath(TEXT, 'voice-current', 'elevenlabs', 'eleven_v3', 'elevenlabs/v2/x.wav');

    expect(result.cloudOk).toBe(false);
  });

  it('⑫ 更新报错 → 视为失败，可重试', async () => {
    state.update = { error: { message: 'network' }, count: null };

    const result = await ttsCloudCacheService.updateSentenceAudioPath(TEXT, 'voice-current', 'elevenlabs', 'eleven_v3', 'elevenlabs/v2/x.wav');

    expect(result.cloudOk).toBe(false);
  });
});

describe('ttsCloudCacheService › 清除语音的删除范围', () => {
  const sentence = { english: TEXT, ttsAudioPathEl: undefined, ttsAudioPathMm: undefined };
  const removedPaths = () => state.remove.mock.calls.map(c => c[0][0]);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    resetBucketSnapshotForTests();
    state.supabase.client = null;
    useClient();
    state.remove.mockResolvedValue({ error: null });
  });

  it('⑬ 不传候选参数时只删登记路径（与改动前一致）', async () => {
    const withRegistered = { ...sentence, ttsAudioPathEl: 'elevenlabs/v2/reg.wav' };

    await ttsCloudCacheService.deleteBySentence(withRegistered);

    expect(removedPaths()).toEqual(['elevenlabs/v2/reg.wav']);
  });

  it('⑭ 清单可用：只删清单里确实存在的候选，不发探测请求', async () => {
    listBucket([sarahPath(), mmPath()]);
    const fetchMock = existsEverywhere();

    await ttsCloudCacheService.deleteBySentence(sentence, PROBE);

    expect(removedPaths().sort()).toEqual([sarahPath(), mmPath()].sort());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('⑮ 清单不可用：逐条探测，确认存在才删', async () => {
    state.list.mockResolvedValue({ data: null, error: { message: 'Forbidden' } });
    // 该音色该模型的现行文件与旧版格式文件同名（只差扩展名），这里都算存在
    const sarahLegacy = `elevenlabs/${sarahPath().split('/').pop()!.replace(/\.wav$/, '.mp3')}`;
    onlyTheseExist([sarahPath()]);

    await ttsCloudCacheService.deleteBySentence(sentence, PROBE);

    expect(removedPaths().sort()).toEqual([sarahPath(), sarahLegacy].sort());
  });

  it('⑯ 清单不可用且探测问不出结果 → 一个都不删', async () => {
    state.list.mockResolvedValue({ data: null, error: { message: 'Forbidden' } });
    stubFetch(() => { throw new TypeError('network down'); });

    await ttsCloudCacheService.deleteBySentence(sentence, PROBE);

    expect(state.remove).not.toHaveBeenCalled();
  });
});

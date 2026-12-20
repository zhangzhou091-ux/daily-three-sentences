/**
 * v3.1 第 2 / 5 项单元测试：文件存在性三态 + 管理页守卫的 error 标记。
 *
 * 这组测试守的是一条高风险边界：把「探测失败」误判成「文件不存在」会让调用方清掉
 * 仍然有效的元数据，从此守卫不再知道云端有这条音频——重复生成被永久打开。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const storageDownload = vi.fn();
const getPublicUrl = vi.fn();
const sentencesSingle = vi.fn();
const localFindByEnglish = vi.fn();

// vi.mock 工厂会被提升到模块顶部：可变状态必须放进 vi.hoisted，否则报「初始化前访问」
const { supabaseState } = vi.hoisted(() => ({
  supabaseState: {
    isReady: true,
    userName: 'tester' as string,
    client: null as unknown,
  },
}));

vi.mock('./supabaseService', () => ({
  supabaseService: supabaseState,
}));

const makeSupabaseClient = () => ({
  storage: {
    from: () => ({
      download: (...args: unknown[]) => storageDownload(...args),
      getPublicUrl: (path: string) => getPublicUrl(path),
    }),
  },
  from: () => ({
    select: () => ({
      ilike: () => ({
        limit: () => ({
          // abortSignal：登记查询现在带 10 秒预算，链上多这一环
          abortSignal: () => ({
            eq: () => ({ single: () => sentencesSingle() }),
          }),
        }),
      }),
    }),
  }),
});

vi.mock('./dbService', () => ({
  dbService: {
    findByEnglish: (...args: unknown[]) => localFindByEnglish(...args),
    put: vi.fn(async () => undefined),
  },
}));

import { ttsCloudCacheService } from './ttsCloudCacheService';
import { supabaseService } from './supabaseService';
import { generateHashAudioPath } from './cloudAudioPaths';
import { forgetHashNotFound, type HashCandidateOpts } from './ttsHashCandidates';

const PUBLIC_URL = 'https://demo.supabase.co/storage/v1/object/public/tts-audio-cache/a.wav';

type FakeResponse = { ok: boolean; status: number; body?: string; headers?: Record<string, string> };

const makeResponse = (r: FakeResponse) => ({
  ok: r.ok,
  status: r.status,
  headers: { get: (name: string) => r.headers?.[name.toLowerCase()] ?? null },
  text: async () => r.body ?? '',
  blob: async () => new Blob(['audio']),
  body: null,
});

/** 按 HEAD / Range 的调用顺序依次返回； honors abort signal */
const stubFetch = (responses: Array<FakeResponse | Error>) => {
  let call = 0;
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const next = responses[Math.min(call, responses.length - 1)];
    call++;
    if (next instanceof Error) throw next;
    return makeResponse(next);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};

describe('ttsCloudCacheService › verifyFileExistsDetailed（三态）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    supabaseState.isReady = true;
    supabaseState.userName = 'tester';
    supabaseState.client = makeSupabaseClient();
    getPublicUrl.mockReturnValue({ data: { publicUrl: PUBLIC_URL } });
  });

  it('HEAD 2xx → exists', async () => {
    stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('exists');
  });

  it('HEAD 404 → notFound', async () => {
    stubFetch([{ ok: false, status: 404 }]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('notFound');
  });

  it('HEAD 非预期状态码、Range 错误体含明确 404 证据 → notFound', async () => {
    const fetchMock = stubFetch([
      { ok: false, status: 400 },
      { ok: false, status: 400, body: '{"statusCode":"404","error":"not_found","message":"Object not found"}' },
    ]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('notFound');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({ Range: 'bytes=0-0' });
  });

  it('HEAD 405 + Range 206 → exists', async () => {
    stubFetch([{ ok: false, status: 405 }, { ok: false, status: 206 }]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('exists');
  });

  it('HEAD 404、Range 错误体是存储桶级 404（Bucket not found）→ unknown：桶的判断先于状态码判断', async () => {
    const fetchMock = stubFetch([
      { ok: false, status: 404 },
      { ok: false, status: 404, body: '{"statusCode":"404","error":"not_found","message":"Bucket not found"}' },
    ]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('unknown');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('HEAD 404、Range 404 且错误体为空 → 仍按对象不存在处理（旧行为不变）', async () => {
    const fetchMock = stubFetch([
      { ok: false, status: 404 },
      { ok: false, status: 404, body: '' },
    ]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('notFound');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('私有桶 403 + SDK 报存储桶不存在 → unknown，不是 notFound', async () => {
    stubFetch([{ ok: false, status: 403 }]);
    storageDownload.mockResolvedValueOnce({ data: null, error: { message: 'Bucket not found' } });
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('unknown');
  });

  it('服务端 5xx 且错误体无「不存在」证据 → unknown（不得当作孤儿）', async () => {
    stubFetch([{ ok: false, status: 400 }, { ok: false, status: 500, body: '<html>gateway timeout</html>' }]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('unknown');
  });

  it('错误体体积超限（可能是被拦截的音频/大页面）→ unknown，不读正文', async () => {
    const fetchMock = stubFetch([
      { ok: false, status: 400 },
      { ok: false, status: 500, body: 'x'.repeat(10), headers: { 'content-length': '99999' } },
    ]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('unknown');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('网络异常（fetch 抛错）→ unknown', async () => {
    stubFetch([new TypeError('Failed to fetch')]);
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('unknown');
  });

  it('探测被中止（超时 / 取消）→ unknown', async () => {
    stubFetch([{ ok: true, status: 200 }]);
    const controller = new AbortController();
    controller.abort();
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav', controller.signal)).toBe('unknown');
  });

  it('私有桶 403 → SDK 下载第二判定：成功 = exists，SDK 报不存在 = notFound', async () => {
    stubFetch([{ ok: false, status: 403 }]);
    storageDownload.mockResolvedValueOnce({ data: new Blob(['x']), error: null });
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('exists');

    stubFetch([{ ok: false, status: 403 }]);
    storageDownload.mockResolvedValueOnce({ data: null, error: { message: 'Object not found' } });
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('notFound');

    stubFetch([{ ok: false, status: 403 }]);
    storageDownload.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('elevenlabs/v2/a.wav')).toBe('unknown');
  });

  it('空路径 → notFound（无路径即无可验证的对象）', async () => {
    expect(await ttsCloudCacheService.verifyFileExistsDetailed('   ')).toBe('notFound');
  });

  it('旧布尔接口 verifyFileExists：仅 exists 为 true', async () => {
    stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.verifyFileExists('elevenlabs/v2/a.wav')).toBe(true);

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await ttsCloudCacheService.verifyFileExists('elevenlabs/v2/a.wav')).toBe(false);
  });
});

describe('ttsCloudCacheService › checkCloudAudioExists（error 标记）', () => {
  const TEXT = 'Hello world';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    supabaseState.isReady = true;
    supabaseState.userName = 'tester';
    supabaseState.client = makeSupabaseClient();
    getPublicUrl.mockReturnValue({ data: { publicUrl: PUBLIC_URL } });
    localFindByEnglish.mockResolvedValue(null);
    sentencesSingle.mockResolvedValue({ data: null, error: null });
  });

  it('本地无记录 + 云端查到路径 + 文件存在 → exists，无 error', async () => {
    sentencesSingle.mockResolvedValue({ data: { tts_audio_path_el: 'elevenlabs/v2/a.wav', tts_audio_path_mm: null }, error: null });
    stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: true, engine: 'elevenlabs', path: 'elevenlabs/v2/a.wav' });
  });

  it('云端确认查无此句（PGRST116）→ 查到没有，不是错误', async () => {
    sentencesSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } });
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false });
  });

  it('云端查询网络失败 → error:true（无法确认，管理页须阻止）', async () => {
    sentencesSingle.mockResolvedValue({ data: null, error: { code: 'YN0001', message: 'Failed to fetch' } });
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false, error: true });
  });

  it('云端查询抛异常 → error:true', async () => {
    sentencesSingle.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false, error: true });
  });

  it('有元数据 + 文件探测网络失败 → error:true（旧版在此误判孤儿并放行，这就是 iPhone 弱信号下的洞）', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'elevenlabs/v2/a.wav', ttsAudioPathMm: null });
    stubFetch([new TypeError('Failed to fetch')]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false, error: true });
  });

  it('有元数据 + 文件确认 404 → 真孤儿：exists:false 且无 error（合法自愈）', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'elevenlabs/v2/a.wav', ttsAudioPathMm: null });
    stubFetch([{ ok: false, status: 404 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false });
  });

  it('两个候选：第一个探测 unknown、第二个确认存在 → exists（任一确认即为已存在）', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'elevenlabs/v2/a.wav', ttsAudioPathMm: 'minimax/b.mp3' });
    stubFetch([new TypeError('Failed to fetch'), { ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: true, engine: 'minimax', path: 'minimax/b.mp3' });
  });

  it("本地 'pending' 占位符不参与文件验证（交给 L1 元数据守卫）", async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'pending', ttsAudioPathMm: null });
    const fetchMock = stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skipFileVerify（弱网）：仅凭元数据判定，不发探测请求', async () => {
    localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'elevenlabs/v2/a.wav', ttsAudioPathMm: null });
    const fetchMock = stubFetch([{ ok: false, status: 404 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { skipFileVerify: true })).toEqual({ exists: true, engine: 'elevenlabs', path: 'elevenlabs/v2/a.wav' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ttsCloudCacheService › checkCloudAudioExists 哈希兜底探测（登记路径为空）', () => {
  const TEXT = 'Hello hash probe world';
  const HASH_PROBE: HashCandidateOpts = {
    engine: 'elevenlabs',
    modelId: 'eleven_multilingual_v2',
    modelIds: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
    elevenLabsVoiceId: 'voice-el',
    minimaxVoiceId: 'voice-mm',
  };
  const hashElPath = generateHashAudioPath(TEXT, 'voice-el', 'elevenlabs', 'eleven_multilingual_v2');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    supabaseState.isReady = true;
    supabaseState.userName = 'tester';
    supabaseState.client = makeSupabaseClient();
    getPublicUrl.mockReturnValue({ data: { publicUrl: PUBLIC_URL } });
    localFindByEnglish.mockResolvedValue(null);
    sentencesSingle.mockResolvedValue({ data: null, error: null });
    // 记忆按文本缓存 30 秒，用例之间必须清掉，否则互相串味
    forgetHashNotFound(TEXT);
  });

  it('哈希路径命中 → exists:true（文件已上传、登记丢失）', async () => {
    stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE }))
      .toEqual({ exists: true, engine: 'elevenlabs', path: hashElPath });
  });

  it('全部 notFound → exists:false 且无 error', async () => {
    stubFetch([{ ok: false, status: 404 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE }))
      .toEqual({ exists: false });
  });

  it('探测 unknown → error:true（无法确认，管理页须阻止）', async () => {
    stubFetch([new TypeError('Failed to fetch')]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE }))
      .toEqual({ exists: false, error: true });
  });

  it('不传 hashProbe → 行为与改动前完全一致（不发探测请求）', async () => {
    const fetchMock = stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT)).toEqual({ exists: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('弱网（skipFileVerify）跳过哈希探测，但维持 fail-closed 拦截', async () => {
    const fetchMock = stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { skipFileVerify: true, hashProbe: HASH_PROBE }))
      .toEqual({ exists: false, error: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('client 为 null（纯本地）→ exists:false 且无 error', async () => {
    supabaseState.client = null;
    stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE }))
      .toEqual({ exists: false });
  });

  it('client 存在但 userName 缺失 → error:true（不得做无过滤查询）', async () => {
    supabaseState.userName = '';
    stubFetch([{ ok: true, status: 200 }]);
    expect(await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE }))
      .toEqual({ exists: false, error: true });
  });

  it('「已确认不存在」记忆命中 → 不重复探测', async () => {
    const fetchMock = stubFetch([{ ok: false, status: 404 }]);
    await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE });
    const firstCalls = fetchMock.mock.calls.length;
    expect(firstCalls).toBeGreaterThan(0);

    await ttsCloudCacheService.checkCloudAudioExists(TEXT, { hashProbe: HASH_PROBE });

    expect(fetchMock).toHaveBeenCalledTimes(firstCalls);
  });
});

describe('ttsCloudCacheService › downloadByPathDetailed（下载三态 + signal）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('SDK 报对象不存在 → notFound', async () => {
    storageDownload.mockResolvedValue({ data: null, error: { message: 'Object not found' } });
    expect(await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav')).toEqual({ notFound: true });
  });

  it('SDK 报存储桶不存在（状态码同为 404）→ error，不是对象 404（否则逐句清掉有效登记）', async () => {
    storageDownload.mockResolvedValue({ data: null, error: { message: 'Bucket not found' } });
    expect(await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav')).toEqual({ error: true });
  });

  it('SDK 报「bucket ... does not exist」→ error', async () => {
    storageDownload.mockResolvedValue({ data: null, error: { message: 'Bucket with name "tts-audio-cache" does not exist' } });
    expect(await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav')).toEqual({ error: true });
  });

  it('SDK 网络失败 → error（不得当作孤儿，否则会清掉有效元数据）', async () => {
    storageDownload.mockResolvedValue({ data: null, error: { message: 'Failed to fetch' } });
    expect(await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav')).toEqual({ error: true });
  });

  it('SDK 抛异常 → error', async () => {
    storageDownload.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav')).toEqual({ error: true });
  });

  it('下载到 0 字节 → notFound', async () => {
    storageDownload.mockResolvedValue({ data: new Blob([]), error: null });
    expect(await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav')).toEqual({ notFound: true });
  });

  it('下载成功 → blob；传入的 signal 原样交给 SDK', async () => {
    const blob = new Blob(['abc']);
    storageDownload.mockResolvedValue({ data: blob, error: null });
    const controller = new AbortController();
    const result = await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav', controller.signal);
    expect(result).toEqual({ blob });
    expect(storageDownload.mock.calls[0][2]).toEqual({ signal: controller.signal });
  });

  it('不传 signal 时与旧行为一致（不传选项对象）', async () => {
    storageDownload.mockResolvedValue({ data: new Blob(['abc']), error: null });
    await ttsCloudCacheService.downloadByPathDetailed('elevenlabs/v2/a.wav');
    expect(storageDownload.mock.calls[0][2]).toBeUndefined();
  });
});

describe('ttsCloudCacheService › 弱网：get() 的中止信号 + 存在性探测的预算', () => {
  const TEXT = 'Hello world';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    supabaseState.isReady = true;
    supabaseState.userName = 'tester';
    supabaseState.client = makeSupabaseClient();
    getPublicUrl.mockReturnValue({ data: { publicUrl: PUBLIC_URL } });
    localFindByEnglish.mockResolvedValue(null);
  });

  it('get() 传 signal：桩客户端的 download 收到 { signal }', async () => {
    storageDownload.mockResolvedValue({ data: new Blob(['abc']), error: null });
    const controller = new AbortController();
    const blob = await ttsCloudCacheService.get(TEXT, 'voice-el', 'elevenlabs', 'eleven_multilingual_v2', controller.signal);
    expect(blob).toBeInstanceOf(Blob);
    expect(storageDownload.mock.calls[0][2]).toEqual({ signal: controller.signal });
  });

  it('get() 不传 signal：第三个参数为空，行为不变', async () => {
    storageDownload.mockResolvedValue({ data: new Blob(['abc']), error: null });
    const blob = await ttsCloudCacheService.get(TEXT, 'voice-el', 'elevenlabs', 'eleven_multilingual_v2');
    expect(blob).toBeInstanceOf(Blob);
    expect(storageDownload.mock.calls[0][2]).toBeUndefined();
  });

  it('downloadByPath 传 signal：原样交给 SDK，返回 blob（失败结果不会被当成成功）', async () => {
    const controller = new AbortController();
    const blob = new Blob(['abc']);
    storageDownload.mockResolvedValueOnce({ data: blob, error: null });
    expect(await ttsCloudCacheService.downloadByPath('elevenlabs/v2/a.wav', controller.signal)).toEqual(blob);
    expect(storageDownload.mock.calls[0][2]).toEqual({ signal: controller.signal });

    storageDownload.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    expect(await ttsCloudCacheService.downloadByPath('elevenlabs/v2/a.wav', controller.signal)).toBeNull();
  });

  it('存在性探测卡住：6 秒后被切断，归「无法确认」（error:true），不是永久等待', async () => {
    vi.useFakeTimers();
    try {
      localFindByEnglish.mockResolvedValue({ ttsAudioPathEl: 'elevenlabs/v2/a.wav', ttsAudioPathMm: null });
      // 探测内的 HEAD 响应头一直不到；请求被中止时以 AbortError 结束（与真实 fetch 一致）
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })));

      const pending = ttsCloudCacheService.checkCloudAudioExists(TEXT);
      await vi.advanceTimersByTimeAsync(5999);
      expect(await Promise.race([pending, Promise.resolve('still-pending')])).toBe('still-pending');

      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ exists: false, error: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

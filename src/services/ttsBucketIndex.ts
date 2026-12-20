/**
 * 桶清单快照（叶子模块）
 *
 * 文件名是「文本|引擎|音色|模型」的哈希，不可逆：光有文件名认不出它属于哪句话。
 * 但反过来，「这句话在各音色下的可能路径」可以在本地算出来，再去桶里的真实文件清单里查。
 * 本模块负责把桶里的文件清单拉下来缓存，供检查链做本地比对。
 *
 * 约束：
 * - 拉取失败 = 「清单不可用」（{ ok: false }），不等于「桶里没有」；调用方必须回退到原有的逐条探测；
 * - 只依赖 supabaseService，不引用 ttsCloudCacheService（后者依赖本模块）。
 */
import { supabaseService } from './supabaseService';

const BUCKET_NAME = 'tts-audio-cache';
/** 清单缓存有效期：上传 / 删除成功后由调用方主动失效，这里只是兜底 */
const SNAPSHOT_TTL_MS = 60000;
/** 整轮拉取的时间上限 */
const SNAPSHOT_TIMEOUT_MS = 8000;
/** 单页条数（与 Storage list 接口上限一致） */
const PAGE_LIMIT = 1000;

/**
 * 三个前缀覆盖桶内全部文件：
 * - elevenlabs/        旧版格式（mp3）直接放在这一层；
 * - elevenlabs/v2/      现行格式（wav）；
 * - minimax/            MiniMax（mp3）。
 * 文件夹占位条目（id 为 null）不算文件。
 */
const PREFIXES = ['elevenlabs/', 'elevenlabs/v2/', 'minimax/'] as const;

export type BucketSnapshot = { ok: true; paths: Set<string> } | { ok: false };

let snapshot: { paths: Set<string>; fetchedAt: number } | null = null;
let inflight: Promise<BucketSnapshot> | null = null;

type ListOptions = { limit?: number; offset?: number; sortBy?: { column: string; order: string } };
type ListItem = { name?: string; id?: string | null };

const listPage = async (prefix: string, offset: number): Promise<{ items: ListItem[] | null; error: { message?: string } | null }> => {
  const client = supabaseService.client;
  if (!client) return { items: null, error: { message: 'Supabase 未配置' } };
  const bucket = client.storage.from(BUCKET_NAME);
  const result = await bucket.list(prefix, {
    limit: PAGE_LIMIT,
    offset,
    sortBy: { column: 'name', order: 'asc' },
  } as ListOptions);
  return { items: (result.data ?? null) as ListItem[] | null, error: (result.error ?? null) as { message?: string } | null };
};

/** 把 Storage 报错归一成 Error（SDK 的错误形态在不同版本间不一致） */
const asError = (error: { message?: string } | null): Error =>
  new Error(`Storage list 失败: ${error?.message || '未知错误'}`);

const listAll = async (prefix: string): Promise<string[]> => {
  const out: string[] = [];
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const page = await listPage(prefix, offset);
    if (page.error) throw asError(page.error);
    const items = page.items || [];
    for (const item of items) {
      // 文件夹占位（id 为 null）没有文件，跳过
      if (!item.name || item.id === null || item.id === undefined) continue;
      out.push(`${prefix}${item.name}`);
    }
    if (items.length < PAGE_LIMIT) break;
  }
  return out;
};

const withTimeout = <T>(ms: number, task: () => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Storage list 超时')), ms);
    task().then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); }
    );
  });

const fetchSnapshot = async (): Promise<BucketSnapshot> => {
  if (!supabaseService.isReady || !supabaseService.client) return { ok: false };
  try {
    const lists = await withTimeout(SNAPSHOT_TIMEOUT_MS, () => Promise.all(PREFIXES.map(listAll)));
    const paths = new Set<string>();
    for (const list of lists) for (const path of list) paths.add(path);
    snapshot = { paths, fetchedAt: Date.now() };
    return { ok: true, paths };
  } catch (err) {
    console.warn('🔊 [BucketIndex] 桶清单拉取失败（不可用，回退到逐条探测）:', err instanceof Error ? err.message : String(err));
    return { ok: false };
  }
};

/**
 * 取桶清单快照。命中缓存直接返回；并发调用共享同一次拉取。
 * 返回 { ok: false } 表示清单不可用——调用方不得把它当作「桶里没有」。
 */
export const getBucketSnapshot = (): Promise<BucketSnapshot> => {
  if (snapshot && Date.now() - snapshot.fetchedAt < SNAPSHOT_TTL_MS) {
    return Promise.resolve({ ok: true, paths: snapshot.paths });
  }
  if (!inflight) {
    inflight = fetchSnapshot().finally(() => { inflight = null; });
  }
  return inflight;
};

/** 上传 / 删除成功后调用：下一次取快照时重新拉取 */
export const invalidateBucketSnapshot = (): void => {
  snapshot = null;
};

/** 仅测试使用：清空缓存与在途请求 */
export const resetBucketSnapshotForTests = (): void => {
  snapshot = null;
  inflight = null;
};

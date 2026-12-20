import { supabaseService } from './supabaseService';
import { dbService } from './dbService';
import {
  escapeLikePattern,
  generateStoragePath,
  generateCloudCacheKey,
  lookupCloudAudioPaths,
  isRealAudioPath,
} from './cloudAudioPaths';
import { CLOUD_DOWNLOAD_TIMEOUT_MS, CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, runWithTimeoutSignal } from './ttsTimeout';
import {
  buildHashCandidates,
  hashCandidateKey,
  isHashNotFoundRemembered,
  rememberHashNotFound,
  forgetHashNotFound,
  type HashCandidateOpts,
} from './ttsHashCandidates';
import { getBucketSnapshot, invalidateBucketSnapshot } from './ttsBucketIndex';
import { rememberUsedElevenLabsVoice } from './ttsVoiceHistory';

export type TTSEngineType = 'elevenlabs' | 'minimax';

const BUCKET_NAME = 'tts-audio-cache';
const MAX_UPLOAD_CONCURRENCY = 2;
const MAX_UPLOAD_RETRIES = 2;
const UPLOAD_RETRY_DELAY = 2000;
/** 清除语音时逐条探测候选文件的总预算（仅在桶清单不可用时才会用到） */
const DELETE_PROBE_TOTAL_MS = 20000;

interface UploadTask {
  text: string;
  voice: string;
  engine: TTSEngineType;
  modelId: string;
  audioBlob: Blob;
  rate: number;
  retryCount: number;
  resolve: (success: boolean) => void;
  /** 修复 1：元数据补写阶段标记——上传已成功，仅补写 sentences 表元数据 */
  metadataOnly?: boolean;
  /** 修复 1：metadataOnly 阶段携带的 Storage 路径（上传成功时计算得出） */
  storagePath?: string;
}

/** 修复 3：带错误类型的路径下载结果 */
export type CloudDownloadResult =
  | { blob: Blob }
  | { notFound: true }
  | { error: true };

/** v3.1 第 2 项：文件存在性三态（见 verifyFileExistsDetailed） */
export type FileExistence = 'exists' | 'notFound' | 'unknown';

/** Storage 报错信息是否表示「对象不存在」（与 downloadByPathDetailed 的判定保持同一组关键字） */
/**
 * Storage 报错信息是否表示「对象不存在」。
 * 存储桶级错误（Bucket not found，状态码同样是 404）不算：它表示桶被删或改名，
 * 误判为对象 404 会让调用方逐句清掉仍然有效的登记路径。
 */
const isBucketLevelMessage = (message: string): boolean => {
  return /bucket/i.test(message || '');
};

const isNotFoundMessage = (message: string): boolean => {
  const msg = message || '';
  if (isBucketLevelMessage(msg)) return false;
  return msg.includes('not found') || msg.includes('404') || msg.includes('does not exist');
};

/**
 * 非 2xx 响应的「对象不存在」取证：只有错误体给出明确证据才判 notFound，否则 unknown。
 * 判定从严——误判 notFound 会让调用方清掉仍然有效的元数据，宁可归为「无法确认」。
 * 存储桶级错误体的状态码同样是 404，所以桶的判断先于状态码判断。
 */
const classifyMissingObjectResponse = async (response: Response): Promise<FileExistence> => {
  try {
    const declaredLength = Number(response.headers.get('content-length') || '0');
    if (Number.isFinite(declaredLength) && declaredLength > 4096) return 'unknown';
    const body = await response.text();
    if (!body) return 'unknown';
    if (isBucketLevelMessage(body)) return 'unknown';
    if (/"statusCode"\s*:\s*"404"/i.test(body)) return 'notFound';
    if (/object not found/i.test(body)) return 'notFound';
    return 'unknown';
  } catch {
    return 'unknown';
  }
};

/** 404 响应的错误体是否属于存储桶级（读不到正文或为空一律按对象级处理，维持旧行为） */
const isBucketLevelErrorResponse = async (response: Response): Promise<boolean> => {
  try {
    const body = await response.text();
    return !!body && isBucketLevelMessage(body);
  } catch {
    return false;
  }
};

let uploadQueue: UploadTask[] = [];
let activeUploads = 0;
let bucketEnsured: boolean | null = null;

const isSupabaseReady = (): boolean => {
  return supabaseService.isReady && !!supabaseService.client;
};

/**
 * 回退探测用的候选：只保留当前音色（与改动前逐条相同）。
 * 历史音色与旧版格式的候选数量多，只交给桶清单做本地比对，不逐条发探测请求。
 */
const toCurrentVoiceOpts = (opts: HashCandidateOpts): HashCandidateOpts => ({
  engine: opts.engine,
  modelId: opts.modelId,
  modelIds: opts.modelIds,
  elevenLabsVoiceId: opts.elevenLabsVoiceId,
  minimaxVoiceId: opts.minimaxVoiceId,
});

const isBucketNotFoundError = (errorMessage: string): boolean => {
  const lower = errorMessage.toLowerCase();
  return (
    lower.includes('bucket not found') ||
    lower.includes('does not exist') ||
    lower.includes('not found') ||
    lower.includes('404') ||
    lower.includes('no such bucket')
  );
};

const processUploadQueue = (): void => {
  while (activeUploads < MAX_UPLOAD_CONCURRENCY && uploadQueue.length > 0) {
    const task = uploadQueue.shift()!;
    activeUploads++;
    executeUpload(task).finally(() => {
      activeUploads--;
      processUploadQueue();
    });
  }
};

const executeUpload = async (task: UploadTask): Promise<void> => {
  const { text, voice, engine, modelId, audioBlob, retryCount, resolve, metadataOnly } = task;

  if (!isSupabaseReady()) {
    resolve(false);
    return;
  }

  // 修复 1：元数据补写阶段——上传已成功，仅重试云端 sentences 表写入（本地 put 幂等，重做无害）
  if (metadataOnly) {
    const path = task.storagePath!;
    try {
      const { cloudOk } = await updateSentenceAudioPath(text, voice, engine, modelId, path);
      if (cloudOk) {
        console.log(`🔊 [CloudCache] 元数据补写成功（重试） | [${engine}] | [路径] ${path}`);
        resolve(true);
      } else if (retryCount < MAX_UPLOAD_RETRIES) {
        console.warn(`🔊 [CloudCache] 元数据补写失败 [${engine}]，第 ${retryCount + 1}/${MAX_UPLOAD_RETRIES} 次重试`);
        setTimeout(() => {
          uploadQueue.push({ ...task, retryCount: retryCount + 1 });
          processUploadQueue();
        }, UPLOAD_RETRY_DELAY * (retryCount + 1));
      } else {
        console.warn(`🔊 [CloudCache] 元数据补写失败 [${engine}]，已耗尽重试（同设备本地路径不受影响，跨设备将由守卫自愈）`);
        resolve(false);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (retryCount < MAX_UPLOAD_RETRIES) {
        console.warn(`🔊 [CloudCache] 元数据补写异常 [${engine}]，第 ${retryCount + 1}/${MAX_UPLOAD_RETRIES} 次重试: ${msg}`);
        setTimeout(() => {
          uploadQueue.push({ ...task, retryCount: retryCount + 1 });
          processUploadQueue();
        }, UPLOAD_RETRY_DELAY * (retryCount + 1));
      } else {
        console.warn(`🔊 [CloudCache] 元数据补写异常 [${engine}]，已耗尽重试: ${msg}`);
        resolve(false);
      }
    }
    return;
  }

  if (bucketEnsured === null) {
    console.log(`🔊 [CloudCache] 首次上传，主动检查存储桶 "${BUCKET_NAME}"...`);
    const ensureResult = await ensureBucket();
    bucketEnsured = ensureResult.success;
    if (!ensureResult.success) {
      console.warn(`🔊 [CloudCache] 存储桶检查失败: ${ensureResult.message}`);
    }
  }

  const client = supabaseService.client!;
  const cacheKey = generateCloudCacheKey(text, voice, engine, engine === 'elevenlabs' ? modelId : undefined);
  const path = generateStoragePath(engine, cacheKey);

  try {
    const { error } = await client.storage
      .from(BUCKET_NAME)
      .upload(path, audioBlob, {
        contentType: audioBlob.type || 'audio/mpeg',
        upsert: true,
      });

    if (error) {
      if (isBucketNotFoundError(error.message)) {
        console.warn(`🔊 [CloudCache] 存储桶 "${BUCKET_NAME}" 不可用，尝试重新创建...`);
        bucketEnsured = null;
        const createResult = await ensureBucket();
        if (createResult.success) {
          bucketEnsured = true;
          const { error: retryError } = await client.storage
            .from(BUCKET_NAME)
            .upload(path, audioBlob, {
              contentType: audioBlob.type || 'audio/mpeg',
              upsert: true,
            });
          if (!retryError) {
            await handleMetadataWrite(task, path);
            return;
          }
        }
      }

      if (retryCount < MAX_UPLOAD_RETRIES) {
        console.warn(`🔊 [CloudCache] 上传失败 [${engine}]，第 ${retryCount + 1}/${MAX_UPLOAD_RETRIES} 次重试: ${error.message}`);
        setTimeout(() => {
          uploadQueue.push({
            ...task,
            retryCount: retryCount + 1,
          });
          processUploadQueue();
        }, UPLOAD_RETRY_DELAY * (retryCount + 1));
        return;
      }

      console.warn(`🔊 [CloudCache] 上传失败 [${engine}]，已耗尽重试: ${error.message}`);
      resolve(false);
      return;
    }

    await handleMetadataWrite(task, path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    if (retryCount < MAX_UPLOAD_RETRIES) {
      console.warn(`🔊 [CloudCache] 上传异常 [${engine}]，第 ${retryCount + 1}/${MAX_UPLOAD_RETRIES} 次重试: ${msg}`);
      setTimeout(() => {
        uploadQueue.push({
          ...task,
          retryCount: retryCount + 1,
        });
        processUploadQueue();
      }, UPLOAD_RETRY_DELAY * (retryCount + 1));
      return;
    }

    console.warn(`🔊 [CloudCache] 上传异常 [${engine}]，已耗尽重试: ${msg}`);
    resolve(false);
  }
};

/**
 * 修复 1：上传成功后的元数据写入收口。
 * 云端 sentences 表写入失败（error / 匹配 0 行 / 未就绪）时，任务以 metadataOnly
 * 重新入队，走既有 MAX_UPLOAD_RETRIES + 退避逻辑，堵「跨设备孤儿文件」事故源。
 */
const handleMetadataWrite = async (task: UploadTask, storagePath: string): Promise<void> => {
  const { text, voice, engine, modelId, resolve, audioBlob } = task;
  // 走到这里文件已成功上传：清掉这句话的「已确认不存在」记忆，
  // 否则刚生成完的句子会被自己 30 秒前的记忆挡住（记忆只表示「探测时不存在」）
  forgetHashNotFound(text.trim());
  // 新文件已进桶：清单快照与「用过的音色」记录同步更新
  invalidateBucketSnapshot();
  if (engine === 'elevenlabs') rememberUsedElevenLabsVoice(voice);
  const { cloudOk } = await updateSentenceAudioPath(text, voice, engine, modelId, storagePath);

  if (cloudOk) {
    console.log(`🔊 [CloudCache] 已上传 | [${engine}] [语音] ${voice} | [大小] ${formatSize(audioBlob.size)} | [路径] ${storagePath}`);
    resolve(true);
    return;
  }

  console.warn(`🔊 [CloudCache] 上传成功但元数据写入失败，转入 metadataOnly 重试 | [${engine}] | [路径] ${storagePath}`);
  setTimeout(() => {
    uploadQueue.push({
      ...task,
      metadataOnly: true,
      storagePath,
      retryCount: 0,
      audioBlob: new Blob(), // metadataOnly 阶段不再需要音频内容，释放大对象引用
    });
    processUploadQueue();
  }, UPLOAD_RETRY_DELAY);
};

const updateSentenceAudioPath = async (
  text: string,
  voice: string,
  engine: TTSEngineType,
  modelId: string,
  storagePath: string
): Promise<{ localOk: boolean; cloudOk: boolean }> => {
  const trimmedText = text.trim();
  const column = engine === 'elevenlabs' ? 'tts_audio_path_el' : 'tts_audio_path_mm';
  const localField = engine === 'elevenlabs' ? 'ttsAudioPathEl' : 'ttsAudioPathMm';

  let localOk = false;

  try {
    const localSentence = await dbService.findByEnglish(trimmedText);
    if (localSentence) {
      const updatedSentence = {
        ...localSentence,
        [localField]: storagePath,
        updatedAt: Date.now(),
      };
      await dbService.put(updatedSentence);
      localOk = true;
      console.log(`🔊 [CloudCache] 本地句子音频路径已更新 | [${engine}] | [字段] ${localField}`);
    } else {
      // 本地写失败分类①：本地句子不存在——会话内重试本地写入无意义，
      // metadataOnly 重试实际服务的是云端写入（届时本地可能已同步到该句子）
      console.warn(`🔊 [CloudCache] 本地未找到对应句子，跳过本地更新 | [文本] ${trimmedText.slice(0, 30)}`);
    }
  } catch (err) {
    // 本地写失败分类②：IndexedDB put 异常
    console.warn(`🔊 [CloudCache] 更新本地句子音频路径异常:`, err instanceof Error ? err.message : String(err));
  }

  if (!isSupabaseReady()) return { localOk, cloudOk: false };

  const client = supabaseService.client!;
  const userName = supabaseService.userName;
  if (!userName) return { localOk, cloudOk: false };

  try {
    const now = Date.now();
    const escapedText = escapeLikePattern(trimmedText);

    const { error, count } = await client
      .from('sentences')
      .update({ [column]: storagePath, updatedat: now }, { count: 'exact' })
      .eq('username', userName)
      .ilike('english', escapedText);

    if (error) {
      console.warn(`🔊 [CloudCache] 更新云端音频路径失败 [${engine}]:`, error.message);
      return { localOk, cloudOk: false };
    }
    // 修复 1：count === 0 —— 句子行尚未被同步到云端表，update 未命中任何行。
    // 不报错但什么都没写，视为可重试失败（行稍后由 syncQueueService 同步，届时才能命中；
    // 否则 Storage 有文件、sentences 表无路径，形成跨设备孤儿）
    if (count === 0) {
      console.warn(`🔊 [CloudCache] 云端 update 匹配 0 行（句子行尚未同步），视为可重试 | [${engine}] | [文本] ${trimmedText.slice(0, 30)}`);
      return { localOk, cloudOk: false };
    }

    console.log(`🔊 [CloudCache] 云端音频路径已更新到 sentences 表 | [${engine}] | [列] ${column} | [匹配行数] ${count ?? 'unknown'}`);
    // 登记写回成功：清掉这句话的「已确认不存在」记忆——否则刚生成完的句子会被自己 30 秒前的记忆挡住
    forgetHashNotFound(trimmedText);
    return { localOk, cloudOk: true };
  } catch (err) {
    console.warn(`🔊 [CloudCache] 更新云端音频路径异常:`, err instanceof Error ? err.message : String(err));
    return { localOk, cloudOk: false };
  }
};

const ensureBucket = async (): Promise<{ success: boolean; message: string }> => {
  if (!isSupabaseReady()) {
    return { success: false, message: 'Supabase 未配置' };
  }

  const client = supabaseService.client!;

  try {
    // 策略：不依赖 listBuckets（会被 RLS 拦），直接尝试对目标 Bucket 做一个轻量操作（list）
    const { error: listError } = await client.storage.from(BUCKET_NAME).list('', { limit: 1 });

    if (!listError) {
      // list 成功 → Bucket 存在且可读
      return { success: true, message: `存储桶 "${BUCKET_NAME}" 可访问` };
    }

    // 检查是否是 "bucket not found" 错误
    if (isBucketNotFoundError(listError.message)) {
      console.log(`🔊 [CloudCache] 存储桶 "${BUCKET_NAME}" 未找到，尝试创建...`);
      const { error: createError } = await client.storage.createBucket(BUCKET_NAME, {
        public: true,
        fileSizeLimit: 5242880,
      });

      if (createError) {
        console.error(`🔊 [CloudCache] 创建存储桶失败: ${createError.message}`);
        return {
          success: false,
          message: `存储桶不存在且无法自动创建: ${createError.message}`,
        };
      }

      console.log(`🔊 [CloudCache] 存储桶 "${BUCKET_NAME}" 创建成功（公开读取）`);
      console.log(`🔊 [CloudCache] ⚠️  请在 Supabase Dashboard → Storage → Policies 中添加以下策略：`);
      console.log(`   1. 允许上传: INSERT, target: storage.objects, USING (bucket_id = '${BUCKET_NAME}')`);
      console.log(`   2. 允许下载: SELECT, target: storage.objects, USING (bucket_id = '${BUCKET_NAME}')`);
      console.log(`   或在 SQL Editor 中执行：`);
      console.log(`   CREATE POLICY "Allow public read" ON storage.objects FOR SELECT USING (bucket_id = '${BUCKET_NAME}');`);
      console.log(`   CREATE POLICY "Allow anon upload" ON storage.objects FOR INSERT WITH CHECK (bucket_id = '${BUCKET_NAME}');`);
      console.log(`   CREATE POLICY "Allow anon update" ON storage.objects FOR UPDATE USING (bucket_id = '${BUCKET_NAME}');`);

      return { success: true, message: `存储桶 "${BUCKET_NAME}" 创建成功` };
    }

    // 既不是 bucket not found，也不是成功 → 是其他错误（RLS、权限、网络等）
    return { success: false, message: `存储桶访问被拒绝: ${listError.message}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, message: `检查存储桶异常: ${msg}` };
  }
};

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
};

export const ttsCloudCacheService = {
  /**
   * 按哈希路径下载。signal 可选：调用方的超时预算经它传到底层 fetch，不传时行为与之前完全一致。
   */
  async get(
    text: string,
    voice: string,
    engine: TTSEngineType,
    modelId?: string,
    signal?: AbortSignal
  ): Promise<Blob | null> {
    if (!isSupabaseReady()) {
      return null;
    }

    const client = supabaseService.client!;
    const cacheKey = generateCloudCacheKey(text, voice, engine, engine === 'elevenlabs' ? modelId : undefined);
    const path = generateStoragePath(engine, cacheKey);

    try {
      const { data, error } = await client.storage
        .from(BUCKET_NAME)
        .download(path, {}, signal ? { signal } : undefined);

      if (error) {
        if (isNotFoundMessage(error.message || '')) {
          return null;
        }
        console.warn(`🔊 [CloudCache] 下载失败 [${engine}]:`, error.message);
        return null;
      }

      if (!data || data.size === 0) {
        return null;
      }

      console.log(`🔊 [CloudCache] 云端命中 | [${engine}] [语音] ${voice} | [大小] ${formatSize(data.size)}`);
      return data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 下载异常 [${engine}]:`, msg);
      return null;
    }
  },

  async put(
    text: string,
    voice: string,
    engine: TTSEngineType,
    audioBlob: Blob,
    modelId?: string,
    rate: number = 1
  ): Promise<boolean> {
    if (!isSupabaseReady()) {
      return false;
    }

    // 修复 6（八轮对证终局）：删除 rate !== 1 跳过上传。经核实传入的 blob 恒为原速音频——
    // MiniMax 三处合成的 voice_setting.speed 硬编码为 1；ElevenLabs 请求体仅 text/model_id（output_format 按官方规范走查询参数），
    // 变速仅在播放时经 playbackRate 生效。原判断为过度保守的遗留逻辑，副作用是焊死孤儿句子的
    // 云端自愈通道（跳过上传 → 不写元数据 → 非 1x 播放反复合成，跨设备/跨缓存清空循环）。
    // 现任意语速播放均可上传 + 写元数据，孤儿句在任意语速下播放一次即自愈。
    return new Promise((resolve) => {
      uploadQueue.push({
        text,
        voice,
        engine,
        modelId: modelId || '',
        audioBlob,
        rate,
        retryCount: 0,
        resolve,
      });
      processUploadQueue();
    });
  },

  /**
   * 按路径下载，返回 Blob | null（不存在、网络失败都归 null，不存在「失败结果被当真值」的问题）。
   * signal 可选：调用方的超时预算经它传到底层 fetch，不传时行为与之前完全一致。
   */
  async downloadByPath(storagePath: string, signal?: AbortSignal): Promise<Blob | null> {
    const result = await this.downloadByPathDetailed(storagePath, signal);
    return 'blob' in result ? result.blob : null;
  },

  /**
   * 修复 3：带错误类型的路径下载。
   * - { blob }        下载成功
   * - { notFound: true } 确定不存在（404 / 0 字节）——孤儿元数据，调用方清理后放行
   * - { error: true } 网络等其他失败——fail-open 语义，调用方放行
   *
   * v3.1 第 3 项：可选 signal——本方法自身不重试、不限时，超时与重试统一由调用方
   * （播放守卫的 deadline 循环）控制；不传 signal 时行为与之前完全一致。
   */
  async downloadByPathDetailed(storagePath: string, signal?: AbortSignal): Promise<CloudDownloadResult> {
    if (!isSupabaseReady()) {
      return { error: true };
    }

    if (!storagePath || !storagePath.trim()) {
      return { notFound: true };
    }

    const client = supabaseService.client!;

    try {
      const { data, error } = await client.storage
        .from(BUCKET_NAME)
        .download(storagePath, {}, signal ? { signal } : undefined);

      if (error) {
        const msg = error.message || '';
        if (isNotFoundMessage(msg)) {
          return { notFound: true };
        }
        console.warn(`🔊 [CloudCache] 路径下载失败: ${storagePath}`, msg);
        return { error: true };
      }

      if (!data || data.size === 0) {
        return { notFound: true };
      }

      console.log(`🔊 [CloudCache] 路径下载成功 | [路径] ${storagePath} | [大小] ${formatSize(data.size)}`);
      return { blob: data };
    } catch (err) {
      if (signal?.aborted) return { error: true };
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 路径下载异常: ${storagePath}`, msg);
      return { error: true };
    }
  },

  /**
   * 修复 3：public URL 直链下载兜底。SDK 下载失败但网络仍在时，
   * 用 getPublicUrl + fetch 走另一条传输路径再试一次（桶 public:true，无需鉴权）。
   * 不手工拼 URL 字符串——自定义域名/存储端点偏移时手拼会静默 404。
   * v3.1 第 3 项：可选 signal，语义同 downloadByPathDetailed（本方法不重试、不限时）。
   */
  async downloadViaPublicUrl(storagePath: string, signal?: AbortSignal): Promise<Blob | null> {
    if (!isSupabaseReady()) return null;
    if (!storagePath || !storagePath.trim()) return null;

    try {
      const client = supabaseService.client!;
      const { data } = client.storage.from(BUCKET_NAME).getPublicUrl(storagePath.trim());
      const response = await fetch(data.publicUrl, signal ? { signal } : undefined);
      if (!response.ok) return null;
      const blob = await response.blob();
      if (!blob || blob.size === 0) return null;
      console.log(`🔊 [CloudCache] 直链下载成功 | [路径] ${storagePath} | [大小] ${formatSize(blob.size)}`);
      return blob;
    } catch {
      return null;
    }
  },

  /**
   * 修复 3：清除句子的陈旧音频元数据（文件已确认不存在的 404 孤儿场景）。
   * 清空本地与云端两列路径，使守卫不再误判、后续可正常重新生成。
   * 不删 Storage 文件——调用场景即文件已不存在。
   */
  async clearSentenceAudioMetadata(text: string, engine: TTSEngineType): Promise<void> {
    const trimmedText = text?.trim();
    if (!trimmedText) return;
    const column = engine === 'elevenlabs' ? 'tts_audio_path_el' : 'tts_audio_path_mm';
    const localField = engine === 'elevenlabs' ? 'ttsAudioPathEl' : 'ttsAudioPathMm';

    try {
      const localSentence = await dbService.findByEnglish(trimmedText);
      if (localSentence && localSentence[localField]) {
        const updatedSentence = { ...localSentence, [localField]: undefined, updatedAt: Date.now() };
        await dbService.put(updatedSentence);
        console.log(`🔊 [CloudCache] 已清除本地陈旧音频元数据 | [${engine}] | [文本] ${trimmedText.slice(0, 30)}`);
      }
    } catch (err) {
      console.warn(`🔊 [CloudCache] 清除本地音频元数据异常:`, err instanceof Error ? err.message : String(err));
    }

    if (!isSupabaseReady()) return;
    const client = supabaseService.client!;
    const userName = supabaseService.userName;
    if (!userName) return;

    try {
      const { error } = await client
        .from('sentences')
        .update({ [column]: null, updatedat: Date.now() })
        .eq('username', userName)
        .ilike('english', escapeLikePattern(trimmedText));
      if (error) {
        console.warn(`🔊 [CloudCache] 清除云端音频元数据失败 [${engine}]:`, error.message);
      } else {
        console.log(`🔊 [CloudCache] 已清除云端陈旧音频元数据 | [${engine}] | [文本] ${trimmedText.slice(0, 30)}`);
      }
    } catch (err) {
      console.warn(`🔊 [CloudCache] 清除云端音频元数据异常:`, err instanceof Error ? err.message : String(err));
    }
  },

  async delete(
    text: string,
    voice: string,
    engine: TTSEngineType,
    modelId?: string
  ): Promise<boolean> {
    if (!isSupabaseReady()) {
      return false;
    }

    const client = supabaseService.client!;
    const cacheKey = generateCloudCacheKey(text, voice, engine, engine === 'elevenlabs' ? modelId : undefined);
    const path = generateStoragePath(engine, cacheKey);

    try {
      const { error } = await client.storage
        .from(BUCKET_NAME)
        .remove([path]);

      if (error) {
        console.warn(`🔊 [CloudCache] 删除失败 [${engine}]:`, error.message);
        return false;
      }

      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 删除异常 [${engine}]:`, msg);
      return false;
    }
  },

  async deleteByPath(storagePath: string): Promise<boolean> {
    if (!isSupabaseReady()) {
      return false;
    }

    const client = supabaseService.client!;

    try {
      const { error } = await client.storage
        .from(BUCKET_NAME)
        .remove([storagePath]);

      if (error) {
        console.warn(`🔊 [CloudCache] 路径删除失败:`, error.message);
        return false;
      }

      console.log(`🔊 [CloudCache] 路径删除成功 | [path] ${storagePath}`);
      invalidateBucketSnapshot();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 路径删除异常:`, msg);
      return false;
    }
  },

  /**
   * A4 孤儿自愈：哈希命中文件后补写 sentences 表登记。
   * 补写失败只记日志，不阻断播放。
   */
  async updateSentenceAudioPath(
    text: string,
    voice: string,
    engine: TTSEngineType,
    modelId: string,
    storagePath: string
  ): Promise<{ localOk: boolean; cloudOk: boolean }> {
    return updateSentenceAudioPath(text, voice, engine, modelId, storagePath);
  },

  /**
   * 清除句子的云端音频：登记路径 + 按哈希推算的全部候选路径。
   * 对称删除的理由：登记丢失 / 回写失败时文件仍留在桶里，检查链会命中它，
   * 用户「清除语音缓存」后将被永久拦住无法重新生成。删除范围必须与检查范围同宽。
   *
   * 候选文件的删除规则（宁可不删，不可误删）：
   * - 桶清单可用：只删清单里确认存在的候选；
   * - 桶清单不可用：逐条探测，确认存在才删；探测不出结果的一律不删。
   * hashOpts 缺省时行为与改动前完全一致（只删登记路径）。
   */
  async deleteBySentence(
    sentence: { english?: string; ttsAudioPathEl?: string; ttsAudioPathMm?: string },
    hashOpts?: HashCandidateOpts
  ): Promise<{ el: boolean; mm: boolean }> {
    const result = { el: false, mm: false };

    if (sentence.ttsAudioPathEl) {
      result.el = await this.deleteByPath(sentence.ttsAudioPathEl);
    }
    if (sentence.ttsAudioPathMm) {
      result.mm = await this.deleteByPath(sentence.ttsAudioPathMm);
    }

    const text = sentence.english?.trim();
    if (text && hashOpts) {
      const candidates = buildHashCandidates(text, hashOpts).filter(
        c => c.path !== sentence.ttsAudioPathEl && c.path !== sentence.ttsAudioPathMm
      );
      const snapshot = await getBucketSnapshot();
      const deadline = Date.now() + DELETE_PROBE_TOTAL_MS;
      for (const candidate of candidates) {
        if (snapshot.ok) {
          if (!snapshot.paths.has(candidate.path)) continue;
        } else {
          // 清单不可用：逐条探测，超预算后停止（剩余文件留待下次清除，不影响已删部分）
          if (Date.now() >= deadline) break;
          const existence = await runWithTimeoutSignal(CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, s =>
            this.verifyFileExistsDetailed(candidate.path, s)
          ).catch(() => 'unknown' as const);
          if (existence !== 'exists') continue;
        }
        await this.deleteByPath(candidate.path).catch(() => false);
      }
    }

    return result;
  },

  async listFiles(engine?: TTSEngineType): Promise<Array<{ name: string; size: number; createdAt: string }>> {
    if (!isSupabaseReady()) {
      return [];
    }

    const client = supabaseService.client!;
    const prefix = engine ? `${engine}/` : '';

    try {
      const { data, error } = await client.storage
        .from(BUCKET_NAME)
        .list(prefix, {
          limit: 1000,
          sortBy: { column: 'created_at', order: 'desc' },
        });

      if (error) {
        console.warn(`🔊 [CloudCache] 列表失败:`, error.message);
        return [];
      }

      return (data || [])
        .filter(item => item.id && !item.id.endsWith('/'))
        .map(item => ({
          name: item.name,
          size: item.metadata?.size || 0,
          createdAt: item.created_at || '',
        }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 列表异常:`, msg);
      return [];
    }
  },

  async clearEngine(engine: TTSEngineType): Promise<number> {
    if (!isSupabaseReady()) {
      return 0;
    }

    const client = supabaseService.client!;

    try {
      const { data, error } = await client.storage
        .from(BUCKET_NAME)
        .list(`${engine}/`, { limit: 1000 });

      if (error || !data || data.length === 0) {
        return 0;
      }

      const filesToRemove = data
        .filter(item => item.id && !item.id.endsWith('/'))
        .map(item => `${engine}/${item.name}`);

      if (filesToRemove.length === 0) {
        return 0;
      }

      const { error: removeError } = await client.storage
        .from(BUCKET_NAME)
        .remove(filesToRemove);

      if (removeError) {
        console.warn(`🔊 [CloudCache] 清理失败 [${engine}]:`, removeError.message);
        return 0;
      }

      console.log(`🔊 [CloudCache] 已清理 [${engine}] ${filesToRemove.length} 个文件`);
      return filesToRemove.length;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 清理异常 [${engine}]:`, msg);
      return 0;
    }
  },

  async clearAll(): Promise<{ elevenlabs: number; minimax: number }> {
    const [el, mm] = await Promise.all([
      this.clearEngine('elevenlabs'),
      this.clearEngine('minimax'),
    ]);
    return { elevenlabs: el, minimax: mm };
  },

  async getStats(): Promise<{
    elevenlabs: { count: number; totalSize: number };
    minimax: { count: number; totalSize: number };
    total: { count: number; totalSize: number };
  }> {
    if (!isSupabaseReady()) {
      return {
        elevenlabs: { count: 0, totalSize: 0 },
        minimax: { count: 0, totalSize: 0 },
        total: { count: 0, totalSize: 0 },
      };
    }

    const engines: TTSEngineType[] = ['elevenlabs', 'minimax'];
    const stats: Record<string, { count: number; totalSize: number }> = {};

    for (const engine of engines) {
      const files = await this.listFiles(engine);
      let totalSize = 0;
      for (const f of files) {
        totalSize += f.size;
      }
      stats[engine] = { count: files.length, totalSize };
    }

    const totalCount = stats.elevenlabs.count + stats.minimax.count;
    const totalSize = stats.elevenlabs.totalSize + stats.minimax.totalSize;

    return {
      elevenlabs: stats.elevenlabs,
      minimax: stats.minimax,
      total: { count: totalCount, totalSize },
    };
  },

  async ensureBucket(): Promise<{ success: boolean; message: string }> {
    const result = await ensureBucket();
    if (result.success) {
      bucketEnsured = true;
    }
    return result;
  },

  resetBucketState(): void {
    bucketEnsured = null;
  },

  isAvailable(): boolean {
    return isSupabaseReady();
  },

  getBucketName(): string {
    return BUCKET_NAME;
  },

  getQueueLength(): number {
    return uploadQueue.length;
  },

  getActiveUploads(): number {
    return activeUploads;
  },

  /**
   * 文件存在性三态（v3.1 第 2 项，修复 4 的三态化）:
   * - 'exists'    : 确认存在
   * - 'notFound'  : 确认不存在（孤儿元数据）
   * - 'unknown'   : 无法确认（网络异常 / 探测超时 / 非预期状态码且无「不存在」证据）
   * 旧版 verifyFileExists 把 notFound 与 unknown 都折叠成 false，调用方会把「探测失败」误判成
   * 「文件不存在」。三态化后两个调用方各自决策：管理页遇 unknown 按无法确认处理，播放路径 unknown 同样不生成（见 geminiService 播放守卫）。
   */
  async verifyFileExistsDetailed(storagePath: string, signal?: AbortSignal): Promise<FileExistence> {
    if (!isSupabaseReady()) return 'unknown';
    if (!storagePath || !storagePath.trim()) return 'notFound';

    const client = supabaseService.client!;
    const trimmedPath = storagePath.trim();

    try {
      const { data } = client.storage.from(BUCKET_NAME).getPublicUrl(trimmedPath);
      const response = await fetch(data.publicUrl, { method: 'HEAD', signal });

      if (response.ok) return 'exists';

      if (response.status === 403) {
        // 私有桶:直链 403 → SDK download 第二判定(当前 public:true 下不会走到)
        const { error } = await client.storage.from(BUCKET_NAME).download(trimmedPath, {}, signal ? { signal } : undefined);
        if (!error) return 'exists';
        return isNotFoundMessage(error.message || '') ? 'notFound' : 'unknown';
      }

      // 404 / 405(服务端不支持 HEAD)或其他非 2xx/403 状态:HEAD 无响应体可读,无法取证 →
      // 退化为 1 字节 Range GET(负载与 HEAD 同级):2xx/206 → 存在;404 → 读错误体区分
      // 「对象不存在」与「存储桶不存在」(二者状态码相同);其余读错误体找「对象不存在」的
      // 明确证据,取不到证据一律 unknown(绝不凭猜测清元数据)
      const rangeResponse = await fetch(data.publicUrl, { headers: { Range: 'bytes=0-0' }, signal });
      if (rangeResponse.ok || rangeResponse.status === 206) {
        void rangeResponse.body?.cancel().catch(() => {});
        return 'exists';
      }
      if (rangeResponse.status === 404) {
        return (await isBucketLevelErrorResponse(rangeResponse)) ? 'unknown' : 'notFound';
      }
      return await classifyMissingObjectResponse(rangeResponse);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [CloudCache] 文件存在性校验异常(无法确认) | [路径] ${storagePath}`, msg);
      return 'unknown';
    }
  },

  /**
   * 兼容旧调用方的布尔语义:仅「确认存在」为 true,notFound / unknown 均为 false(与修复 4 行为一致)。
   */
  async verifyFileExists(storagePath: string): Promise<boolean> {
    return (await this.verifyFileExistsDetailed(storagePath)) === 'exists';
  },

  /**
   * 登记路径拿不到（或登记指向的文件已不存在）时，按桶清单找这句话的云端文件。
   * 只做本地比对：先算出这句话在各已知音色下的可能路径，再去清单里查，不逐条发探测请求。
   *
   * - found       ：找到文件
   * - none        ：清单里确认没有
   * - unavailable ：清单用不上（拉取失败），调用方回退到原有的逐条 HEAD 探测，不得当作「没有」
   */
  async resolveUnregisteredAudio(
    text: string,
    hashProbe: HashCandidateOpts
  ): Promise<
    | { status: 'found'; path: string; engine: TTSEngineType; voice: string; modelId?: string }
    | { status: 'none' }
    | { status: 'unavailable' }
  > {
    const trimmedText = text?.trim();
    if (!trimmedText) return { status: 'none' };

    // 桶清单 + 全音色候选（本地比对）
    const snapshot = await getBucketSnapshot();
    if (snapshot.ok) {
      for (const candidate of buildHashCandidates(trimmedText, hashProbe)) {
        if (snapshot.paths.has(candidate.path)) {
          return {
            status: 'found',
            path: candidate.path,
            engine: candidate.engine,
            voice: candidate.voice,
            modelId: candidate.modelId,
          };
        }
      }
      return { status: 'none' };
    }

    return { status: 'unavailable' };
  },

  /**
   * 三阶段校验:supabase 是否已存在该句子的录音
   * 阶段1:本地 IndexedDB(无网络开销)
   * 阶段2:本地无记录时兜底直查 supabase sentences 表
   * 阶段3:对元数据存在的文件做 Storage 存在性验证(默认开启,可跳过)
   * fail-open:任何异常返回 { exists: false }
   *
   * v3.1 第 5 项:返回值新增 error 标记——区分「查到没有」(exists:false 且无 error)与
   * 「无法确认」(error:true:阶段 2 查询网络异常,或阶段 3 文件探测为 unknown)。
   * 调用方可据此决定:手动生成场景 fail-closed;播放场景由 geminiService 的守卫处理——
   * 查不到登记、按路径也没找到录音,或下载失败后探测无法确认时,计费引擎同样不生成。
   *
   * @param options.skipFileVerify 弱网场景可传 true 跳过文件验证(仅查元数据)
   * @param options.hashProbe 传入后，登记路径为空时按哈希候选探一次 Storage；
   *                          缺省时行为与改动前完全一致（向后兼容）
   */
  async checkCloudAudioExists(
    text: string,
    options?: { skipFileVerify?: boolean; hashProbe?: HashCandidateOpts }
  ): Promise<{ exists: boolean; error?: boolean; engine?: TTSEngineType; path?: string }> {
    const trimmedText = text?.trim();
    if (!trimmedText) return { exists: false };

    // 阶段1 + 阶段2：本地 IndexedDB → 云端 sentences 表兜底（公共查询，口径见 cloudAudioPaths）
    const lookup = await lookupCloudAudioPaths(trimmedText);
    if (lookup.status === 'unconfirmed') {
      return { exists: false, error: true };
    }
    const cloudPathEl = lookup.status === 'found' ? lookup.pathEl : null;
    const cloudPathMm = lookup.status === 'found' ? lookup.pathMm : null;

    const candidates: Array<{ path: string; engine: TTSEngineType }> = [];
    // 只要有录音（不论 v1/v2 新旧版本、不论引擎），一律视为已存在，禁止再次生成
    // 'pending' 是本地占位符而非真实存储路径，不参与文件校验（L1 元数据守卫仍会拦截）
    if (isRealAudioPath(cloudPathEl)) candidates.push({ path: cloudPathEl, engine: 'elevenlabs' });
    if (isRealAudioPath(cloudPathMm)) candidates.push({ path: cloudPathMm, engine: 'minimax' });

    if (candidates.length === 0) {
      // 登记路径拿不到：文件可能已上传、登记丢失或回写失败。按哈希候选再探一次 Storage。
      // 不传 hashProbe 时行为与改动前完全一致。
      if (!options?.hashProbe) return { exists: false };

      // 弱网：跳过哈希探测，但不降级为放行——探测不了就是「无法确认」
      if (options.skipFileVerify === true) {
        console.warn(`🔊 [CloudCache] 弱网跳过哈希探测，无法确认是否已有录音 | [文本] ${trimmedText.slice(0, 30)}`);
        return { exists: false, error: true };
      }
      if (!supabaseService.client) return { exists: false };
      if (!supabaseService.userName) return { exists: false, error: true };

      // 先查桶清单（本地比对，不逐条探测）。
      // 清单用不上时回退到下面原有的逐条 HEAD 探测，行为与改动前一致。
      const resolved = await this.resolveUnregisteredAudio(trimmedText, options.hashProbe);
      if (resolved.status === 'found') {
        return { exists: true, engine: resolved.engine, path: resolved.path };
      }
      if (resolved.status === 'none') return { exists: false };

      const memoKey = hashCandidateKey(trimmedText, options.hashProbe);
      if (isHashNotFoundRemembered(memoKey)) return { exists: false };

      let sawUnknown = false;
      // 回退探测只用当前音色的候选（与改动前相同），历史音色的候选由上面的清单比对负责
      for (const { path, engine } of buildHashCandidates(trimmedText, toCurrentVoiceOpts(options.hashProbe))) {
        const existence = await runWithTimeoutSignal(CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, s =>
          this.verifyFileExistsDetailed(path, s)
        ).catch(() => 'unknown' as const);
        if (existence === 'exists') {
          return { exists: true, engine, path };
        }
        if (existence === 'unknown') sawUnknown = true;
      }

      if (sawUnknown) {
        console.warn(`🔊 [CloudCache] 哈希路径存在性无法确认 | [文本] ${trimmedText.slice(0, 30)}`);
        return { exists: false, error: true };
      }

      rememberHashNotFound(memoKey);
      return { exists: false };
    }

    // 弱网场景跳过文件验证,仅依据元数据判定
    if (options?.skipFileVerify === true) {
      const first = candidates[0];
      return { exists: true, engine: first.engine, path: first.path };
    }

    // Supabase 未就绪时无从验证。判据直读 client / userName（isSupabaseReady 三个条件互相蕴含，
    // 无法区分「纯本地」和「连了但缺 username」）：
    // - 没有 client：纯本地 / 未配置云端，保持旧行为（视作孤儿元数据，不标记 error）；
    // - 有 client 但没有 userName：云端已连、状态却无法确认，标记 error 让管理页拦截生成。
    if (!supabaseService.client) {
      return { exists: false };
    }
    if (!supabaseService.userName) {
      return { exists: false, error: true };
    }

    // 阶段3:对元数据存在的文件做 Storage 存在性验证(防止孤儿元数据)
    // 任一候选探测为 unknown(网络异常/超时)且没有任何一个确认存在 → 整体「无法确认」(error:true)。
    // iOS Safari 无 Network Information API,弱网下 skipFileVerify 永不触发、恒走本阶段,
    // 旧版在此把探测失败折叠成 false → 管理页弱信号下误放行重复生成,这正是该洞的收口点。
    let sawUnknown = false;
    for (const { path, engine } of candidates) {
      // 探测内的 HEAD / Range GET 原先没有任何超时。给 6 秒预算；超时归「无法确认」
      const existence = await runWithTimeoutSignal(CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, s =>
        this.verifyFileExistsDetailed(path, s)
      ).catch(() => 'unknown' as const);
      if (existence === 'exists') {
        return { exists: true, engine, path };
      }
      if (existence === 'unknown') {
        sawUnknown = true;
      }
    }

    if (sawUnknown) {
      console.warn(`🔊 [CloudCache] 文件存在性无法确认(网络异常) | [文本] ${trimmedText.slice(0, 30)}`);
      return { exists: false, error: true };
    }

    // 登记指向的文件已不存在，但这句话可能还有别的音色 / 别的引擎的文件：
    // 继续按桶清单找一遍，有文件就仍然禁止生成。
    // 清单用不上时保持原行为（按孤儿登记放行）。
    if (options?.hashProbe) {
      const resolved = await this.resolveUnregisteredAudio(trimmedText, options.hashProbe);
      if (resolved.status === 'found') {
        return { exists: true, engine: resolved.engine, path: resolved.path };
      }
    }

    console.warn(`🔊 [CloudCache] 检测到孤儿元数据 | [文本] ${trimmedText.slice(0, 30)} | 路径: ${candidates.map(c => c.path).join(', ')}`);
    return { exists: false };
  },

  async getAnyEngine(
    text: string,
    preferredEngine?: TTSEngineType
  ): Promise<{ blob: Blob; engine: TTSEngineType } | null> {
    if (!isSupabaseReady()) {
      return null;
    }

    try {
      const sentence = await dbService.findByEnglish(text.trim());
      if (!sentence) {
        return null;
      }

      const paths: Array<{ path: string; engine: TTSEngineType }> = [];

      if (preferredEngine === 'elevenlabs') {
        if (sentence.ttsAudioPathEl) paths.push({ path: sentence.ttsAudioPathEl, engine: 'elevenlabs' });
        if (sentence.ttsAudioPathMm) paths.push({ path: sentence.ttsAudioPathMm, engine: 'minimax' });
      } else if (preferredEngine === 'minimax') {
        if (sentence.ttsAudioPathMm) paths.push({ path: sentence.ttsAudioPathMm, engine: 'minimax' });
        if (sentence.ttsAudioPathEl) paths.push({ path: sentence.ttsAudioPathEl, engine: 'elevenlabs' });
      } else {
        if (sentence.ttsAudioPathEl) paths.push({ path: sentence.ttsAudioPathEl, engine: 'elevenlabs' });
        if (sentence.ttsAudioPathMm) paths.push({ path: sentence.ttsAudioPathMm, engine: 'minimax' });
      }

      for (const { path, engine } of paths) {
        const blob = await runWithTimeoutSignal(CLOUD_DOWNLOAD_TIMEOUT_MS, signal =>
          this.downloadByPath(path, signal)
        );
        if (blob) {
          console.log(`🔊 [CloudCache] 跨引擎命中 | [${engine}] | [路径] ${path}`);
          return { blob, engine };
        }
      }
    } catch { /* ignore */ }

    return null;
  },

  formatSize,
};

export default ttsCloudCacheService;

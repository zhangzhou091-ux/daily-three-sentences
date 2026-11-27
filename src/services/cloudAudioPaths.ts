/**
 * 云端音频登记路径的公共查询与路径构造。
 *
 * 播放守卫、取音频、预取、管理页守卫原先各自复制一份「本地 → 云端 sentences 表」的查询，
 * 且都不区分「查到没有」和「无法确认」。这里收口成一份：
 * - found       ：查到登记（路径可能是真实路径、'pending' 占位符或空）
 * - none        ：查到没有（云端明确 0 行，或没有配置云端）
 * - unconfirmed ：无法确认（查询网络失败 / 超时 / 其他错误码），调用方不得当作「没有」
 */
import { supabaseService } from './supabaseService';
import { dbService } from './dbService';
import type { TTSEngineType } from './ttsCloudCacheService';

export type CloudAudioPathLookup =
  | { status: 'found'; pathEl: string | null; pathMm: string | null }
  | { status: 'none' }
  | { status: 'unconfirmed' };

/** 真实存储路径：非空且不是本地占位符 'pending' */
export const isRealAudioPath = (p: string | null | undefined): p is string => !!p && p !== 'pending';

/** ilike 转义：文本里的 % 和 _ 是通配符，不转义会匹配到别的句子 */
export const escapeLikePattern = (text: string): string => {
  return text.replace(/[%_]/g, '\\$&');
};

export const generateStoragePath = (engine: TTSEngineType, cacheKey: string): string => {
  // elevenlabs 经尾部净化后输出 WAV，并加 v2 版本段使存量污染缓存失效（minimax 路径不变）
  if (engine === 'elevenlabs') {
    return `elevenlabs/v2/${cacheKey}.wav`;
  }
  return `${engine}/${cacheKey}.mp3`;
};

export const generateCloudCacheKey = (text: string, voice: string, engine: TTSEngineType, modelId?: string): string => {
  let raw = `${text.trim()}|${engine}|${voice}`;
  if (engine === 'elevenlabs' && modelId) {
    raw += `|${modelId}`;
  }
  let hash = 5381;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) + hash) + raw.charCodeAt(i);
    hash = hash & hash;
  }
  return `${engine}_${Math.abs(hash).toString(36)}_${raw.length}`;
};

/**
 * 按哈希推算的存储路径（与上传时的路径同一算法）。
 * 登记路径查不到时，这是第二条找到云端音频的办法——它不依赖 sentences 表的登记，
 * 同音色、同模型下能直接命中已上传的文件。
 */
export const generateHashAudioPath = (
  text: string,
  voice: string,
  engine: TTSEngineType,
  modelId?: string
): string => {
  return generateStoragePath(engine, generateCloudCacheKey(text, voice, engine, engine === 'elevenlabs' ? modelId : undefined));
};

/**
 * 查询某句的云端音频登记路径：本地 IndexedDB → 云端 sentences 表兜底。
 * 与管理页守卫的口径一致：PGRST116（single() 取到 0 行）是「查到没有」，其余错误码是「无法确认」。
 */
export const lookupCloudAudioPaths = async (text: string): Promise<CloudAudioPathLookup> => {
  const trimmedText = text?.trim();
  if (!trimmedText) return { status: 'none' };

  try {
    const sentence = await dbService.findByEnglish(trimmedText);
    if (sentence) {
      const pathEl = sentence.ttsAudioPathEl || null;
      const pathMm = sentence.ttsAudioPathMm || null;
      if (pathEl || pathMm) return { status: 'found', pathEl, pathMm };
    }
  } catch { /* 本地查询失败 → 降级查云端 */ }

  if (!supabaseService.client) return { status: 'none' };

  try {
    const client = supabaseService.client;
    const userName = supabaseService.userName;
    const base = client
      .from('sentences')
      .select('tts_audio_path_el, tts_audio_path_mm')
      .ilike('english', escapeLikePattern(trimmedText))
      .limit(1);
    const { data, error } = userName
      ? await base.eq('username', userName).single()
      : await base.single();

    if (error && error.code !== 'PGRST116') {
      console.warn(`🔊 [CloudAudioPaths] 云端元数据查询失败(无法确认) | [文本] ${trimmedText.slice(0, 30)}`, error.message);
      return { status: 'unconfirmed' };
    }
    if (data) {
      return {
        status: 'found',
        pathEl: data.tts_audio_path_el || null,
        pathMm: data.tts_audio_path_mm || null,
      };
    }
    return { status: 'none' };
  } catch (err) {
    console.warn(`🔊 [CloudAudioPaths] 云端元数据查询异常(无法确认) | [文本] ${trimmedText.slice(0, 30)}`, err instanceof Error ? err.message : String(err));
    return { status: 'unconfirmed' };
  }
};

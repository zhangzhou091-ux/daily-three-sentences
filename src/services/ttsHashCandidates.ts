/**
 * 哈希兜底候选（叶子模块）
 *
 * 登记路径（sentences 表）拿不到时，按「上传时的同一套路径算法」推算候选路径，
 * 不依赖任何登记即可命中云端已有文件。播放守卫（geminiService）、管理页守卫
 * （ttsCloudCacheService）以及对称删除都从这里取候选，保证三处口径一致。
 *
 * 依赖约束：只引用 cloudAudioPaths（路径算法）与 elevenLabsVoices（默认音色）两个叶子模块，
 * 绝不引用 elevenLabsService / minimaxTtsService / ttsCloudCacheService —— 否则会与
 * 「按路径找旧录音」的调用方形成循环引用。音色与模型由调用方解析后传参进来。
 *
 * 候选规则（不传扩展参数时与原 geminiService.buildHashCandidates 逐字一致）：
 * - ElevenLabs：当前模型排第一，其余 EL_MODEL_VARIANTS 各一条（换过模型也能命中旧录音）；
 * - MiniMax：按当前音色一条。
 * 扩展参数（均可选）：
 * - historicalElevenLabsVoiceIds / historicalMinimaxVoiceIds：把历史音色的路径一并推算（当前音色排第一）；
 * - includeLegacyV1：同时推算旧版格式路径。
 */
import { generateHashAudioPath } from './cloudAudioPaths';
import { RECOMMENDED_VOICE_IDS } from './elevenLabsVoices';

export type HashCandidateEngine = 'elevenlabs' | 'minimax';

export interface HashCandidateOpts {
  /** 当前设置里的 TTS 引擎（决定 ElevenLabs 的当前模型） */
  engine: string;
  /** 当前 ElevenLabs 模型；缺省时取 modelIds 的第一条 */
  modelId?: string;
  /** 全部可能生成过录音的 ElevenLabs 模型（getModelIdForEngine 的全部取值） */
  modelIds?: readonly string[];
  elevenLabsVoiceId?: string;
  minimaxVoiceId?: string;
  /**
   * 当前音色之外、历史上可能用过的其他 ElevenLabs 音色。
   * 换音色后旧录音在另一个路径下，只有把这些音色的路径一并推算出来才能命中。
   * 缺省时不扩展，输出与改动前逐条相同。
   */
  historicalElevenLabsVoiceIds?: readonly string[];
  /** MiniMax 同上 */
  historicalMinimaxVoiceIds?: readonly string[];
  /** 是否同时推算旧版格式路径 elevenlabs/&lt;key&gt;.mp3（缺省不推算） */
  includeLegacyV1?: boolean;
}

export interface HashCandidate {
  path: string;
  engine: HashCandidateEngine;
  /** 构造候选时用的音色 / 模型（补写登记、对称删除都需要） */
  voice: string;
  modelId?: string;
  /** 恒为 false：哈希路径不是登记路径，404 时不得清 sentences 表的登记 */
  registered: false;
}

/** 当前模型排第一，其余变体按原顺序跟在后面 */
const resolveModels = (opts: HashCandidateOpts): string[] => {
  const variants = opts.modelIds ?? [];
  const current = opts.modelId ?? variants[0];
  if (!current) return [];
  return [current, ...variants.filter(m => m !== current)];
};

const resolveElVoice = (opts: HashCandidateOpts): string =>
  opts.elevenLabsVoiceId || RECOMMENDED_VOICE_IDS[0];

/** 去重并保持顺序；排除已有项（如当前音色） */
const uniqueExcept = (ids: readonly string[] | undefined, exclude: string): string[] => {
  const seen = new Set<string>([exclude]);
  const out: string[] = [];
  for (const id of ids || []) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
};

/** 全部 ElevenLabs 候选音色：当前音色排第一，其后是历史音色 */
const resolveElVoices = (opts: HashCandidateOpts): string[] => {
  const current = resolveElVoice(opts);
  return [current, ...uniqueExcept(opts.historicalElevenLabsVoiceIds, current)];
};

/** 全部 MiniMax 候选音色：当前音色（若有）排第一，其后是历史音色 */
const resolveMmVoices = (opts: HashCandidateOpts): string[] => {
  const current = opts.minimaxVoiceId;
  const historical = uniqueExcept(opts.historicalMinimaxVoiceIds, current || '');
  return current ? [current, ...historical] : historical;
};

/** 旧版格式路径：现行路径去掉 v2 版本段并把扩展名换成 mp3 */
const toLegacyV1Path = (v2Path: string): string =>
  v2Path.replace(/^elevenlabs\/v2\//, 'elevenlabs/').replace(/\.wav$/, '.mp3');

/** 纯函数：推算该句在云端可能存在的全部哈希路径 */
export const buildHashCandidates = (text: string, opts: HashCandidateOpts): HashCandidate[] => {
  const trimmedText = text.trim();
  const out: HashCandidate[] = [];
  try {
    const models = resolveModels(opts);
    for (const elVoice of resolveElVoices(opts)) {
      for (const modelId of models) {
        const v2Path = generateHashAudioPath(trimmedText, elVoice, 'elevenlabs', modelId);
        out.push({
          path: v2Path,
          engine: 'elevenlabs',
          voice: elVoice,
          modelId,
          registered: false,
        });
        if (opts.includeLegacyV1) {
          out.push({
            path: toLegacyV1Path(v2Path),
            engine: 'elevenlabs',
            voice: elVoice,
            modelId,
            registered: false,
          });
        }
      }
    }
  } catch { /* ignore：推算不出就少一条候选，不影响其余候选 */
  }
  try {
    for (const mmVoice of resolveMmVoices(opts)) {
      out.push({
        path: generateHashAudioPath(trimmedText, mmVoice, 'minimax'),
        engine: 'minimax',
        voice: mmVoice,
        registered: false,
      });
    }
  } catch { /* ignore */
  }
  return out;
};

/** 纯函数：「已确认不存在」记忆的键——换音色 / 换模型 / 换音色集合自动失效 */
export const hashCandidateKey = (text: string, opts: HashCandidateOpts): string => {
  let key = `${text.trim()}@@${opts.engine}|${resolveModels(opts).join(',')}|${resolveElVoice(opts)}|${opts.minimaxVoiceId || ''}`;
  const elHistory = [...(opts.historicalElevenLabsVoiceIds || [])].filter(Boolean).sort().join(',');
  const mmHistory = [...(opts.historicalMinimaxVoiceIds || [])].filter(Boolean).sort().join(',');
  if (elHistory) key += `|#el:${elHistory}`;
  if (mmHistory) key += `|#mm:${mmHistory}`;
  if (opts.includeLegacyV1) key += '|#v1';
  return key;
};

/**
 * 「已确认不存在」记忆（TTL 与播放守卫的拦截记忆同为 30 秒）。
 * 朗读链每句会重试 5 次（取音频 + speak 兜底各进守卫一次），没有这层记忆，
 * 每次都要重新发一轮存在性探测。
 */
const HASH_NOT_FOUND_MEMO_TTL_MS = 30000;
const hashNotFoundMemo = new Map<string, number>();
let memoListenerBound = false;

const bindOnlineListener = (): void => {
  if (memoListenerBound) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoListenerBound = true;
  window.addEventListener('online', () => {
    hashNotFoundMemo.clear();
  });
};

/** 记下「这句的哈希路径已确认不存在」 */
export const rememberHashNotFound = (key: string): void => {
  hashNotFoundMemo.set(key, Date.now() + HASH_NOT_FOUND_MEMO_TTL_MS);
  bindOnlineListener();
};

/** 记忆命中且未过期 → true（已过期的条目顺手清掉） */
export const isHashNotFoundRemembered = (key: string): boolean => {
  const until = hashNotFoundMemo.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  hashNotFoundMemo.delete(key);
  return false;
};

/**
 * 上传成功 / 登记写回成功后调用：清掉这句话的「已确认不存在」记忆。
 * 按文本前缀清——同句在不同音色 / 模型下的条目一并失效（刚写回登记的就是其中之一）。
 */
export const forgetHashNotFound = (text: string): void => {
  const prefix = `${text.trim()}@@`;
  for (const key of Array.from(hashNotFoundMemo.keys())) {
    if (key.startsWith(prefix)) hashNotFoundMemo.delete(key);
  }
};

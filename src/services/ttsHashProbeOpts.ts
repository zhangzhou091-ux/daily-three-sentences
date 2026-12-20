/**
 * 检查链与删除链共用的候选参数
 *
 * 「禁止为已有语音的句子重复生成」要覆盖任意音色，检查时与清除时必须用同一组候选，
 * 否则会出现「检查能查到、清除却删不掉」的永久锁死。三处调用方都从这里取参数：
 * - 管理页手动生成前的检查
 * - 播放前的检查（geminiService）
 * - 清除语音缓存时的删除（sentenceAudioService）
 */
import type { HashCandidateOpts } from './ttsHashCandidates';
import { getKnownElevenLabsVoiceIds } from './ttsVoiceHistory';
import { EL_MODEL_VARIANTS, getModelIdForEngine, elevenLabsService } from './elevenLabsService';

type Settings = {
  ttsEngine?: string;
  elevenLabsVoiceId?: string;
  minimaxVoiceId?: string;
};

/**
 * 当前音色排第一，其后是全部已知音色（默认音色 + 账号音色 + 本机用过的音色），
 * 并包含旧版格式路径。MiniMax 的音色表固定在代码里，全部纳入。
 * MiniMax 服务保持按需加载，与 geminiService 的其他调用位置一致。
 */
export const buildFullHashProbeOpts = async (settings: Settings): Promise<HashCandidateOpts> => {
  const ttsEngine = settings.ttsEngine || 'elevenlabs';
  let minimaxVoiceId = settings.minimaxVoiceId || '';
  let minimaxVoiceIds: string[] = [];
  try {
    const { minimaxTtsService } = await import('./minimaxTtsService');
    if (!minimaxVoiceId) minimaxVoiceId = minimaxTtsService.getDefaultVoiceId() || '';
    minimaxVoiceIds = (minimaxTtsService.getVoices?.() ?? []).map(v => v.id).filter(Boolean);
  } catch { /* MiniMax 服务加载失败：MiniMax 候选只按当前音色（若有）推算 */ }

  return {
    engine: ttsEngine,
    modelId: getModelIdForEngine(ttsEngine),
    modelIds: EL_MODEL_VARIANTS,
    elevenLabsVoiceId: settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId(),
    minimaxVoiceId: minimaxVoiceId || undefined,
    historicalElevenLabsVoiceIds: getKnownElevenLabsVoiceIds(),
    historicalMinimaxVoiceIds: minimaxVoiceIds,
    includeLegacyV1: true,
  };
};

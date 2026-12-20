import { Sentence } from '../types';
import { elevenLabsCacheService } from './elevenLabsCacheService';
import { minimaxTtsService } from './minimaxTtsService';
import { ttsCloudCacheService } from './ttsCloudCacheService';
import { storageService } from './storage';
import { buildFullHashProbeOpts } from './ttsHashProbeOpts';
import { forgetHashNotFound } from './ttsHashCandidates';

export interface DeleteSentenceAudioResult {
  success: boolean;
  localEl: number;
  localMm: number;
  cloudEl: boolean;
  cloudMm: boolean;
  metaCleared: boolean;
}

export const sentenceAudioService = {
  async deleteSentenceAudio(sentence: Sentence): Promise<DeleteSentenceAudioResult> {
    const result: DeleteSentenceAudioResult = {
      success: false,
      localEl: 0,
      localMm: 0,
      cloudEl: false,
      cloudMm: false,
      metaCleared: false,
    };

    try {
      result.localEl = await elevenLabsCacheService.deleteByText(sentence.english);
    } catch (e) {
      console.warn('🔊 [SentenceAudio] ElevenLabs 本地缓存删除异常:', e);
    }

    try {
      result.localMm = await minimaxTtsService.deleteCacheByText(sentence.english);
    } catch (e) {
      console.warn('🔊 [SentenceAudio] MiniMax 本地缓存删除异常:', e);
    }

    try {
      // 删除范围必须与检查范围同宽：传入与检查链同一组候选（全部已知音色 + 旧版格式），
      // 否则换音色后的旧录音删不掉，这句话会被检查链永久拦住
      let hashOpts;
      try {
        hashOpts = await buildFullHashProbeOpts(storageService.getSettings());
      } catch (e) {
        // 候选构造失败：仍按登记路径删除
        console.warn('🔊 [SentenceAudio] 候选参数构造失败，仅删除登记路径:', e);
      }
      const cloudResult = await ttsCloudCacheService.deleteBySentence(sentence, hashOpts);
      result.cloudEl = cloudResult.el;
      result.cloudMm = cloudResult.mm;
    } catch (e) {
      console.warn('🔊 [SentenceAudio] 云端缓存删除异常:', e);
    }

    // 清掉云端登记：不清的话，同步时登记会被原样写回，「清除」等于没清
    for (const engine of ['elevenlabs', 'minimax'] as const) {
      try {
        await ttsCloudCacheService.clearSentenceAudioMetadata(sentence.english, engine);
      } catch (e) {
        console.warn(`🔊 [SentenceAudio] 云端登记清除异常 [${engine}]:`, e);
      }
    }
    forgetHashNotFound(sentence.english);

    try {
      const updated = await storageService.clearSentenceAudio(sentence.id);
      result.metaCleared = updated !== null;
    } catch (e) {
      console.warn('🔊 [SentenceAudio] 元数据清除异常:', e);
    }

    result.success = true;

    const totalLocal = result.localEl + result.localMm;
    const totalCloud = [result.cloudEl, result.cloudMm].filter(Boolean).length;

    console.log(
      `🔊 [SentenceAudio] 句子语音已清除 | [text] ${sentence.english.slice(0, 40)} | ` +
      `本地 ${totalLocal} 条 | 云端 ${totalCloud} 个`
    );

    return result;
  },

  hasAudioCache(sentence: Sentence): boolean {
    return !!(sentence.ttsAudioPathEl || sentence.ttsAudioPathMm);
  },
};

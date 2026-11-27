/**
 * Gemini Service with ElevenLabs + MiniMax + EdgeTTS + Web Speech API
 *
 * TTS 调度策略：
 * 1. 缓存预检：本地缓存 → 云端缓存（仅当前选中引擎）
 * 2. 缓存未命中时，按用户选择的引擎调用 API
 * 3. 引擎失败直接报错，不自动降级
 */

import { TTSEngine } from '../types';
import { elevenLabsService, getModelIdForEngine } from './elevenLabsService';
import { edgeTtsService } from './edgeTtsService';
import { storageService } from './storage';
import { mediaSessionService } from './mediaSessionService';
import { continuousAudioPlayer } from './continuousAudioPlayer';
import { ttsCloudCacheService } from './ttsCloudCacheService';
import { lookupCloudAudioPaths, isRealAudioPath, generateHashAudioPath } from './cloudAudioPaths';
import { CLOUD_AUDIO_BLOCKED_ERROR, CLOUD_AUDIO_PLAY_FAILED_ERROR } from './ttsGuardMessages';
import { elevenLabsCacheService } from './elevenLabsCacheService';
import { cryptoService } from './cryptoService';
import { supabaseService } from './supabaseService';

const SPEAK_TIMEOUT = 15000;

/** 解密 API Key（若已加密），未加密时直接返回原值 */
async function decryptApiKey(key: string | undefined): Promise<string> {
  if (!key) return '';
  if (key.startsWith('aes:')) {
    const decrypted = await cryptoService.decrypt(key);
    return decrypted || '';
  }
  return key;
}
const SPEAK_TIMEOUT_PER_CHAR_MS = 250;
const SUGGEST_TIMEOUT = 5000;

const isIOS = (): boolean => {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || 
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
};

interface SpeakTask {
  text: string;
  loop: boolean;
  rate: number;
  resolve: (result: { success: boolean; error?: string }) => void;
  reject: (error: Error) => void;
}

let taskQueue: SpeakTask[] = [];
let isProcessing = false;
let currentUtterance: SpeechSynthesisUtterance | null = null;
let loopActiveFlag = false;
let speakGeneration = 0;
let currentWebSpeechRate: number = 1;
let cachedAudioElement: HTMLAudioElement | null = null;
let cachedAudioGeneration = 0;
let speechSynthesisKeepAliveTimer: ReturnType<typeof setInterval> | null = null;
let cachedAudioObjectUrl: string | null = null;

const revokeCachedAudioUrl = (): void => {
  if (!cachedAudioObjectUrl) return;
  try {
    URL.revokeObjectURL(cachedAudioObjectUrl);
  } catch {
    // ignore cleanup failure
  }
  cachedAudioObjectUrl = null;
};

const playCachedBlob = async (blob: Blob, loop: boolean, rate: number): Promise<boolean> => {
  const ios = isIOS();
  console.log(`🔊 [缓存播放] 开始 | [iOS] ${ios} | [Blob大小] ${blob.size} | [Blob类型] ${blob.type} | [循环] ${loop} | [语速] ${rate}`);

  if (continuousAudioPlayer.isActivated()) {
    try {
      console.log(`🔊 [缓存播放] 使用 continuousAudioPlayer`);
      if (loop) {
        continuousAudioPlayer.getAudioElement().loop = true;
        continuousAudioPlayer.getAudioElement().playbackRate = rate;
        await continuousAudioPlayer.playBlob(blob);
        return true;
      }
      continuousAudioPlayer.getAudioElement().loop = false;
      continuousAudioPlayer.getAudioElement().playbackRate = rate;
      await continuousAudioPlayer.playBlob(blob);
      return true;
    } catch (err) {
      console.warn('🔊 [缓存播放] continuousAudioPlayer 播放失败，回退独立 Audio:', err instanceof Error ? err.message : String(err));
    }
  }

  const gen = ++cachedAudioGeneration;
  const isCurrentGen = () => gen === cachedAudioGeneration;

  if (cachedAudioElement) {
    cachedAudioElement.pause();
    cachedAudioElement.removeAttribute('src');
    cachedAudioElement.load();
    cachedAudioElement = null;
    revokeCachedAudioUrl();
  }

  const url = URL.createObjectURL(blob);
  cachedAudioObjectUrl = url;
  console.log(`🔊 [缓存播放] Blob URL 已创建 | [代数] ${gen}`);
  const audio = new Audio();
  audio.preload = 'auto';
  audio.loop = loop;
  audio.playbackRate = rate;
  cachedAudioElement = audio;
  console.log(`🔊 [缓存播放] Audio 元素已创建 | [iOS] ${ios}`);

  return new Promise((resolve) => {
    let settled = false;
    let retryCount = 0;
    const MAX_RETRIES = 3;
    const RETRY_DELAY = 200;

    const cleanup = () => {
      console.log(`🔊 [缓存播放] cleanup | [代数] ${gen}`);
      if (cachedAudioElement === audio) cachedAudioElement = null;
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // ignore cleanup failure
      }
      revokeCachedAudioUrl();
    };

    const attemptPlay = () => {
      if (!isCurrentGen() || settled) return;
      console.log(`🔊 [缓存播放] audio.play() 调用 | [iOS] ${ios} | [readyState] ${audio.readyState} | [paused] ${audio.paused}`);
      audio.play().then(() => {
        console.log(`🔊 [缓存播放] audio.play() 成功`);
        if (loop && !settled) {
          settled = true;
          resolve(true);
        }
      }).catch((err: DOMException) => {
        if (!isCurrentGen() || settled) return;
        console.warn(`🔊 [缓存播放] audio.play() 失败 | [错误名] ${err.name} | [错误信息] ${err.message}`);
        if ((err.name === 'NotAllowedError' || err.name === 'AbortError') && ios && retryCount < MAX_RETRIES) {
          retryCount++;
          console.warn(`🔊 [缓存播放] iOS 重试 ${retryCount}/${MAX_RETRIES}...`);
          setTimeout(attemptPlay, RETRY_DELAY * retryCount);
          return;
        }
        settled = true;
        cleanup();
        resolve(false);
      });
    };

    audio.oncanplay = () => {
      if (!isCurrentGen() || settled) return;
      console.log(`🔊 [缓存播放] oncanplay 触发 | [readyState] ${audio.readyState} | [duration] ${audio.duration}`);
      attemptPlay();
    };

    audio.onloadeddata = () => {
      if (!isCurrentGen() || settled) return;
      console.log(`🔊 [缓存播放] onloadeddata 触发 | [iOS] ${ios} | [readyState] ${audio.readyState} | [duration] ${audio.duration}`);
      if (ios) {
        setTimeout(() => {
          if (!isCurrentGen() || settled) return;
          console.log(`🔊 [缓存播放] iOS onloadeddata 延迟播放 | [readyState] ${audio.readyState}`);
          attemptPlay();
        }, 100);
      }
    };

    if (!loop) {
      audio.onended = () => {
        if (!isCurrentGen()) return;
        console.log(`🔊 [缓存播放] onended 触发 | [代数] ${gen}`);
        settled = true;
        // 音频已自然结束，不调用 pause()/removeAttribute('src')/load() 避免 iOS 瞬态杂音
        // 只清理引用和 blob URL，硬件清理留给下次 playBlob 开头处理
        if (cachedAudioElement === audio) cachedAudioElement = null;
        revokeCachedAudioUrl();
        resolve(true);
      };
    }

    audio.onerror = () => {
      if (!isCurrentGen() || settled) return;
      const mediaError = audio.error;
      console.error(`🔊 [缓存播放] onerror 触发 | [错误码] ${mediaError?.code} | [Blob大小] ${blob.size}`);
      if (ios && retryCount < MAX_RETRIES) {
        retryCount++;
        console.warn(`🔊 [缓存播放] iOS 错误重试 ${retryCount}/${MAX_RETRIES}...`);
          revokeCachedAudioUrl();
        const retryUrl = URL.createObjectURL(blob);
          cachedAudioObjectUrl = retryUrl;
        console.log(`🔊 [缓存播放] onerror 重试 Blob URL 已创建`);
        audio.src = retryUrl;
        audio.load();
        return;
      }
      settled = true;
      cleanup();
      resolve(false);
    };

    audio.src = url;
    console.log(`🔊 [缓存播放] audio.src 已设置 | [iOS] ${ios}`);

    if (ios) {
      setTimeout(() => {
        if (!isCurrentGen() || settled) return;
        console.log(`🔊 [缓存播放] iOS 延迟加载 | [readyState] ${audio.readyState}`);
        if (audio.readyState >= 3) {
          attemptPlay();
        } else {
          console.log(`🔊 [缓存播放] iOS audio.load() 调用`);
          audio.load();
        }
      }, 150);
    }
  });
};

const LOCAL_SENTENCE_BANK = [
  { english: "Could you please clarify that point?", chinese: "能请你澄清一下那一点吗？", tags: ["work", "meeting"] },
  { english: "I'd like to follow up on our last conversation.", chinese: "我想跟进一下我们上次的谈话。", tags: ["work", "business"] },
  { english: "Let's touch base again next week.", chinese: "我们下周再联系。", tags: ["work", "social"] },
  { english: "I'm sorry, I didn't catch that.", chinese: "抱歉，我没听清。", tags: ["social", "communication"] },
  { english: "Could we reschedule our meeting?", chinese: "我们能重新安排会议时间吗？", tags: ["work", "meeting"] },
  { english: "I'm looking forward to our collaboration.", chinese: "我期待我们的合作。", tags: ["business", "work"] },
  { english: "What do you recommend on the menu?", chinese: "菜单上你有什么推荐的吗？", tags: ["food", "travel"] },
  { english: "Could we have the check, please?", chinese: "请买单。", tags: ["food", "travel"] },
  { english: "Is there a pharmacy nearby?", chinese: "这附近有药店吗？", tags: ["travel", "life"] },
  { english: "I'd like to make a reservation for two.", chinese: "我想预订两个人的位子。", tags: ["food", "travel"] },
  { english: "The weather is lovely today, isn't it?", chinese: "今天天气很好，不是吗？", tags: ["social", "smalltalk"] },
  { english: "How have you been lately?", chinese: "你最近怎么样？", tags: ["social", "greeting"] },
  { english: "That sounds like a great plan.", chinese: "听起来是个很棒的计划。", tags: ["social", "agreement"] },
  { english: "I'll get back to you as soon as possible.", chinese: "我会尽快回复你。", tags: ["work", "business"] },
  { english: "Could you give me a hand with this?", chinese: "你能帮我个忙吗？", tags: ["life", "social"] }
];

export interface SpeakResult {
  success: boolean;
  error?: string;
}

const getVoices = (): Promise<SpeechSynthesisVoice[]> => {
  return new Promise((resolve) => {
    let resolved = false;

    const doResolve = (voices: SpeechSynthesisVoice[]) => {
      if (resolved) return;
      resolved = true;
      resolve(voices);
    };

    const voices = window.speechSynthesis.getVoices();
    if (voices.length > 0) {
      doResolve(voices);
      return;
    }

    window.speechSynthesis.addEventListener('voiceschanged', () => {
      doResolve(window.speechSynthesis.getVoices());
    }, { once: true });

    setTimeout(() => {
      doResolve(window.speechSynthesis.getVoices());
    }, 3000);
  });
};

const selectBestUsVoice = async (): Promise<SpeechSynthesisVoice | null> => {
  const voices = await getVoices();
  const settings = storageService.getSettings();
  
  if (!voices.length) {
    console.warn('未找到任何可用语音');
    return null;
  }

  if (settings.webSpeechVoice) {
    const userVoice = voices.find(v => v.name === settings.webSpeechVoice);
    if (userVoice) {
      console.log(`🎤 ✅ 使用用户选择的语音: ${userVoice.name} | local: ${userVoice.localService}`);
      return userVoice;
    }
    console.warn(`🎤 用户选择的语音 "${settings.webSpeechVoice}" 未找到，回退自动选择`);
  }

  const enVoices = voices.filter(v => v.lang.startsWith('en'));
  const enUsVoices = enVoices.filter(v => v.lang === 'en-US' || v.lang === 'en_US');
  console.log(`🎤 语音诊断: 共${voices.length}个语音, 英语: ${enVoices.length}个, en-US: ${enUsVoices.length}个`);
  enVoices.forEach(v => {
    console.log(`  - ${v.name} | local:${v.localService} | lang:${v.lang}`);
  });

  if (isIOS()) {
    console.log('🎤 iOS 设备，按优先级选择语音...');

    const isEnhanced = (v: SpeechSynthesisVoice) =>
      v.name.includes('Enhanced') || v.name.includes('Premium') || v.name.includes('增强版') || v.name.includes('优化');

    // Samantha 是 macOS/iOS 上质量最高的标准美式英语女声，优先于 Zoe（African American 口音）
    const samanthaEnhanced = enVoices.find(v => v.name.includes('Samantha') && isEnhanced(v));
    if (samanthaEnhanced) {
      console.log('🎤 ✅ iOS 选择 Samantha (Enhanced) 语音:', samanthaEnhanced.name, '| local:', samanthaEnhanced.localService, '| lang:', samanthaEnhanced.lang);
      return samanthaEnhanced;
    }

    const samantha = enVoices.find(v => v.name.includes('Samantha'));
    if (samantha) {
      console.log('🎤 ✅ iOS 选择 Samantha 语音:', samantha.name, '| local:', samantha.localService, '| lang:', samantha.lang);
      return samantha;
    }

    const zoeEnhanced = enVoices.find(v => v.name.includes('Zoe') && isEnhanced(v));
    if (zoeEnhanced) {
      console.log('🎤 ✅ iOS 选择 ZOE (Enhanced) 语音:', zoeEnhanced.name, '| local:', zoeEnhanced.localService, '| lang:', zoeEnhanced.lang);
      return zoeEnhanced;
    }

    const zoeVoice = enVoices.find(v => v.name.includes('Zoe'));
    if (zoeVoice) {
      console.log('🎤 ✅ iOS 选择 ZOE 语音:', zoeVoice.name, '| local:', zoeVoice.localService, '| lang:', zoeVoice.lang);
      return zoeVoice;
    }

    const premiumVoice = enVoices.find(v => isEnhanced(v));
    if (premiumVoice) {
      console.log('🎤 ✅ iOS 选择 Enhanced/Premium 语音:', premiumVoice.name, '| local:', premiumVoice.localService);
      return premiumVoice;
    }

    const alex = enVoices.find(v => v.name.includes('Alex'));
    if (alex) {
      console.log('🎤 ✅ iOS 选择 Alex 语音:', alex.name, '| local:', alex.localService);
      return alex;
    }

    console.warn('🎤 iOS 未找到优选语音，回退通用逻辑');
  }
  
  if (!enUsVoices.length) {
    if (enVoices.length) {
      console.warn('未找到美式英语语音，使用其他英语语音');
      return (
        enVoices.find(v => v.name.includes('Samantha')) ||
        enVoices.find(v => v.localService === true) ||
        enVoices[0]
      );
    }
    console.warn('未找到任何英语语音');
    return null;
  }

  const premiumVoice = enUsVoices.find(v => v.name.includes('Premium') || v.name.includes('Enhanced'));
  if (premiumVoice) {
    console.log('🎤 选择 Premium/Enhanced 语音:', premiumVoice.name);
    return premiumVoice;
  }

  return (
    enUsVoices.find(v => v.name.includes('Samantha')) ||
    enUsVoices.find(v => v.name.includes('Alex')) ||
    enUsVoices.find(v => v.name.includes('Karen')) ||
    enUsVoices.find(v => v.name.includes('Google') && v.localService === false) ||
    enUsVoices.find(v => v.name.includes('Google')) ||
    enUsVoices.find(v => v.name.includes('Microsoft') && v.name.includes('Natural')) ||
    enUsVoices.find(v => v.name.includes('Microsoft')) ||
    enUsVoices.find(v => v.localService === true) ||
    enUsVoices[0]
  );
};

const getPitchForRate = (rate: number): number => {
  if (rate <= 0.3) return 0.90;
  if (rate < 0.5) return 0.95;
  if (rate <= 1.5) return 1.0;
  if (rate <= 2.5) return 1.05;
  return 1.10;
};

const executeSpeak = async (text: string, loop: boolean = false, rate: number = 1): Promise<SpeakResult> => {
  if (!text || typeof text !== 'string' || !text.trim()) {
    console.warn('发音文本为空');
    return { success: false, error: '发音文本为空' };
  }

  if (!('speechSynthesis' in window)) {
    console.warn('此浏览器不支持本地语音合成');
    return { success: false, error: '此浏览器不支持语音合成' };
  }

  window.speechSynthesis.cancel();

  const gen = ++speakGeneration;
  currentWebSpeechRate = rate;

  const utterance = new SpeechSynthesisUtterance(text);
  currentUtterance = utterance;

  const bestVoice = await selectBestUsVoice();
  if (bestVoice) {
    utterance.voice = bestVoice;
    console.log(`🔊 [WebSpeech] 使用语音: ${bestVoice.name} | lang: ${bestVoice.lang} | local: ${bestVoice.localService}`);
  } else {
    utterance.lang = 'en-US';
    console.warn('🔊 [WebSpeech] 未找到合适语音，使用默认 en-US');
  }

  utterance.lang = bestVoice?.lang || 'en-US';
  utterance.rate = rate;
  utterance.pitch = getPitchForRate(rate);
  utterance.volume = 1.0;

  return new Promise((resolve) => {
    let promiseResolved = false;
    let retryCount = 0;
    const MAX_LOOP_RETRIES = 5;
    loopActiveFlag = loop;
    
    const isCurrentGen = () => gen === speakGeneration;

    const cleanup = () => {
      clearTimeout(timeoutId);
      if (currentUtterance === utterance) {
        currentUtterance = null;
      }
    };

    const timeoutMs = Math.max(SPEAK_TIMEOUT, text.length * SPEAK_TIMEOUT_PER_CHAR_MS);
    const timeoutId = setTimeout(() => {
      if (promiseResolved) return;
      promiseResolved = true;
      loopActiveFlag = false;
      window.speechSynthesis.cancel();
      cleanup();
      console.warn('语音合成超时，已取消');
      resolve({ success: false, error: '语音合成超时，请重试' });
    }, loop ? 120000 : timeoutMs);

    const startSpeak = () => {
      if (!isCurrentGen() || (!loopActiveFlag && !promiseResolved)) {
        cleanup();
        promiseResolved = true;
        resolve({ success: true });
        return;
      }
      
      const activeRate = currentWebSpeechRate;
      const pitch = getPitchForRate(activeRate);
      const delay = isIOS() ? 250 : 50;

      setTimeout(() => {
        if (isCurrentGen() && loopActiveFlag && !promiseResolved) {
          const newUtterance = new SpeechSynthesisUtterance(text);
          newUtterance.voice = utterance.voice;
          newUtterance.lang = utterance.lang;
          newUtterance.rate = activeRate;
          newUtterance.pitch = pitch;
          newUtterance.volume = 1.0;
          newUtterance.onend = handleEnd;
          newUtterance.onerror = handleError;
          currentUtterance = newUtterance;
          window.speechSynthesis.speak(newUtterance);
        }
      }, delay);
    };

    const handleEnd = () => {
      if (!isCurrentGen()) return;
      if (promiseResolved) return;
      if (loopActiveFlag) {
        retryCount = 0;
        startSpeak();
        return;
      }
      promiseResolved = true;
      cleanup();
      resolve({ success: true });
    };

    const handleError = (event: SpeechSynthesisErrorEvent) => {
      if (!isCurrentGen()) return;
      if (promiseResolved) return;
      
      if (loopActiveFlag && (event.error === 'interrupted' || event.error === 'canceled') && retryCount < MAX_LOOP_RETRIES) {
        retryCount++;
        const backoffDelay = Math.min(200 * Math.pow(2, retryCount - 1), 3000);
        console.warn(`iOS 循环播放中断 (${event.error})，第 ${retryCount}/${MAX_LOOP_RETRIES} 次重试，延迟 ${backoffDelay}ms...`);
        setTimeout(() => {
          if (isCurrentGen() && loopActiveFlag && !promiseResolved) {
            startSpeak();
          }
        }, backoffDelay);
        return;
      }
      
      promiseResolved = true;
      loopActiveFlag = false;
      cleanup();
      console.warn('语音合成错误:', event.error);
      resolve({ success: false, error: `语音播放失败: ${event.error}` });
    };

    utterance.onend = handleEnd;
    utterance.onerror = handleError;

    if (isIOS()) {
      setTimeout(() => {
        if (isCurrentGen() && !promiseResolved) {
          window.speechSynthesis.speak(utterance);
        }
      }, 100);
    } else {
      window.speechSynthesis.speak(utterance);
    }
  });
};

const processQueue = async () => {
  if (isProcessing || taskQueue.length === 0) return;
  
  isProcessing = true;

  const task = taskQueue.shift()!;
  try {
    const result = await executeSpeak(task.text, task.loop, task.rate);
    task.resolve(result);
  } catch (err) {
    task.reject(err instanceof Error ? err : new Error(String(err)));
  } finally {
    isProcessing = false;
    if (taskQueue.length > 0) {
      processQueue();
    }
  }
};

const syncToLocalCache = async (
  text: string,
  blob: Blob,
  engine: 'elevenlabs' | 'minimax',
  settings: ReturnType<typeof storageService.getSettings>
): Promise<void> => {
  const trimmedText = text.trim();
  if (engine === 'elevenlabs') {
    const elVoiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
    const elModelId = getModelIdForEngine(settings.ttsEngine || 'elevenlabs');
    elevenLabsCacheService.put(trimmedText, elVoiceId, elModelId, blob).catch(() => {});
  } else {
    try {
      const { minimaxTtsService } = await import('./minimaxTtsService');
      const mmVoiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();
      minimaxTtsService.setCachedAudio(trimmedText, mmVoiceId, blob).catch(() => {});
    } catch { /* ignore */ }
  }
};

const tryUnifiedCacheFirst = async (
  text: string,
  loop: boolean,
  rate: number,
  settings: ReturnType<typeof storageService.getSettings>,
  engine: TTSEngine
): Promise<SpeakResult | null> => {
  const trimmedText = text.trim();
  if (!trimmedText) return null;

  const elVoiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
  const elModelId = getModelIdForEngine(engine);

  try {
    const elCached = await elevenLabsCacheService.get(trimmedText, elVoiceId, elModelId);
    if (elCached) {
      console.log(`🔊 [缓存] ElevenLabs 本地精确命中 | [语音] ${elVoiceId}`);
      const played = await playCachedBlob(elCached, loop, rate);
      if (played) return { success: true };
    }
  } catch { /* ignore */ }

  try {
    const elFuzzy = await elevenLabsCacheService.findByText(trimmedText);
    if (elFuzzy) {
      console.log(`🔊 [缓存] ElevenLabs 本地模糊命中`);
      const played = await playCachedBlob(elFuzzy, loop, rate);
      if (played) return { success: true };
    }
  } catch { /* ignore */ }

  try {
    const { minimaxTtsService } = await import('./minimaxTtsService');
    const mmVoiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();
    const mmCached = await minimaxTtsService.getCachedAudio(trimmedText, mmVoiceId);
    if (mmCached) {
      console.log(`🔊 [缓存] MiniMax 本地精确命中 | [语音] ${mmVoiceId}`);
      const played = await playCachedBlob(mmCached, loop, rate);
      if (played) return { success: true };
    }
  } catch { /* ignore */ }

  try {
    const { minimaxTtsService } = await import('./minimaxTtsService');
    const mmFuzzy = await minimaxTtsService.findByText(trimmedText);
    if (mmFuzzy) {
      console.log(`🔊 [缓存] MiniMax 本地模糊命中`);
      const played = await playCachedBlob(mmFuzzy, loop, rate);
      if (played) return { success: true };
    }
  } catch { /* ignore */ }

  try {
    // 登记路径：本地 IndexedDB → 云端 sentences 表兜底（公共查询）。查询本身失败时这里不做补救，
    // 由后面的播放守卫负责（守卫会按哈希路径再找一遍）。
    const lookup = await lookupCloudAudioPaths(trimmedText);
    const cloudPathEl = lookup.status === 'found' && isRealAudioPath(lookup.pathEl) ? lookup.pathEl : null;
    const cloudPathMm = lookup.status === 'found' && isRealAudioPath(lookup.pathMm) ? lookup.pathMm : null;

    if (cloudPathEl) {
      try {
        const cloudBlob = await ttsCloudCacheService.downloadByPath(cloudPathEl);
        if (cloudBlob) {
          console.log(`🔊 [缓存] ElevenLabs 云端命中 | [路径] ${cloudPathEl}`);
          syncToLocalCache(trimmedText, cloudBlob, 'elevenlabs', settings);
          const played = await playCachedBlob(cloudBlob, loop, rate);
          if (played) return { success: true };
        }
      } catch { /* ignore */ }
    }
    if (cloudPathMm) {
      try {
        const cloudBlob = await ttsCloudCacheService.downloadByPath(cloudPathMm);
        if (cloudBlob) {
          console.log(`🔊 [缓存] MiniMax 云端命中 | [路径] ${cloudPathMm}`);
          syncToLocalCache(trimmedText, cloudBlob, 'minimax', settings);
          const played = await playCachedBlob(cloudBlob, loop, rate);
          if (played) return { success: true };
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  console.log(`🔊 [缓存] 全部未命中，进入 API 路径`);
  return null;
};

/**
 * 修复 3：播放路径正向确认守卫——全部缓存未命中、即将调 TTS API 前的云端回收。
 *
 * v3.1（第 3、4 项）后的统一不变量：
 *   正向确认存在（元数据在手 + HEAD/Range 探测为 exists） ⇒ 永不生成，返回 blocked
 *   确认不存在（404）                                     ⇒ 清陈旧元数据后放行（合法自愈）
 *   无法确认（元数据缺失 / 探测 unknown）                 ⇒ 放行（fail-open，不制造静音）
 *
 * 取回流程（第 3 项·耐心下载）：10 秒硬预算内最多 3 轮「SDK → 直链」，轮间退避 500ms / 1500ms；
 * 每次请求的超时 = 剩余预算（首轮首个请求，给「慢但在动」的下载留出完成时间）
 *                    或 min(4s, 剩余预算)（其余请求，快速失败后的重试不被单个挂死请求吃光预算）。
 * 预算耗尽即止，总时长严格 ≤ 10s + 存在性探测。
 * 取回全部失败后才进入第 4 项的三态存在性探测。
 *
 * 返回：
 * - { kind: 'blob', blob }    取回云端音频，调用方直接使用、不调 TTS API
 * - { kind: 'blocked' }       云端确认已有音频但当前取不回，调用方不得调 TTS API
 * - { kind: 'allow' }         放行（取不到依据，维持原行为）
 */
type CloudRecoveryResult =
  | { kind: 'blob'; blob: Blob }
  | { kind: 'blocked' }
  | { kind: 'allow' };

/** registered：路径来自 sentences 表登记（404 时清登记）；否则是按哈希推算的路径（404 不清登记） */
type CloudRecoveryCandidate = {
  path: string;
  engine: 'elevenlabs' | 'minimax';
  registered: boolean;
};

/**
 * 登记路径拿不到时的哈希候选：按当前设置的两个引擎音色各推算一条（与上传路径同一算法）。
 * 同音色、同模型下能直接命中已上传的文件，不依赖 sentences 表的登记。
 */
const buildHashCandidates = async (
  trimmedText: string,
  settings: ReturnType<typeof storageService.getSettings>
): Promise<CloudRecoveryCandidate[]> => {
  const out: CloudRecoveryCandidate[] = [];
  const ttsEngine: TTSEngine = settings.ttsEngine || 'elevenlabs';
  try {
    const elVoice = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
    out.push({
      path: generateHashAudioPath(trimmedText, elVoice, 'elevenlabs', getModelIdForEngine(ttsEngine)),
      engine: 'elevenlabs',
      registered: false,
    });
  } catch { /* ignore */ }
  try {
    // 与本文件其他位置一致：MiniMax 按需加载
    const { minimaxTtsService } = await import('./minimaxTtsService');
    const mmVoice = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();
    out.push({
      path: generateHashAudioPath(trimmedText, mmVoice, 'minimax'),
      engine: 'minimax',
      registered: false,
    });
  } catch { /* ignore */ }
  return out;
};

/** HEAD-blocked 时 speak 返回的 error 文案（页面层按此常量精确识别，不做模糊匹配）；文案单一出处见 ttsGuardMessages */
export { CLOUD_AUDIO_BLOCKED_ERROR, CLOUD_AUDIO_PLAY_FAILED_ERROR } from './ttsGuardMessages';

/** 预取（下载版）单句取回结果，见 fetchCachedAudioOnly */
export type CachedAudioLookupResult = 'hit' | 'no-cloud-audio' | 'download-failed';

/** 耐心下载总预算：朗读链取音频阶段外层竞速为 15s，留 5s 余量 */
const CLOUD_RECOVERY_BUDGET_MS = 10000;
/** 最多 3 轮「SDK → 直链」；轮间退避 500ms / 1500ms（预算不足时提前结束） */
const CLOUD_RECOVERY_BACKOFFS_MS = [500, 1500];
/**
 * 单次请求超时上限（首轮首个请求之后生效）。
 * 渐进而非一律 4s：首个请求拿满剩余预算——「慢但在动」的下载重启只会丢进度，砍断三次等于误拦截；
 * 其后的请求才用 min(本值, 剩余预算)，保证快速失败后的重试不被单个挂死请求吃光预算。
 */
const CLOUD_RECOVERY_ATTEMPT_TIMEOUT_MS = 4000;
/** 第 4 项存在性探测的单次超时（独立于下载预算，在预算耗尽后才执行） */
const CLOUD_EXISTENCE_PROBE_TIMEOUT_MS = 6000;
/**
 * 拦截记忆：HEAD 确认存在并拦截后，同一句在 TTL 内再次进入守卫时直接返回 blocked，
 * 不再重复 6 次下载 + 探测。朗读链每句会连续重试 5 次（取音频 + speak 兜底各进守卫一次），
 * 没有这层记忆，弱网下每句要空转约 1 分钟才跳句。网络恢复（online 事件）立即清空。
 */
const CLOUD_BLOCKED_MEMO_TTL_MS = 30000;
const cloudBlockedMemo = new Map<string, number>();
let cloudBlockedMemoListenerBound = false;

const rememberCloudBlocked = (key: string): void => {
  cloudBlockedMemo.set(key, Date.now() + CLOUD_BLOCKED_MEMO_TTL_MS);
  if (!cloudBlockedMemoListenerBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    cloudBlockedMemoListenerBound = true;
    window.addEventListener('online', () => cloudBlockedMemo.clear());
  }
};

/** 计费引擎才需要「禁止重复生成」；EdgeTTS / Web Speech 不耗额度，拦截它们只会白白制造静音 */
const isBilledTtsEngine = (engine: TTSEngine): boolean =>
  engine === 'elevenlabs' || engine === 'eleven_multilingual_v2' || engine === 'minimax';

const waitMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 带超时的信号：remainingMs ≤ 0 时给一个已中止的信号（请求立即失败，不会发出）。
 * 请求正常结束后立即清定时器——不会在请求成功之后又误触发 abort。
 */
const runWithTimeoutSignal = async <T>(
  remainingMs: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  if (remainingMs <= 0) {
    controller.abort();
    return run(controller.signal);
  }
  const timer = setTimeout(() => controller.abort(), remainingMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

const ALLOW: CloudRecoveryResult = { kind: 'allow' };
const BLOCKED: CloudRecoveryResult = { kind: 'blocked' };

const runCloudRecoveryBeforeApi = async (
  text: string,
  settings: ReturnType<typeof storageService.getSettings>
): Promise<CloudRecoveryResult> => {
  const trimmedText = text.trim();
  if (!trimmedText) return ALLOW;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return ALLOW;
  if (!supabaseService.client) return ALLOW;

  try {
    // 拦截记忆命中：短期内已确认「存在但取不回」，直接拦截
    const memoUntil = cloudBlockedMemo.get(trimmedText);
    if (memoUntil !== undefined) {
      if (memoUntil > Date.now()) {
        console.warn(`🔊 [守卫] 拦截记忆命中（云端已有、短期内取不回），不调 TTS API | [文本] ${trimmedText.slice(0, 30)}`);
        return BLOCKED;
      }
      cloudBlockedMemo.delete(trimmedText);
    }

    // 元数据确认（本地 IndexedDB → 云端 sentences 表兜底直查，公共查询见 cloudAudioPaths）
    const lookup = await lookupCloudAudioPaths(trimmedText);
    const cloudPathEl = lookup.status === 'found' ? lookup.pathEl : null;
    const cloudPathMm = lookup.status === 'found' ? lookup.pathMm : null;

    // 'pending' 为本地占位符，非真实存储路径，不参与回收
    const candidates: CloudRecoveryCandidate[] = [];
    if (isRealAudioPath(cloudPathEl)) candidates.push({ path: cloudPathEl, engine: 'elevenlabs', registered: true });
    if (isRealAudioPath(cloudPathMm)) candidates.push({ path: cloudPathMm, engine: 'minimax', registered: true });

    if (candidates.length === 0) {
      // 登记路径拿不到时，按哈希路径再找一遍（不依赖 sentences 表的登记）：
      // - unconfirmed：查询网络失败。弱网下单次查询失败很常见，不补救的话 10 秒耐心下载整段用不上；
      //   换过音色时也只有登记路径能救回，而登记路径此时查不到。
      // - 云端 / 本地登记为 'pending'：生成后的占位符，文件可能已上传但登记尚未回写。
      const sawPending = cloudPathEl === 'pending' || cloudPathMm === 'pending';
      if (lookup.status === 'unconfirmed' || sawPending) {
        for (const candidate of await buildHashCandidates(trimmedText, settings)) {
          if (!candidates.some(c => c.path === candidate.path)) candidates.push(candidate);
        }
      }
      if (candidates.length === 0) return ALLOW;
    }

    // ── 第 3 项：耐心下载（deadline 驱动，总预算 ≤ 10s）──
    const deadline = Date.now() + CLOUD_RECOVERY_BUDGET_MS;
    const remaining = () => deadline - Date.now();
    // 已有定论的候选：确认孤儿（404，已清元数据）——不再参与后续轮次
    const resolvedOrphan = new Set<string>();
    let budgetExhausted = false;
    let firstRequestTaken = false;
    const attemptTimeout = (): number => {
      if (!firstRequestTaken) {
        firstRequestTaken = true;
        return remaining();
      }
      return Math.min(CLOUD_RECOVERY_ATTEMPT_TIMEOUT_MS, remaining());
    };

    for (let round = 0; round <= CLOUD_RECOVERY_BACKOFFS_MS.length; round++) {
      if (round > 0) {
        const backoff = CLOUD_RECOVERY_BACKOFFS_MS[round - 1];
        if (remaining() <= backoff) { budgetExhausted = true; break; }
        await waitMs(backoff);
      }

        for (const { path, engine, registered } of candidates) {
        if (resolvedOrphan.has(path)) continue;
        if (remaining() <= 0) { budgetExhausted = true; break; }

        const attempt = async (): Promise<{ blob: Blob } | 'notFound' | 'error'> => {
          const sdk = await runWithTimeoutSignal(attemptTimeout(), signal =>
            ttsCloudCacheService.downloadByPathDetailed(path, signal)
          );
          if ('blob' in sdk) return { blob: sdk.blob };
          if ('notFound' in sdk) return 'notFound';

          const directBlob = await runWithTimeoutSignal(attemptTimeout(), signal =>
            ttsCloudCacheService.downloadViaPublicUrl(path, signal)
          );
          if (directBlob) return { blob: directBlob };
          return 'error';
        };

        let outcome: { blob: Blob } | 'notFound' | 'error';
        try {
          outcome = await attempt();
        } catch {
          outcome = 'error';
        }

        if (typeof outcome === 'object') {
          console.log(`🔊 [守卫] 云端回收命中（跳过 TTS API） | [${engine}] | [路径] ${path} | [轮次] ${round + 1}`);
          syncToLocalCache(trimmedText, outcome.blob, engine, settings).catch(() => {});
          return { kind: 'blob', blob: outcome.blob };
        }

        if (outcome === 'notFound') {
          // 404 = 文件确认不存在 = 重生成是合法自愈
          resolvedOrphan.add(path);
          if (registered) {
            // 登记路径 404 = 孤儿登记，清掉陈旧元数据
            console.warn(`🔊 [守卫] 确定孤儿（404），放行生成并清除陈旧元数据 | [路径] ${path}`);
            await ttsCloudCacheService.clearSentenceAudioMetadata(trimmedText, engine).catch(() => {});
          } else {
            // 哈希路径 404 只说明「当前音色下没有」；登记列里可能是别的音色下的有效路径，不能清
            console.warn(`🔊 [守卫] 哈希路径确认不存在，不清登记 | [路径] ${path}`);
          }
        }
        // 'error'（网络）→ 留在候选里，进入下一轮重试
      }

      if (resolvedOrphan.size === candidates.length) return ALLOW;
      if (budgetExhausted) break;
    }

    const pending = candidates.filter(c => !resolvedOrphan.has(c.path));
    if (pending.length === 0) return ALLOW;

    // ── 第 4 项：HEAD-blocked——下载全部失败后做三态存在性探测 ──
    console.warn(`🔊 [守卫] 云端音频耐心下载未成功（预算 ${CLOUD_RECOVERY_BUDGET_MS}ms），进入存在性探测 | [路径] ${pending.map(c => c.path).join(', ')}`);
    for (const { path, engine, registered } of pending) {
      const existence = await runWithTimeoutSignal(CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, signal =>
        ttsCloudCacheService.verifyFileExistsDetailed(path, signal)
      ).catch(() => 'unknown' as const);

      if (existence === 'exists') {
        console.warn(`🔊 [守卫] 存在性探测确认云端已有音频，拦截生成（HEAD-blocked） | [引擎] ${engine} | [路径] ${path}`);
        rememberCloudBlocked(trimmedText);
        return BLOCKED;
      }

      if (existence === 'notFound') {
        if (registered) {
          console.warn(`🔊 [守卫] 探测确认孤儿（不存在），放行生成并清除陈旧元数据 | [路径] ${path}`);
          await ttsCloudCacheService.clearSentenceAudioMetadata(trimmedText, engine).catch(() => {});
        } else {
          console.warn(`🔊 [守卫] 探测确认哈希路径不存在，不清登记 | [路径] ${path}`);
        }
        continue;
      }

      console.warn(`🔊 [守卫] 存在性无法确认（unknown），放行生成（fail-open） | [路径] ${path}`);
      return ALLOW;
    }

    return ALLOW;
  } catch { /* 整体 fail-open */ }

  return ALLOW;
};

/**
 * 同一句的并发守卫合并：朗读链 15s 竞速超时后会叠加一次 speak 兜底，同一句可能同时有两路
 * 进入守卫。共享同一个进行中的 Promise，弱网下请求量减半，结论也必然一致。
 */
const inflightCloudRecovery = new Map<string, Promise<CloudRecoveryResult>>();

const tryCloudRecoveryBeforeApi = (
  text: string,
  settings: ReturnType<typeof storageService.getSettings>
): Promise<CloudRecoveryResult> => {
  const key = text.trim();
  const inflight = inflightCloudRecovery.get(key);
  if (inflight) return inflight;

  const task = runCloudRecoveryBeforeApi(text, settings).finally(() => {
    inflightCloudRecovery.delete(key);
  });
  inflightCloudRecovery.set(key, task);
  return task;
};

export const geminiService = {
  async speak(text: string, loop: boolean = false): Promise<SpeakResult> {
    mediaSessionService.holdAudioFocus();
    mediaSessionService.updateMetadata(text);
    mediaSessionService.setActionHandlers({
      onPause: () => { geminiService.stop(); },
      onStop: () => { geminiService.stop(); },
    });

    const settings = storageService.getSettings();
    const ttsEngine: TTSEngine = settings.ttsEngine || 'elevenlabs';
    const speechRate = settings.speechRate ?? 1;

    const cacheResult = await tryUnifiedCacheFirst(text, loop, speechRate, settings, ttsEngine);
    if (cacheResult) return cacheResult;

    // 修复 3 + v3.1 第 3/4 项：云端回收守卫——
    // 取回云端音频 → 直接播放、不调 API；确认存在但取不回 → 拦截（计费引擎）；无法确认 → 放行
    const recovery = await tryCloudRecoveryBeforeApi(text, settings);
    if (recovery.kind === 'blob') {
      const played = await playCachedBlob(recovery.blob, loop, speechRate);
      if (played) return { success: true };
      // 下载成功 = 云端存在的正向证明。此时调合成接口属于「云端已有仍重新生成」：
      // 音频环境异常（iOS 中断等）下，每次重试都会消耗一次额度，且新生成的音频同样播不出。
      // 免费引擎不拦——拦截它们只会制造静音，与 HEAD-blocked 的计费引擎口径一致。
      if (isBilledTtsEngine(ttsEngine)) {
        console.warn(`🔊 [守卫] 回收音频播放失败，云端已确认存在，不调合成接口 | ${CLOUD_AUDIO_PLAY_FAILED_ERROR}`);
        return { success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR };
      }
      console.warn('🔊 [守卫] 回收音频播放失败，免费引擎转入 API 路径');
    } else if (recovery.kind === 'blocked' && isBilledTtsEngine(ttsEngine)) {
      console.warn(`🔊 [守卫] 拦截生成 | ${CLOUD_AUDIO_BLOCKED_ERROR}`);
      return { success: false, error: CLOUD_AUDIO_BLOCKED_ERROR };
    }

    const tryElevenLabs = async (): Promise<SpeakResult> => {
      const apiKey = await decryptApiKey(settings.elevenLabsApiKey);
      const voiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
      if (!apiKey || !apiKey.trim()) {
        return { success: false, error: '未配置 ElevenLabs API 密钥' };
      }
      try {
        const modelId = getModelIdForEngine(ttsEngine);
        console.log(`🔊 [引擎] ElevenLabs | [模型] ${modelId} | [语音] ${voiceId} | [循环] ${loop} | [语速] ${speechRate}`);
        const result = await elevenLabsService.speak(text, apiKey, voiceId, loop, modelId, speechRate);
        if (result.success) return result;
        console.warn('🔊 ElevenLabs 播放失败:', result.error);
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('🔊 ElevenLabs 出错:', msg);
        return { success: false, error: msg };
      }
    };

    const tryMiniMax = async (): Promise<SpeakResult> => {
      try {
        const { minimaxTtsService } = await import('./minimaxTtsService');
        const apiKey = await decryptApiKey(settings.minimaxApiKey);
        if (!apiKey.trim()) {
          return { success: false, error: '未配置 MiniMax API 密钥' };
        }
        const voiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();
        console.log(`🔊 [引擎] MiniMax | [语音] ${voiceId} | [循环] ${loop} | [语速] ${speechRate}`);
        const result = await minimaxTtsService.speak(text, apiKey, voiceId, loop, speechRate);
        if (result.success) return { success: true };
        console.warn('🔊 MiniMax 播放失败:', result.error);
        return { success: false, error: result.error };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('🔊 MiniMax 出错:', msg);
        return { success: false, error: msg };
      }
    };

    const tryEdgeTts = async (): Promise<SpeakResult> => {
      try {
        const voice = settings.edgeTtsVoiceId || edgeTtsService.getDefaultVoice();
        const rateSSML = edgeTtsService.speechRateToSSML(speechRate);
        console.log(`🔊 [引擎] EdgeTTS | [语音] ${voice} | [循环] ${loop} | [语速] ${rateSSML}`);
        const result = await edgeTtsService.speak(text, voice, rateSSML, loop, speechRate);
        if (result.success) return { success: true };
        console.warn('🔊 EdgeTTS 播放失败:', result.error);
        return { success: false, error: result.error };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('🔊 EdgeTTS 出错:', msg);
        return { success: false, error: msg };
      }
    };

    const tryWebSpeech = async (): Promise<SpeakResult> => {
      const selectedVoice = await selectBestUsVoice();
      console.log(`🔊 [引擎] Web Speech API | [语音] ${selectedVoice?.name || '默认'} | [local] ${selectedVoice?.localService} | [语速] ${speechRate} | [循环] ${loop}`);
      return new Promise((resolve, reject) => {
        taskQueue.push({ text, loop, rate: speechRate, resolve, reject });
        processQueue();
      });
    };

    if (ttsEngine === 'elevenlabs' || ttsEngine === 'eleven_multilingual_v2') {
      const result = await tryElevenLabs();
      if (result.success) return result;
      console.error(`🔊 [ElevenLabs] 调用失败: ${result.error}`);
      return { success: false, error: result.error || 'ElevenLabs 生成失败，不降级' };
    }

    if (ttsEngine === 'minimax') {
      const result = await tryMiniMax();
      if (result.success) return result;
      return { success: false, error: 'MiniMax 生成失败，不降级' };
    }

    if (ttsEngine === 'edgeTts') {
      const result = await tryEdgeTts();
      if (result.success) return result;
      return { success: false, error: 'EdgeTTS 生成失败，不降级' };
    }

    if (ttsEngine === 'webSpeech') {
      return tryWebSpeech();
    }

    return tryWebSpeech();
  },

  stop(): void {
    speakGeneration++;
    cachedAudioGeneration++;
    loopActiveFlag = false;
    elevenLabsService.stop();
    edgeTtsService.stop();
    import('./minimaxTtsService').then(({ minimaxTtsService }) => minimaxTtsService.stop()).catch(() => {});
    window.speechSynthesis.cancel();
    currentUtterance = null;
    taskQueue = [];
    isProcessing = false;
    if (cachedAudioElement) {
      cachedAudioElement.pause();
      cachedAudioElement.removeAttribute('src');
      cachedAudioElement.load();
      cachedAudioElement = null;
    }
    revokeCachedAudioUrl();
    mediaSessionService.stopAll();
  },

  /**
   * 轻量停止：仅停止正在进行的语音合成/播放，不清理 MediaSession 和 silenceAudio 保活。
   * 用于播放循环中的错误恢复，避免打断后台音频保活。
   */
  stopLight(): void {
    speakGeneration++;
    cachedAudioGeneration++;
    loopActiveFlag = false;
    elevenLabsService.stop();
    edgeTtsService.stop();
    import('./minimaxTtsService').then(({ minimaxTtsService }) => minimaxTtsService.stop()).catch(() => {});
    window.speechSynthesis.cancel();
    currentUtterance = null;
    taskQueue = [];
    isProcessing = false;
    if (cachedAudioElement) {
      cachedAudioElement.pause();
      cachedAudioElement.removeAttribute('src');
      cachedAudioElement.load();
      cachedAudioElement = null;
    }
    revokeCachedAudioUrl();
  },

  setPlaybackRate(rate: number): void {
    const clampedRate = Math.max(0.1, Math.min(10, rate));
    currentWebSpeechRate = clampedRate;
    elevenLabsService.setPlaybackRate(clampedRate);
    edgeTtsService.setPlaybackRate(clampedRate);
    import('./minimaxTtsService').then(({ minimaxTtsService }) => minimaxTtsService.setPlaybackRate(clampedRate)).catch(() => {});
    if (currentUtterance) {
      currentUtterance.rate = clampedRate;
      currentUtterance.pitch = getPitchForRate(clampedRate);
    }
    if (cachedAudioElement) {
      cachedAudioElement.playbackRate = clampedRate;
    }
  },

  getAvailableVoices: getVoices,

  getSelectedVoice: selectBestUsVoice,

  getCurrentEngineInfo(): { engine: string; voiceName: string; isLocal: boolean } {
    const settings = storageService.getSettings();
    const ttsEngine: TTSEngine = settings.ttsEngine || 'elevenlabs';
    if (ttsEngine === 'elevenlabs' || ttsEngine === 'eleven_multilingual_v2') {
      const voiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
      const apiKey = settings.elevenLabsApiKey;
      // 检查加密或明文 API Key 是否存在
      const hasKey = apiKey && (apiKey.startsWith('aes:') || apiKey.trim());
      if (!hasKey) {
        return { engine: ttsEngine === 'eleven_multilingual_v2' ? 'ElevenLabs Multilingual V2 (未配置)' : 'ElevenLabs (未配置)', voiceName: '未配置', isLocal: false };
      }
      const popularVoice = elevenLabsService.getPopularVoices().find(v => v.voice_id === voiceId);
      return { engine: ttsEngine === 'eleven_multilingual_v2' ? 'ElevenLabs Multilingual V2' : 'ElevenLabs', voiceName: popularVoice?.name || voiceId, isLocal: false };
    }
    if (ttsEngine === 'minimax') {
      const voiceId = settings.minimaxVoiceId || 'English_expressive_narrator';
      const miniKey = settings.minimaxApiKey;
      const hasKey = miniKey && (miniKey.startsWith('aes:') || miniKey.trim());
      if (!hasKey) {
        return { engine: 'MiniMax (未配置)', voiceName: '未配置', isLocal: false };
      }
      return { engine: 'MiniMax (直连)', voiceName: voiceId, isLocal: false };
    }
    if (ttsEngine === 'edgeTts') {
      const voice = settings.edgeTtsVoiceId || edgeTtsService.getDefaultVoice();
      const edgeVoice = edgeTtsService.getVoices().find(v => v.shortName === voice);
      return { engine: 'EdgeTTS', voiceName: edgeVoice?.friendlyName || voice, isLocal: false };
    }
    return { engine: 'Web Speech API', voiceName: settings.webSpeechVoice || '自动选择', isLocal: true };
  },

  async suggestSentences(topic: string): Promise<{ english: string; chinese: string }[]> {
    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        console.warn('句子推荐超时，返回默认结果');
        resolve(LOCAL_SENTENCE_BANK.slice(0, 3).map(({ english, chinese }) => ({ english, chinese })));
      }, SUGGEST_TIMEOUT);

      try {
        const keyword = (topic || '').toLowerCase().trim();
        
        let results = LOCAL_SENTENCE_BANK.filter(item => 
          item.tags.some(tag => tag.includes(keyword)) ||
          item.english.toLowerCase().includes(keyword) ||
          item.chinese.includes(keyword)
        );

        if (results.length === 0) {
          results = [...LOCAL_SENTENCE_BANK].sort(() => 0.5 - Math.random());
        }

        clearTimeout(timeoutId);
        resolve(results.slice(0, 3).map(({ english, chinese }) => ({ english, chinese })));
      } catch (err) {
        clearTimeout(timeoutId);
        resolve(LOCAL_SENTENCE_BANK.slice(0, 3).map(({ english, chinese }) => ({ english, chinese })));
      }
    });
  },

  async fetchAudioBlob(text: string): Promise<Blob | null> {
    if (!text || !text.trim()) return null;

    const settings = storageService.getSettings();
    const ttsEngine: TTSEngine = settings.ttsEngine || 'elevenlabs';
    const trimmedText = text.trim();

    // 第一阶段：精确匹配并行（IndexedDB 读取，几乎无网络开销）
    try {
      const elVoiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
      const elModelId = getModelIdForEngine(ttsEngine);
      const { minimaxTtsService } = await import('./minimaxTtsService');
      const mmVoiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();

      const [elExact, mmExact] = await Promise.all([
        elevenLabsCacheService.get(trimmedText, elVoiceId, elModelId).catch(() => null),
        minimaxTtsService.getCachedAudio(trimmedText, mmVoiceId).catch(() => null),
      ]);
      if (elExact) { console.log(`🔊 [fetchBlob] ElevenLabs 本地精确命中`); return elExact; }
      if (mmExact) { console.log(`🔊 [fetchBlob] MiniMax 本地精确命中`); return mmExact; }
    } catch { /* ignore */ }

    // 第二阶段：模糊匹配 + 云端并行
    try {
      const { minimaxTtsService } = await import('./minimaxTtsService');

      const [elFuzzy, mmFuzzy] = await Promise.all([
        elevenLabsCacheService.findByText(trimmedText).catch(() => null),
        minimaxTtsService.findByText(trimmedText).catch(() => null),
      ]);
      if (elFuzzy) { console.log(`🔊 [fetchBlob] ElevenLabs 本地模糊命中`); return elFuzzy; }
      if (mmFuzzy) { console.log(`🔊 [fetchBlob] MiniMax 本地模糊命中`); return mmFuzzy; }

      // 登记路径：本地 IndexedDB → 云端 sentences 表兜底（公共查询）。
      // 这里是 tryUnifiedCacheFirst 之后的第二次按路径下载；查询失败或登记为 'pending' 的补救
      // 由下面的播放守卫完成（守卫会按哈希路径再找一遍）。
      const lookup = await lookupCloudAudioPaths(trimmedText);
      const cloudPathEl = lookup.status === 'found' && isRealAudioPath(lookup.pathEl) ? lookup.pathEl : null;
      const cloudPathMm = lookup.status === 'found' && isRealAudioPath(lookup.pathMm) ? lookup.pathMm : null;

      if (cloudPathEl) {
        try {
          const cloudBlob = await ttsCloudCacheService.downloadByPath(cloudPathEl);
          if (cloudBlob) {
            console.log(`🔊 [fetchBlob] ElevenLabs 云端命中 | [路径] ${cloudPathEl}`);
            syncToLocalCache(trimmedText, cloudBlob, 'elevenlabs', settings).catch(() => {});
            return cloudBlob;
          }
        } catch { /* ignore */ }
      }
      if (cloudPathMm) {
        try {
          const cloudBlob = await ttsCloudCacheService.downloadByPath(cloudPathMm);
          if (cloudBlob) {
            console.log(`🔊 [fetchBlob] MiniMax 云端命中 | [路径] ${cloudPathMm}`);
            syncToLocalCache(trimmedText, cloudBlob, 'minimax', settings).catch(() => {});
            return cloudBlob;
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }

    // 修复 3 + v3.1 第 3/4 项：云端回收守卫——取回则跳过 TTS API；
    // 确认云端已有但取不回 → 返回 null（不调 API）；无法确认 → 放行
    const recovery = await tryCloudRecoveryBeforeApi(trimmedText, settings);
    if (recovery.kind === 'blob') {
      console.log(`🔊 [fetchBlob] 守卫回收命中，跳过 TTS API`);
      return recovery.blob;
    }
    if (recovery.kind === 'blocked' && isBilledTtsEngine(ttsEngine)) {
      console.warn(`🔊 [fetchBlob] 守卫拦截生成 | ${CLOUD_AUDIO_BLOCKED_ERROR}`);
      return null;
    }

    if (ttsEngine === 'minimax') {
      try {
        const { minimaxTtsService } = await import('./minimaxTtsService');
        const apiKey = await decryptApiKey(settings.minimaxApiKey);
        if (!apiKey.trim()) return null;
        const voiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();
        console.log(`🔊 [fetchBlob] MiniMax | [语音] ${voiceId}`);
        return await minimaxTtsService.fetchAudioBlob(text, apiKey, voiceId);
      } catch (err) {
        console.warn('🔊 [fetchBlob] MiniMax 失败:', err instanceof Error ? err.message : String(err));
        return null;
      }
    }

    if (ttsEngine === 'elevenlabs' || ttsEngine === 'eleven_multilingual_v2') {
      const apiKey = await decryptApiKey(settings.elevenLabsApiKey);
      const voiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
      if (!apiKey || !apiKey.trim()) return null;
      try {
        console.log(`🔊 [fetchBlob] ElevenLabs | [语音] ${voiceId}`);
        return await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId, getModelIdForEngine(ttsEngine));
      } catch (err) {
        console.warn('🔊 [fetchBlob] ElevenLabs 失败:', err instanceof Error ? err.message : String(err));
        return null;
      }
    }

    if (ttsEngine === 'edgeTts') {
      try {
        const voice = settings.edgeTtsVoiceId || edgeTtsService.getDefaultVoice();
        const speechRate = settings.speechRate ?? 1;
        const rateSSML = edgeTtsService.speechRateToSSML(speechRate);
        console.log(`🔊 [fetchBlob] EdgeTTS | [语音] ${voice}`);
        return await edgeTtsService.fetchAudioBlob(text, voice, rateSSML);
      } catch (err) {
        console.warn('🔊 [fetchBlob] EdgeTTS 失败:', err instanceof Error ? err.message : String(err));
        return null;
      }
    }

    return null;
  },

  /**
   * v3.1 第 1 项（预缓存·下载版）：只走「本地缓存 + 云端回收」链路取音频，**绝不调 TTS API**。
   *
   * 为什么不能直接拿 fetchAudioBlob 做预取：它在本地与云端都没有时会直接调 TTS API 合成并上传，
   * 用它预取等于「预生成」——没请求过的句子批量消耗额度。本方法没有 API 分发分支，从结构上杜绝。
   *
   * 返回值是给预取调度器看的：
   * - 'hit'               本地已有，或已从云端取回并落本地缓存（终态）
   * - 'no-cloud-audio'    本地与云端都没有登记音频（终态，不再重试；播放时按正常流程生成）
   * - 'download-failed'   有登记但没取回（网络）——下次触发再试
   *
   * @param options.signal 预取超时 / 取消信号；中止只会让本次取回落空，不产生任何副作用
   */
  async fetchCachedAudioOnly(text: string, options?: { signal?: AbortSignal }): Promise<CachedAudioLookupResult> {
    if (!text || !text.trim()) return 'no-cloud-audio';
    const signal = options?.signal;

    const settings = storageService.getSettings();
    const ttsEngine: TTSEngine = settings.ttsEngine || 'elevenlabs';
    const trimmedText = text.trim();

    // 第一阶段：本地精确匹配（与 fetchAudioBlob 同序，IndexedDB 读取，无网络）
    try {
      const elVoiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
      const elModelId = getModelIdForEngine(ttsEngine);
      const { minimaxTtsService } = await import('./minimaxTtsService');
      const mmVoiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();

      const [elExact, mmExact] = await Promise.all([
        elevenLabsCacheService.get(trimmedText, elVoiceId, elModelId).catch(() => null),
        minimaxTtsService.getCachedAudio(trimmedText, mmVoiceId).catch(() => null),
      ]);
      if (elExact || mmExact) return 'hit';
    } catch { /* ignore */ }

    // 第二阶段：本地模糊匹配（播放链同样认它为本地命中）
    try {
      const { minimaxTtsService } = await import('./minimaxTtsService');
      const [elFuzzy, mmFuzzy] = await Promise.all([
        elevenLabsCacheService.findByText(trimmedText).catch(() => null),
        minimaxTtsService.findByText(trimmedText).catch(() => null),
      ]);
      if (elFuzzy || mmFuzzy) return 'hit';
    } catch { /* ignore */ }

    // 第三阶段：云端登记路径（本地 IndexedDB → 云端 sentences 表兜底，公共查询）
    let lookup: Awaited<ReturnType<typeof lookupCloudAudioPaths>>;
    try {
      lookup = await lookupCloudAudioPaths(trimmedText);
    } catch {
      // 查询本身抛异常 = 无法判断，交给下一次触发
      return 'download-failed';
    }
    // 查询网络失败（Supabase 返回 error 而不抛异常）：无法确认 ≠ 云端没有。
    // 报成 no-cloud-audio 会让预取服务把这句标为已处理并清零连续失败计数。
    if (lookup.status === 'unconfirmed') return 'download-failed';

    const cloudPathEl = lookup.status === 'found' ? lookup.pathEl : null;
    const cloudPathMm = lookup.status === 'found' ? lookup.pathMm : null;
    const candidates: Array<{ path: string; engine: 'elevenlabs' | 'minimax' }> = [];
    if (isRealAudioPath(cloudPathEl)) candidates.push({ path: cloudPathEl, engine: 'elevenlabs' });
    if (isRealAudioPath(cloudPathMm)) candidates.push({ path: cloudPathMm, engine: 'minimax' });

    if (candidates.length === 0) return 'no-cloud-audio';
    if (!supabaseService.client) return 'download-failed';

    // 第四阶段：下载并落本地缓存。全部失败也只返回 download-failed，不进入任何 API 分支
    let sawNetworkError = false;
    for (const { path, engine } of candidates) {
      const result = await ttsCloudCacheService.downloadByPathDetailed(path, signal);
      if ('blob' in result) {
        console.log(`🔊 [预取] 云端音频已落本地缓存 | [${engine}] | [路径] ${path}`);
        syncToLocalCache(trimmedText, result.blob, engine, settings).catch(() => {});
        return 'hit';
      }
      if ('error' in result) sawNetworkError = true;
    }

    return sawNetworkError ? 'download-failed' : 'no-cloud-audio';
  },

  startSpeechSynthesisKeepAlive(): void {
    if (speechSynthesisKeepAliveTimer) return;
    if (!isIOS()) return;
    if (!('speechSynthesis' in window)) return;

    console.log('🔊 [speechSynthesis] 启动 iOS 保活定时器');
    speechSynthesisKeepAliveTimer = setInterval(() => {
      if (window.speechSynthesis.speaking) {
        window.speechSynthesis.resume();
      }
    }, 10000);
  },

  stopSpeechSynthesisKeepAlive(): void {
    if (speechSynthesisKeepAliveTimer) {
      clearInterval(speechSynthesisKeepAliveTimer);
      speechSynthesisKeepAliveTimer = null;
      console.log('🔊 [speechSynthesis] 停止 iOS 保活定时器');
    }
  },
};

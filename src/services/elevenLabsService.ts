/**
 * ElevenLabs TTS Service
 *
 * 特点：
 * - 高质量自然语音，接近真人发音
 * - 需要API密钥（免费套餐每月有配额）
 * - 前端直接调用REST API，无需后端
 * - 自动降级：API调用失败时回退到其他引擎
 * - 音频缓存：相同文本+语音只调用一次API，后续从本地缓存播放
 *
 * iOS Safari 兼容性：
 * - iOS 要求音频播放必须由用户手势触发
 * - 使用 Audio 元素 + Blob URL 播放，兼容 iOS Safari
 * - 增加 iOS 专用延迟和重试机制
 * - 网络状态检测增强：navigator.onLine + 实际连通性检测
 *
 * API文档：https://elevenlabs.io/docs/eleven-api/quickstart
 */

import { elevenLabsCacheService } from './elevenLabsCacheService';
import { ttsCloudCacheService } from './ttsCloudCacheService';
import { CLOUD_AUDIO_PLAY_FAILED_ERROR } from './ttsGuardMessages';
import type { HashCandidateOpts } from './ttsHashCandidates';
import { BODY_READ_TIMEOUT_MS, CLOUD_DOWNLOAD_TIMEOUT_MS, createPhasedTimeout, runWithTimeoutSignal } from './ttsTimeout';
import { DEFAULT_VOICES, RECOMMENDED_VOICE_IDS } from './elevenLabsVoices';
import { rememberAccountElevenLabsVoices } from './ttsVoiceHistory';

export interface ElevenLabsVoice {
  voice_id: string;
  name: string;
  labels?: Record<string, string>;
  preview_url?: string;
}

export interface SpeakResult {
  success: boolean;
  error?: string;
  fromCache?: boolean;
}

export type NetworkQuality = 'good' | 'medium' | 'weak' | 'offline' | 'unknown';

interface NetworkQualitySnapshot {
  quality: NetworkQuality;
  latency: number;
  timestamp: number;
}

const API_BASE = 'https://api.elevenlabs.io';
const DEFAULT_MODEL = 'eleven_v3';
export const ELEVEN_MULTILINGUAL_V2_MODEL = 'eleven_multilingual_v2';
/** Eleven v4：官方当前旗舰（90+ 语言、单请求 100,000 字符、$0.08/1K 字符） */
export const ELEVEN_V4_MODEL = 'eleven_v4';

/**
 * 引擎 → ElevenLabs model_id 的唯一映射。
 * 未登记的取值（含旧存档里的脏值、其它引擎）一律回退 DEFAULT_MODEL(eleven_v3)，
 * 绝不静默切到新模型 —— 换模型会换缓存文件，必须由用户显式选择。
 */
const ENGINE_MODEL_MAP: Record<string, string | undefined> = {
  eleven_multilingual_v2: ELEVEN_MULTILINGUAL_V2_MODEL,
  eleven_v4: ELEVEN_V4_MODEL,
};

/** 根据设置中的 TTS 引擎返回 ElevenLabs model_id */
export const getModelIdForEngine = (engine: string): string => ENGINE_MODEL_MAP[engine] ?? DEFAULT_MODEL;

/**
 * 所有可能生成过 ElevenLabs 录音的 model_id（ getModelIdForEngine 的全部取值）。
 * 缓存键与云端路径都带模型编号：查不到登记、改按路径找旧录音时，必须把每个模型的路径都找一遍，
 * 否则换了模型（如 v3 → v4）就找不到旧录音。将来新增模型时在此登记。
 */
export const EL_MODEL_VARIANTS: readonly string[] = [
  DEFAULT_MODEL,
  ELEVEN_MULTILINGUAL_V2_MODEL,
  ELEVEN_V4_MODEL,
];

/** 是否为 ElevenLabs 系引擎（v3 / multilingual_v2 / v4 共用密钥、音色列表与云端缓存前缀） */
export const isElevenLabsEngine = (engine: string): boolean =>
  engine === 'elevenlabs' || engine === 'eleven_multilingual_v2' || engine === 'eleven_v4';

/** ElevenLabs 系引擎的显示名 */
export const getElevenLabsEngineLabel = (engine: string): string => {
  if (engine === 'eleven_multilingual_v2') return 'ElevenLabs Multilingual V2';
  if (engine === 'eleven_v4') return 'ElevenLabs v4';
  return 'ElevenLabs';
};
export const DEFAULT_OUTPUT_FORMAT = 'mp3_44100_128';
/** 官方 API 参考把 output_format 列为查询参数（请求体字段表里没有它），所以拼在 URL 上 */
export const buildSynthesisUrl = (voiceId: string): string =>
  `${API_BASE}/v1/text-to-speech/${voiceId}?output_format=${DEFAULT_OUTPUT_FORMAT}`;
const BASE_SPEAK_TIMEOUT = 20000;
const VOICES_CACHE_TTL = 30 * 60 * 1000;
const VALIDATE_TIMEOUT = 15000;
const VALIDATE_CACHE_TTL = 5 * 60 * 1000;
const API_KEY_PATTERN = /^sk_[a-f0-9]{40,}$/i;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY = 1000;
const IOS_PLAYBACK_RETRIES = 3;
const IOS_PLAYBACK_DELAY = 200;
const WEAK_NETWORK_LATENCY_THRESHOLD = 2000;

const MEDIUM_NETWORK_LATENCY_THRESHOLD = 800;
const CONNECTIVITY_CHECK_INTERVAL = 30000;

let currentAudioElement: HTMLAudioElement | null = null;
let activePlaybackAudio: HTMLAudioElement | null = null;
let voicesCache: { voices: ElevenLabsVoice[]; timestamp: number } | null = null;
let validationCache: { key: string; modelId: string; valid: boolean; timestamp: number } | null = null;
let audioGeneration = 0;
let activeLoopUrls: string[] = [];

let networkOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
let lastConnectivityCheck = 0;
let connectivityCheckResult: boolean | null = null;
let lastNetworkQuality: NetworkQualitySnapshot | null = null;
const activeSpeakRequests = new Map<string, Promise<SpeakResult>>();

const isIOS = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
};

const updateNetworkStatus = (online: boolean) => {
  networkOnline = online;
  console.log(`🔊 [ElevenLabs] 网络状态: ${online ? '在线' : '离线'}`);
};

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => updateNetworkStatus(true));
  window.addEventListener('offline', () => updateNetworkStatus(false));
}

const measureNetworkQuality = async (): Promise<NetworkQualitySnapshot> => {
  if (!navigator.onLine) {
    lastNetworkQuality = { quality: 'offline', latency: Infinity, timestamp: Date.now() };
    return lastNetworkQuality;
  }

  const now = Date.now();
  if (lastNetworkQuality && now - lastNetworkQuality.timestamp < CONNECTIVITY_CHECK_INTERVAL / 2) {
    return lastNetworkQuality;
  }

  try {
    const start = performance.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);

    await fetch(`${API_BASE}/v1/voices`, {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const latency = performance.now() - start;

    let quality: NetworkQuality;
    if (latency < MEDIUM_NETWORK_LATENCY_THRESHOLD) {
      quality = 'good';
    } else if (latency < WEAK_NETWORK_LATENCY_THRESHOLD) {
      quality = 'medium';
    } else {
      quality = 'weak';
    }

    connectivityCheckResult = true;
    lastConnectivityCheck = now;
    lastNetworkQuality = { quality, latency, timestamp: now };

    console.log(`🔊 [ElevenLabs] 网络质量: ${quality} | 延迟: ${Math.round(latency)}ms`);
    return lastNetworkQuality;
  } catch {
    connectivityCheckResult = false;
    lastConnectivityCheck = now;
    lastNetworkQuality = { quality: 'unknown', latency: Infinity, timestamp: now };
    console.log('🔊 [ElevenLabs] 网络探测失败，标记为 unknown，仍将尝试 API 调用');
    return lastNetworkQuality;
  }
};

const checkConnectivity = async (): Promise<boolean> => {
  const snapshot = await measureNetworkQuality();
  return snapshot.quality !== 'offline';
};

const getAdaptiveTimeout = (quality: NetworkQuality): number => {
  switch (quality) {
    case 'good': return BASE_SPEAK_TIMEOUT;
    case 'medium': return BASE_SPEAK_TIMEOUT * 2;
    case 'weak': return BASE_SPEAK_TIMEOUT * 3;
    case 'offline': return BASE_SPEAK_TIMEOUT;
    case 'unknown': return BASE_SPEAK_TIMEOUT;
  }
};

const getAdaptiveRetries = (quality: NetworkQuality): number => {
  switch (quality) {
    case 'good': return MAX_RETRIES;
    case 'medium': return MAX_RETRIES + 1;
    case 'weak': return MAX_RETRIES + 2;
    case 'offline': return 0;
    case 'unknown': return MAX_RETRIES;
  }
};

/** POPULAR_VOICES — 从 elevenLabsVoices.ts 派生为 ElevenLabsVoice 格式 */
const POPULAR_VOICES: ElevenLabsVoice[] = DEFAULT_VOICES.map(v => ({
  voice_id: v.voice_id,
  name: v.name,
  labels: { accent: v.accent, gender: v.gender, description: v.description, use_case: v.use_case },
}));

const revokeAllLoopUrls = (): void => {
  for (const url of activeLoopUrls) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
  activeLoopUrls = [];
};

const stopCurrentAudio = (): void => {
  if (activePlaybackAudio) {
    try {
      activePlaybackAudio.pause();
      activePlaybackAudio.removeAttribute('src');
      activePlaybackAudio.load();
    } catch {
      // ignore
    }
    activePlaybackAudio = null;
  }
  if (currentAudioElement) {
    try {
      currentAudioElement.pause();
      currentAudioElement.removeAttribute('src');
      currentAudioElement.load();
    } catch {
      // ignore
    }
    currentAudioElement = null;
  }
  revokeAllLoopUrls();
};

const AUDIO_GAIN = 1.0;

let audioContext: AudioContext | null = null;
let gainNode: GainNode | null = null;
let currentSource: MediaElementAudioSourceNode | null = null;

const getAudioContext = (): { ctx: AudioContext; gain: GainNode } => {
  if (isIOS()) {
    throw new Error('iOS 不使用 AudioContext');
  }
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new AudioContext();
    gainNode = audioContext.createGain();
    gainNode.gain.value = AUDIO_GAIN;
    gainNode.connect(audioContext.destination);
  }
  if (audioContext.state === 'suspended') {
    audioContext.resume();
  }
  return { ctx: audioContext, gain: gainNode! };
};

const disconnectSource = () => {
  if (currentSource) {
    try { currentSource.disconnect(); } catch { /* ignore */ }
    currentSource = null;
  }
};

/**
 * 从合成响应里读出音频。
 * - iPhone / iPad：直接用 arrayBuffer() 读，再按响应头的音频类型拼成 Blob，不走 response.blob()。
 *   拼出来的 Blob 与 response.blob() 读出来的等价，后续的净化、缓存、上传、播放都不用改。
 * - 其他平台：先按 response.blob() 读，抛错才换 arrayBuffer()。
 * 不做「读到空再换读法」：一次响应的内容只能读一次，读过之后再换读法读不出来；
 * 读到空数据交给调用方按原有规则处理。
 * 读数据被中止时原样抛出，由调用方按原有的超时分支处理。
 */
const readAudioResponse = async (response: Response): Promise<Blob> => {
  const readAsBuffer = async (): Promise<Blob> => {
    const buffer = await response.arrayBuffer();
    const contentType = response.headers.get('content-type')?.split(';')[0].trim() || 'audio/mpeg';
    return new Blob([buffer], { type: contentType });
  };

  if (isIOS()) return readAsBuffer();

  try {
    return await response.blob();
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    console.warn(`🔊 [ElevenLabs] response.blob() 读取失败，改用 arrayBuffer(): ${err instanceof Error ? err.message : String(err)}`);
    return readAsBuffer();
  }
};

interface SanitizeTtsResult {
  blob: Blob;
  trimmedMs: number;
  tailRmsDb: number;
}

/**
 * ElevenLabs 音频尾部净化：解码 → 扫描尾部无声区 → 裁剪 + 淡出 → 重封装 16-bit PCM WAV
 *
 * 解决两类尾部杂音：
 * 1. eleven_v3 偶发坏生成导致的尾部毛刺/失真；
 * 2. MP3 在非零振幅处截断产生的尾部 click。
 *
 * 算法：
 * 1. decodeAudioData 解码（浏览器先正确解码 MP3，避免手工包装 PCM 的采样率/声道假设问题）
 * 2. 从尾部向前扫描最后一个 > -45dB RMS（10ms 窗）的有声点
 * 3. 截到 有声点 + 120ms 静音垫
 * 4. 末尾 40ms 线性淡出（消除截断瞬态）
 * 5. 重封装 16-bit PCM WAV（playAudioBlob 通过 blob.type 透传，audio/wav 无需改播放代码）
 *
 * 解码失败时原样返回，保底不破坏播放。
 */
const sanitizeTtsBlob = async (blob: Blob): Promise<SanitizeTtsResult> => {
  let ctx: AudioContext | null = null;
  try {
    if (typeof window === 'undefined') {
      return { blob, trimmedMs: 0, tailRmsDb: 0 };
    }
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) {
      return { blob, trimmedMs: 0, tailRmsDb: 0 };
    }

    ctx = new AudioCtx();
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());

    const sampleRate = audio.sampleRate;
    const channelCount = audio.numberOfChannels;
    const length = audio.length;

    // 1. 从尾部向前扫描最后一个有声点（10ms 窗，RMS 阈值 -45dB ≈ 0.0056）
    const win = Math.max(1, Math.floor(sampleRate * 0.01));
    const ch0 = audio.getChannelData(0);
    let lastSpeech = -1;
    for (let end = length; end > 0; end -= win) {
      const start = Math.max(0, end - win);
      let sum = 0;
      for (let i = start; i < end; i++) sum += ch0[i] * ch0[i];
      const rms = Math.sqrt(sum / (end - start));
      if (rms > 0.0056) {
        lastSpeech = end;
        break;
      }
    }

    // 2. 截到有声点 + 120ms 静音垫（未找到有声点则全保留）
    let cut = length;
    if (lastSpeech >= 0) {
      cut = Math.min(length, lastSpeech + Math.floor(sampleRate * 0.12));
    }

    // 3. 末尾 40ms 线性淡出（消除截断瞬态）
    const fade = Math.max(0, Math.floor(sampleRate * 0.04));
    const fadeStart = Math.max(0, cut - fade);
    for (let c = 0; c < channelCount; c++) {
      const data = audio.getChannelData(c);
      for (let i = 0; i < fade && fadeStart + i < cut; i++) {
        data[fadeStart + i] *= 1 - i / fade;
      }
    }

    // 4. 计算被裁剪尾部 RMS(dB) 供日志观察坏生成率
    let tailRmsDb = -120;
    if (cut < length) {
      let tailSum = 0;
      for (let i = cut; i < length; i++) tailSum += ch0[i] * ch0[i];
      const tailRms = Math.sqrt(tailSum / (length - cut));
      if (tailRms > 0) tailRmsDb = Math.round(20 * Math.log10(tailRms));
    }

    // 5. 重封装 16-bit PCM WAV
    const bytesPerSample = 2;
    const dataSize = cut * channelCount * bytesPerSample;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeString = (offset: number, value: string) => {
      for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);                     // PCM fmt chunk 大小
    view.setUint16(20, 1, true);                      // 编码格式 = PCM
    view.setUint16(22, channelCount, true);           // 声道数
    view.setUint32(24, sampleRate, true);             // 采样率
    view.setUint32(28, sampleRate * channelCount * bytesPerSample, true); // 字节率
    view.setUint16(32, channelCount * bytesPerSample, true);             // 块对齐
    view.setUint16(34, bytesPerSample * 8, true);     // 位深
    writeString(36, 'data');
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (let i = 0; i < cut; i++) {
      for (let c = 0; c < channelCount; c++) {
        const sample = Math.max(-1, Math.min(1, audio.getChannelData(c)[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        offset += 2;
      }
    }

    const trimmedMs = (length - cut) / sampleRate * 1000;
    const wavBlob = new Blob([buffer], { type: 'audio/wav' });

    console.log(`🔊 [ElevenLabs] 尾部净化 | [裁剪] ${trimmedMs.toFixed(1)}ms | [尾RMS] ${tailRmsDb}dB | [声道] ${channelCount} | [原始] ${blob.type || 'unknown'} → [输出] audio/wav`);
    return { blob: wavBlob, trimmedMs, tailRmsDb };
  } catch (err) {
    console.warn('🔊 [ElevenLabs] 尾部净化失败，原样返回:', err instanceof Error ? err.message : String(err));
    return { blob, trimmedMs: 0, tailRmsDb: 0 };
  } finally {
    if (ctx && ctx.state !== 'closed') {
      try { ctx.close(); } catch { /* ignore */ }
    }
  }
};

const playAudioBlob = async (audioBlob: Blob, loop: boolean = false, rate: number = 1): Promise<void> => {
  const gen = ++audioGeneration;
  const isCurrentGen = () => gen === audioGeneration;
  const ios = isIOS();

  console.log(`🔊 [ElevenLabs] playAudioBlob 开始 | [iOS] ${ios} | [Blob大小] ${audioBlob.size} | [Blob类型] ${audioBlob.type} | [循环] ${loop} | [语速] ${rate} | [代数] ${gen}`);

  stopCurrentAudio();
  disconnectSource();

  if (!audioBlob || audioBlob.size === 0) {
    throw new Error('音频数据为空');
  }

  const mimeType = audioBlob.type || 'audio/mpeg';
  console.log(`🔊 [ElevenLabs] MIME类型 | [iOS] ${ios} | [类型] ${audioBlob.type} | [最终] ${mimeType}`);

  const url = URL.createObjectURL(audioBlob);
  console.log(`🔊 [ElevenLabs] Blob URL 已创建 | [iOS] ${ios} | [url] blob:...`);
  const audio = new Audio();
  audio.preload = 'auto';
  audio.loop = loop;
  audio.playbackRate = rate;
  if (!ios) {
    audio.crossOrigin = 'anonymous';
  }
  console.log(`🔊 [ElevenLabs] Audio元素创建 | [iOS] ${ios} | [crossOrigin] ${ios ? '未设置' : 'anonymous'} | [src] blob:...`);
  currentAudioElement = audio;

  let sourceConnected = false;

  const connectToGain = () => {
    if (sourceConnected) return;
    if (isIOS()) {
      console.log(`🔊 [ElevenLabs] connectToGain 跳过 (iOS)`);
      sourceConnected = true;
      return;
    }
    try {
      const { gain } = getAudioContext();
      const source = getAudioContext().ctx.createMediaElementSource(audio);
      source.connect(gain);
      currentSource = source;
      sourceConnected = true;
      console.log(`🔊 [ElevenLabs] connectToGain 成功 | [AudioContext状态] ${getAudioContext().ctx.state}`);
    } catch (e) {
      console.warn('🔊 [ElevenLabs] Web Audio 增益连接失败，使用原始音量:', e);
    }
  };

  const cleanup = () => {
    console.log(`🔊 [ElevenLabs] cleanup | [iOS] ${ios} | [代数] ${gen} | [loop] ${loop}`);
    if (currentAudioElement === audio) {
      currentAudioElement = null;
    }
    if (activePlaybackAudio === audio) {
      activePlaybackAudio = null;
    }
    if (loop) {
      const idx = activeLoopUrls.indexOf(url);
      if (idx >= 0) activeLoopUrls.splice(idx, 1);
    }
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let playbackRetryCount = 0;

    const doReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const doResolve = () => {
      if (settled) return;
      settled = true;
      if (loop && audio && !audio.paused) {
        activePlaybackAudio = audio;
        if (currentAudioElement === audio) {
          currentAudioElement = null;
        }
        if (!activeLoopUrls.includes(url)) {
          activeLoopUrls.push(url);
        }
      } else {
        cleanup();
      }
      resolve();
    };

    const attemptPlay = () => {
      if (!isCurrentGen() || settled) return;

      console.log(`🔊 [ElevenLabs] audio.play() 调用 | [iOS] ${ios} | [readyState] ${audio.readyState} | [paused] ${audio.paused} | [currentSrc] ${audio.currentSrc ? 'blob:...' : 'empty'}`);

      audio.play().then(() => {
        console.log(`🔊 [ElevenLabs] audio.play() 成功 | [iOS] ${ios}`);
        if (!loop) return;
        if (settled) return;
        doResolve();
      }).catch((playErr: DOMException) => {
        if (!isCurrentGen() || settled) return;

        console.warn(`🔊 [ElevenLabs] audio.play() 失败 | [iOS] ${ios} | [错误名] ${playErr.name} | [错误信息] ${playErr.message}`);

        if (playErr.name === 'NotAllowedError') {
          if (isIOS() && playbackRetryCount < IOS_PLAYBACK_RETRIES) {
            playbackRetryCount++;
            console.warn(`🔊 [ElevenLabs] iOS 播放被阻止，第 ${playbackRetryCount}/${IOS_PLAYBACK_RETRIES} 次重试...`);
            setTimeout(attemptPlay, IOS_PLAYBACK_DELAY * playbackRetryCount);
            return;
          }
          doReject(new Error('请先点击页面后重试（浏览器安全策略）'));
          return;
        }

        if (playErr.name === 'AbortError') {
          if (isIOS() && playbackRetryCount < IOS_PLAYBACK_RETRIES) {
            playbackRetryCount++;
            console.warn(`🔊 [ElevenLabs] iOS 播放中断，第 ${playbackRetryCount}/${IOS_PLAYBACK_RETRIES} 次重试...`);
            setTimeout(attemptPlay, IOS_PLAYBACK_DELAY * playbackRetryCount);
            return;
          }
          doReject(new Error('播放被中断'));
          return;
        }

        doReject(new Error(`播放失败: ${playErr.message || playErr.name}`));
      });
    };

    audio.oncanplay = () => {
      if (!isCurrentGen() || settled) return;
      console.log(`🔊 [ElevenLabs] oncanplay 触发 | [iOS] ${ios} | [readyState] ${audio.readyState} | [duration] ${audio.duration}`);
      connectToGain();
      attemptPlay();
    };

    audio.onloadeddata = () => {
      if (!isCurrentGen() || settled) return;
      console.log(`🔊 [ElevenLabs] onloadeddata 触发 | [iOS] ${ios} | [readyState] ${audio.readyState} | [duration] ${audio.duration}`);
      // iOS 不再延迟播放，由 oncanplay 统一处理以紧跟 User Gesture 上下文
      if (!isIOS()) {
        connectToGain();
        attemptPlay();
      }
    };

    if (!loop) {
      audio.onended = () => {
        if (!isCurrentGen()) return;
        console.log(`🔊 [ElevenLabs] onended 触发 | [iOS] ${ios} | [代数] ${gen}`);
        doResolve();
      };
    }

    audio.onerror = () => {
      if (!isCurrentGen() || settled) return;

      const mediaError = audio.error;
      let errorMsg = '音频解码失败';

      if (mediaError) {
        switch (mediaError.code) {
          case MediaError.MEDIA_ERR_ABORTED:
            errorMsg = '音频加载被中断';
            break;
          case MediaError.MEDIA_ERR_NETWORK:
            errorMsg = '音频网络加载失败';
            break;
          case MediaError.MEDIA_ERR_DECODE:
            errorMsg = '音频解码失败（格式可能不受此浏览器支持）';
            break;
          case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
            errorMsg = '音频格式不受支持';
            break;
        }
      }

      console.error(`🔊 [ElevenLabs] onerror 触发 | [iOS] ${ios} | [错误码] ${mediaError?.code} | [错误信息] ${errorMsg} | [MIME] ${mimeType} | [Blob大小] ${audioBlob.size}`);

      if (mediaError?.code === MediaError.MEDIA_ERR_NETWORK && isIOS() && playbackRetryCount < IOS_PLAYBACK_RETRIES) {
        playbackRetryCount++;
        console.warn(`🔊 [ElevenLabs] iOS 网络错误，第 ${playbackRetryCount}/${IOS_PLAYBACK_RETRIES} 次重试...`);
        // 换新杯子前，先扔掉旧杯子，避免 Blob URL 内存泄漏
        if (audio.src) {
          try { URL.revokeObjectURL(audio.src); } catch { /* ignore */ }
        }
        const retryUrl = URL.createObjectURL(audioBlob);
        console.log(`🔊 [ElevenLabs] onerror 重试 Blob URL 已创建`);
        audio.src = retryUrl;
        console.log(`🔊 [ElevenLabs] onerror 重试 audio.src 已设置`);
        audio.load();
        return;
      }

      doReject(new Error(errorMsg));
    };

    audio.onpause = () => {
      if (loop && currentAudioElement !== audio && !settled) {
        console.log(`🔊 [ElevenLabs] onpause 触发 (loop, 非当前元素) | [iOS] ${ios}`);
        if (activePlaybackAudio === audio) {
          activePlaybackAudio = null;
        }
        doResolve();
      }
    };

    audio.src = url;
    console.log(`🔊 [ElevenLabs] audio.src 已设置 | [iOS] ${ios} | [MIME] ${mimeType}`);

    if (isIOS()) {
      setTimeout(() => {
        if (!isCurrentGen() || settled) return;
        console.log(`🔊 [ElevenLabs] iOS 延迟加载 | [readyState] ${audio.readyState}`);
        if (audio.readyState >= 3) {
          attemptPlay();
        } else {
          console.log(`🔊 [ElevenLabs] iOS audio.load() 调用`);
          audio.load();
        }
      }, 50);
    } else {
      console.log(`🔊 [ElevenLabs] audio.load() 调用 (非iOS)`);
      audio.load();
    }

    setTimeout(() => {
      if (!settled && isCurrentGen()) {
        console.warn(`🔊 [ElevenLabs] 播放超时 | [iOS] ${ios} | [超时] ${loop ? 120000 : BASE_SPEAK_TIMEOUT}ms | [readyState] ${audio.readyState}`);
        doReject(new Error('音频播放超时'));
      }
    }, loop ? 120000 : BASE_SPEAK_TIMEOUT);
  });
};

export const elevenLabsService = {
  async speak(
    text: string,
    apiKey: string,
    voiceId: string,
    loop: boolean = false,
    modelId: string = DEFAULT_MODEL,
    rate: number = 1
  ): Promise<SpeakResult> {
    const ios = isIOS();
    console.log(`🔊 [ElevenLabs] speak() 开始 | [iOS] ${ios} | [模型] ${modelId} | [语音] ${voiceId} | [文本长度] ${text?.length} | [循环] ${loop} | [语速] ${rate}`);

    if (!text || typeof text !== 'string' || !text.trim()) {
      return { success: false, error: '发音文本为空' };
    }

    if (!apiKey || !apiKey.trim()) {
      return { success: false, error: '未配置 ElevenLabs API 密钥' };
    }

    if (!voiceId) {
      return { success: false, error: '未选择 ElevenLabs 语音' };
    }

    const trimmedText = text.trim();
    if (trimmedText.length > 5000) {
      return { success: false, error: '文本过长，请分段播放' };
    }

    // 去重：同一文本+语音+模型的请求正在处理中，直接复用已有结果
    const dedupeKey = `${trimmedText}_${voiceId}_${modelId}`;
    if (activeSpeakRequests.has(dedupeKey)) {
      console.log(`🔊 [ElevenLabs] 同一请求正在生成中，等待已有请求...`);
      return activeSpeakRequests.get(dedupeKey)!;
    }

    const promise = this._doSpeak(trimmedText, apiKey, voiceId, loop, modelId, rate);
    activeSpeakRequests.set(dedupeKey, promise);
    promise.finally(() => {
      activeSpeakRequests.delete(dedupeKey);
    });
    return promise;
  },

  async _doSpeak(
    trimmedText: string,
    apiKey: string,
    voiceId: string,
    loop: boolean,
    modelId: string,
    rate: number
  ): Promise<SpeakResult> {
    const ios = isIOS();
    // 分段计时：声明在 try 之外，catch / finally 里读得到。响应头一段、读数据一段各自计时
    const t = createPhasedTimeout();
    let headerBudgetMs = BASE_SPEAK_TIMEOUT;
    const finishOnTimeout = async (budgetMs: number = headerBudgetMs): Promise<SpeakResult> => {
      // 整个函数体包 try / catch：它会被外层 catch 调用，内部一旦抛错，调用方拿不到结果
      try {
        const staleBlob = await elevenLabsCacheService.getStale(trimmedText, voiceId, modelId);
        if (staleBlob) {
          try {
            await playAudioBlob(staleBlob, loop, rate);
            return { success: true, fromCache: true };
          } catch {
            // 播不了就落到超时文案
          }
        }
      } catch {
        // 取陈旧缓存本身失败也落到超时文案
      }
      return { success: false, error: `请求超时（${budgetMs / 1000}秒），请检查网络连接` };
    };
    try {
      const networkSnapshot = await measureNetworkQuality();
      const networkQuality = networkSnapshot.quality;

      const cachedBlob = await elevenLabsCacheService.get(trimmedText, voiceId, modelId);
      if (cachedBlob) {
        console.log(`🔊 [ElevenLabs] 本地缓存命中，跳过API调用 | [语音] ${voiceId}`);
        try {
          await playAudioBlob(cachedBlob, loop, rate);
          return { success: true, fromCache: true };
        } catch (playErr) {
          const msg = playErr instanceof Error ? playErr.message : String(playErr);
          console.warn(`🔊 [ElevenLabs] 缓存音频播放失败: ${msg}，重新请求API`);
        }
      }

      if (networkQuality === 'weak' || networkQuality === 'medium') {
        const staleBlob = await elevenLabsCacheService.getStale(trimmedText, voiceId, modelId);
        if (staleBlob) {
          console.log(`🔊 [ElevenLabs] 弱网环境，使用陈旧缓存播放 | [质量] ${networkQuality}`);
          try {
            await playAudioBlob(staleBlob, loop, rate);
            return { success: true, fromCache: true };
          } catch (playErr) {
            console.warn(`🔊 [ElevenLabs] 陈旧缓存播放失败，尝试API请求`);
          }
        }
      }

      if (networkQuality === 'offline') {
        const staleBlob = await elevenLabsCacheService.getStale(trimmedText, voiceId, modelId);
        if (staleBlob) {
          console.log(`🔊 [ElevenLabs] 离线状态，使用陈旧缓存播放`);
          try {
            await playAudioBlob(staleBlob, loop, rate);
            return { success: true, fromCache: true };
          } catch (playErr) {
            return { success: false, error: '离线状态且缓存音频无法播放，请连接网络后重试' };
          }
        }

        // 离线且没有本地录音：直接报离线，不排队等联网后补发。
        // 原先的离线队列会在网络恢复时绕过播放守卫直接调合成接口——云端已有、只是本地没有缓存的句子
        // 会被再生成一遍并扣额度。离线时点的句子，联网后由用户再点一次，照常走守卫：有旧录音播旧的，没有才生成。
        return { success: false, error: '当前处于离线状态，且无可用缓存。请连接网络后重试' };
      }

      if (networkQuality === 'weak') {
        const cloudBlob = await runWithTimeoutSignal(CLOUD_DOWNLOAD_TIMEOUT_MS, signal =>
          ttsCloudCacheService.get(trimmedText, voiceId, 'elevenlabs', modelId, signal)
        );
        if (cloudBlob) {
          console.log(`🔊 [ElevenLabs] 弱网环境，优先使用云端缓存 | [语音] ${voiceId}`);
          elevenLabsCacheService.put(trimmedText, voiceId, modelId, cloudBlob).catch(() => {});
          try {
            await playAudioBlob(cloudBlob, loop, rate);
            return { success: true, fromCache: true };
          } catch (playErr) {
            // 云端下载成功 = 存在的正面证明：不再调合成接口（避免云端已有仍重新计费）
            const msg = playErr instanceof Error ? playErr.message : String(playErr);
            console.warn(`🔊 [ElevenLabs] 弱网云端缓存播放失败，云端已确认存在，不调合成接口: ${msg}`);
            return { success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR };
          }
        }
      } else {
        const cloudBlob = await runWithTimeoutSignal(CLOUD_DOWNLOAD_TIMEOUT_MS, signal =>
          ttsCloudCacheService.get(trimmedText, voiceId, 'elevenlabs', modelId, signal)
        );
        if (cloudBlob) {
          console.log(`🔊 [ElevenLabs] 云端缓存命中，下载播放 | [语音] ${voiceId}`);
          elevenLabsCacheService.put(trimmedText, voiceId, modelId, cloudBlob).then(() => {
            console.log(`🔊 [ElevenLabs] 云端音频已同步到本地缓存`);
          }).catch(() => {});
          try {
            await playAudioBlob(cloudBlob, loop, rate);
            return { success: true, fromCache: true };
          } catch (playErr) {
            // 云端下载成功 = 存在的正面证明：不再调合成接口（避免云端已有仍重新计费）
            const msg = playErr instanceof Error ? playErr.message : String(playErr);
            console.warn(`🔊 [ElevenLabs] 云端缓存音频播放失败，云端已确认存在，不调合成接口: ${msg}`);
            return { success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR };
          }
        }
      }

      console.log(`🔊 [ElevenLabs] 本地/云端缓存均未命中，调用API | [语音] ${voiceId} | [网络] ${networkQuality}`);

      const adaptiveTimeout = getAdaptiveTimeout(networkQuality);
      const adaptiveRetries = getAdaptiveRetries(networkQuality);
      headerBudgetMs = adaptiveTimeout;
      // 响应头一段：整轮重试共用这一个预算（与改动前一致）
      t.arm(adaptiveTimeout);

      let response: Response | undefined;
      let lastError: unknown = null;

      for (let attempt = 0; attempt < adaptiveRetries; attempt++) {
        try {
          if (attempt > 0) {
            console.log(`🔊 [ElevenLabs] 第 ${attempt + 1}/${adaptiveRetries} 次请求...`);
          }

          const requestBody = {
            text: trimmedText,
            model_id: modelId,
          };
          console.log(`🔊 [ElevenLabs] API 请求 | [尝试] ${attempt + 1}/${adaptiveRetries} | [文本长度] ${trimmedText.length} | [模型] ${modelId} | [语音] ${voiceId} | [格式] ${DEFAULT_OUTPUT_FORMAT} | [超时] ${adaptiveTimeout}ms`);

          response = await fetch(buildSynthesisUrl(voiceId), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'xi-api-key': apiKey.trim(),
              Accept: '*/*',
            },
            body: JSON.stringify(requestBody),
            signal: t.signal,
          });
          break;
        } catch (fetchErr) {
          lastError = fetchErr;
          if (fetchErr instanceof DOMException && fetchErr.name === 'AbortError') {
            break;
          }
          if (attempt < adaptiveRetries - 1) {
            const delay = RETRY_BASE_DELAY * Math.pow(2, attempt);
            console.log(`🔊 [ElevenLabs] 请求失败，${delay}ms 后第 ${attempt + 2}/${adaptiveRetries} 次重试...`);
            await new Promise(r => setTimeout(r, delay));

            const currentQuality = await measureNetworkQuality();
            if (currentQuality.quality === 'offline') {
              console.log(`🔊 [ElevenLabs] 请求期间网络断开`);
              const staleBlob = await elevenLabsCacheService.getStale(trimmedText, voiceId, modelId);
              if (staleBlob) {
                try {
                  await playAudioBlob(staleBlob, loop, rate);
                  return { success: true, fromCache: true };
                } catch {
                  // continue to error
                }
              }
              break;
            }
          }
        }
      }

      t.disarm();

      if (!response) {
        if (lastError instanceof DOMException && (lastError as DOMException).name === 'AbortError') {
          return finishOnTimeout();
        }
        if (lastError instanceof TypeError && (lastError as TypeError).message.includes('Failed to fetch')) {
          return { success: false, error: '网络连接失败，请检查网络或代理设置' };
        }
        const message = lastError instanceof Error ? (lastError as Error).message : String(lastError);
        return { success: false, error: `请求失败（已重试${adaptiveRetries}次）: ${message}` };
      }

      if (!response.ok) {
        // 错误体也是「读数据」：同样给预算。被中止时下面的 .catch(() => '') 会吞掉错误，
        // 不补这一句用户看到的是「API 错误（状态码）」而不是超时
        t.arm(BODY_READ_TIMEOUT_MS);
        const errorText = await response.text().catch(() => '');
        t.disarm();
        if (t.isTimedOut()) return finishOnTimeout(BODY_READ_TIMEOUT_MS);
        let errorMessage = `API 错误 (${response.status})`;
        try {
          const errorJson = JSON.parse(errorText);
          errorMessage = errorJson.detail?.message || errorJson.detail || errorJson.message || errorMessage;
        } catch {
          // ignore parse error
        }

        if (response.status === 401) {
          errorMessage = 'API 密钥无效，请检查设置';
        } else if (response.status === 429) {
          errorMessage = 'API 调用配额已用尽，请稍后再试';
        } else if (response.status === 422) {
          errorMessage = '请求参数错误，请检查语音设置';
        }

        console.error(`🔊 [ElevenLabs] API 响应错误 | [状态码] ${response.status} | [模型] ${modelId} | [语音] ${voiceId} | [错误] ${errorMessage}`);
        return { success: false, error: errorMessage };
      }

      console.log(`🔊 [ElevenLabs] API 响应成功 | [状态码] ${response.status} | [Content-Type] ${response.headers.get('content-type')} | [Content-Length] ${response.headers.get('content-length') || '未知'} | [模型] ${modelId}`);

      let audioBlob: Blob;

      // 读数据一段：响应头到了之后，数据卡住最多等 BODY_READ_TIMEOUT_MS
      t.arm(BODY_READ_TIMEOUT_MS);
      audioBlob = await readAudioResponse(response);
      t.disarm();
      console.log(`🔊 [ElevenLabs] 音频已读取 | [大小] ${audioBlob.size} | [类型] ${audioBlob.type}`);

      if (!audioBlob || audioBlob.size === 0) {
        return { success: false, error: '未收到音频数据' };
      }

      console.log(`🔊 [ElevenLabs] 合成完成 | [大小] ${elevenLabsCacheService.formatSize(audioBlob.size)} | [类型] ${audioBlob.type}`);

      // 尾部净化：解码→裁剪→淡出→重封装 WAV，接入于本地/云端缓存写入与播放之前
      const sanitized = await sanitizeTtsBlob(audioBlob);
      audioBlob = sanitized.blob;

      elevenLabsCacheService.put(trimmedText, voiceId, modelId, audioBlob).then((saved) => {
        if (saved) {
          console.log(`🔊 [ElevenLabs] 音频已缓存到本地`);
        }
      }).catch(() => {});

      ttsCloudCacheService.put(trimmedText, voiceId, 'elevenlabs', audioBlob, modelId, rate).then((uploaded) => {
        if (uploaded) {
          console.log(`🔊 [ElevenLabs] 音频已上传到云端`);
        }
      }).catch(() => {});

      await playAudioBlob(audioBlob, loop, rate);
      return { success: true, fromCache: false };
    } catch (err) {
      // 读数据被预算砍断：归「请求超时」，不是「播放失败」
      if (t.isTimedOut()) return finishOnTimeout(BODY_READ_TIMEOUT_MS);
      const message = err instanceof Error ? err.message : String(err);
      console.error('🔊 [ElevenLabs] 合成失败:', message);
      return { success: false, error: `播放失败: ${message}` };
    } finally {
      t.disarm();
    }
  },

  async fetchVoices(apiKey: string): Promise<ElevenLabsVoice[]> {
    if (!apiKey || !apiKey.trim()) {
      return POPULAR_VOICES;
    }

    if (voicesCache && Date.now() - voicesCache.timestamp < VOICES_CACHE_TTL) {
      return voicesCache.voices;
    }

    const t = createPhasedTimeout();
    try {
      t.arm(8000);

      const response = await fetch(`${API_BASE}/v1/voices`, {
        method: 'GET',
        headers: {
          'xi-api-key': apiKey.trim(),
        },
        signal: t.signal,
      });

      t.disarm();

      if (!response.ok) {
        console.warn('ElevenLabs 语音列表获取失败，使用预设列表');
        return POPULAR_VOICES;
      }

      t.arm(BODY_READ_TIMEOUT_MS);
      const data = await response.json();
      t.disarm();
      const voices: ElevenLabsVoice[] = (data.voices || []).map((v: { voice_id: string; name: string; labels?: Record<string, string>; preview_url?: string }) => ({
        voice_id: v.voice_id,
        name: v.name,
        labels: v.labels,
        preview_url: v.preview_url,
      }));

      if (voices.length > 0) {
        voicesCache = { voices, timestamp: Date.now() };
        // 记下账号音色全集：检查「这句话是否已有语音」时，候选要覆盖这些音色
        try {
          rememberAccountElevenLabsVoices(voices.map(v => v.voice_id));
        } catch { /* 记录失败只影响候选覆盖面，不影响音色列表本身 */ }
        return voices;
      }

      return POPULAR_VOICES;
    } catch {
      // 含「读数据被预算砍断」：被中止时 response.json() 抛错，落到这里，返回预设列表
      console.warn('ElevenLabs 语音列表获取失败，使用预设列表');
      return POPULAR_VOICES;
    } finally {
      t.disarm();
    }
  },

  /**
   * 校验密钥是否可用。
   * modelId 必须传「用户实际要用的那个模型」：账号对不同模型的权限不同，
   * 用 v3 校验却用 v4 合成，会把 v4 的权限问题伪装成「密钥有效」。
   */
  async validateApiKey(apiKey: string, modelId: string = DEFAULT_MODEL): Promise<{ valid: boolean; error?: string }> {
    if (!apiKey || !apiKey.trim()) {
      return { valid: false, error: '请输入 API 密钥' };
    }

    const trimmedKey = apiKey.trim();

    if (!API_KEY_PATTERN.test(trimmedKey)) {
      return { valid: false, error: 'API 密钥格式不正确，应以 sk_ 开头后跟十六进制字符' };
    }

    if (validationCache &&
        validationCache.key === trimmedKey &&
        validationCache.modelId === modelId &&
        Date.now() - validationCache.timestamp < VALIDATE_CACHE_TTL) {
      if (validationCache.valid) {
        console.log(`🔊 [ElevenLabs] 使用缓存的验证结果（有效）| [模型] ${modelId}`);
        return { valid: true };
      }
      if (Date.now() - validationCache.timestamp > 30 * 1000 && navigator.onLine) {
        console.log('🔊 [ElevenLabs] invalid 缓存已过期（>30s），清除后重新验证');
        validationCache = null;
      } else {
        console.log('🔊 [ElevenLabs] 使用缓存的验证结果（无效）');
        return { valid: false, error: 'API 密钥无效（缓存结果）' };
      }
    }

    try {
      const validateVoiceId = POPULAR_VOICES[0].voice_id;
      console.log(`🔊 [ElevenLabs] 验证密钥：合成最小音频 "Hi" (约 1 字符配额) | [模型] ${modelId}`);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), VALIDATE_TIMEOUT);

      const response = await fetch(buildSynthesisUrl(validateVoiceId), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': trimmedKey,
          'Accept': '*/*',
        },
        body: JSON.stringify({
          text: 'Hi',
          model_id: modelId,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.ok) {
        console.log('🔊 [ElevenLabs] /v1/text-to-speech 验证通过 (200 OK)');
        validationCache = { key: trimmedKey, modelId: modelId, valid: true, timestamp: Date.now() };
        return { valid: true };
      }

      if (response.status === 401) {
        console.warn('🔊 [ElevenLabs] /v1/text-to-speech 返回 401，密钥无 TTS 权限');
        validationCache = { key: trimmedKey, modelId: modelId, valid: false, timestamp: Date.now() };
        return { valid: false, error: 'API 密钥无效' };
      }

      if (response.status === 429) {
        console.log('🔊 [ElevenLabs] 429 限流，密钥有效');
        validationCache = { key: trimmedKey, modelId: modelId, valid: true, timestamp: Date.now() };
        return { valid: true };
      }

      if (response.status === 400) {
        console.warn('🔊 [ElevenLabs] /v1/text-to-speech 返回 400，请求参数错误（模型或语音不兼容）');
        validationCache = { key: trimmedKey, modelId: modelId, valid: true, timestamp: Date.now() };
        return { valid: true, error: '请求参数错误，请检查模型设置' };
      }

      if (response.status === 422) {
        console.warn('🔊 [ElevenLabs] /v1/text-to-speech 返回 422，语音或模型不兼容，但密钥有效');
        validationCache = { key: trimmedKey, modelId: modelId, valid: true, timestamp: Date.now() };
        return { valid: true, error: '语音或模型不兼容，但密钥有效' };
      }

      return { valid: false, error: `验证接口异常 (${response.status})` };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { valid: false, error: '网络连接超时，请检查网络或代理设置' };
      }
      return { valid: false, error: '网络连接失败，请检查网络或代理设置' };
    }
  },

  getPopularVoices(): ElevenLabsVoice[] {
    return POPULAR_VOICES;
  },

  getDefaultVoiceId(): string {
    return RECOMMENDED_VOICE_IDS[0];
  },

  getDefaultModel(): string {
    return DEFAULT_MODEL;
  },

  stop(): void {
    audioGeneration++;
    stopCurrentAudio();
  },

  setPlaybackRate(rate: number): void {
    if (currentAudioElement) {
      currentAudioElement.playbackRate = rate;
    }
    if (activePlaybackAudio) {
      activePlaybackAudio.playbackRate = rate;
    }
  },

  clearVoicesCache(): void {
    voicesCache = null;
  },

  clearValidationCache(): void {
    validationCache = null;
  },

  getNetworkQuality(): NetworkQuality {
    return lastNetworkQuality?.quality ?? (networkOnline ? 'good' : 'offline');
  },

  async fetchAudioBlob(
    text: string,
    apiKey: string,
    voiceId: string,
    modelId?: string,
    options?: { checkCloudFirst?: boolean; onTimeout?: () => void; hashProbe?: HashCandidateOpts }
  ): Promise<Blob | null> {
    if (!text || !text.trim()) return null;
    if (!apiKey || !apiKey.trim()) return null;
    if (!voiceId) return null;

    const trimmedText = text.trim();
    const model = modelId || DEFAULT_MODEL;

    // 守卫:仅生成场景启用(ManagePage 传 checkCloudFirst: true)
    // 播放路径(geminiService)不传该参数,行为完全不变,避免误伤
    if (options?.checkCloudFirst) {
      try {
        // hashProbe 缺省时行为与改动前完全一致（向后兼容）
        const guard = await ttsCloudCacheService.checkCloudAudioExists(
          trimmedText,
          options.hashProbe ? { hashProbe: options.hashProbe } : undefined
        );
        // v3.1 第 5 项：无法确认(error) 与「已存在」同样拒绝生成——L2 通过后网络可能已变化
        if (guard.exists || guard.error) {
          if (guard.error) {
            console.warn(`🔊 [ElevenLabs] 服务层守卫:云端状态无法确认,拒绝生成 | [文本] ${trimmedText.slice(0, 30)}`);
          } else {
            console.warn(`🔊 [ElevenLabs] 服务层守卫拦截:supabase 已有 ${guard.engine || ''} 录音,拒绝生成 | [文本] ${trimmedText.slice(0, 30)}`);
          }
          return null;
        }
      } catch (err) {
        // 守卫抛异常 = 无从确认云端状态：不再 fail-open（放行会给已有录音的句子再生成一遍并扣额度）
        console.warn(`🔊 [ElevenLabs] 服务层守卫异常,拒绝生成 | [文本] ${trimmedText.slice(0, 30)}`, err instanceof Error ? err.message : String(err));
        return null;
      }
    }

    try {
      const cachedBlob = await elevenLabsCacheService.get(trimmedText, voiceId, model);
      if (cachedBlob) {
        console.log(`🔊 [ElevenLabs] fetchAudioBlob: 本地缓存命中 | [语音] ${voiceId}`);
        return cachedBlob;
      }
    } catch { /* ignore */ }

    try {
      const cloudBlob = await runWithTimeoutSignal(CLOUD_DOWNLOAD_TIMEOUT_MS, signal =>
        ttsCloudCacheService.get(trimmedText, voiceId, 'elevenlabs', model, signal)
      );
      if (cloudBlob) {
        console.log(`🔊 [ElevenLabs] fetchAudioBlob: 云端缓存命中 | [语音] ${voiceId}`);
        elevenLabsCacheService.put(trimmedText, voiceId, model, cloudBlob).catch(() => {});
        return cloudBlob;
      }
    } catch { /* ignore */ }

    const t = createPhasedTimeout();
    try {
      t.arm(BASE_SPEAK_TIMEOUT);

      const response = await fetch(buildSynthesisUrl(voiceId), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': apiKey.trim(),
          Accept: '*/*',
        },
        body: JSON.stringify({
          text: trimmedText,
          model_id: model,
        }),
        signal: t.signal,
      });

      t.disarm();

      if (!response.ok) {
        console.warn(`🔊 [ElevenLabs] fetchAudioBlob: API 返回 ${response.status}`);
        return null;
      }

      let blob: Blob;
      t.arm(BODY_READ_TIMEOUT_MS);
      blob = await readAudioResponse(response);
      t.disarm();
      console.log(`🔊 [ElevenLabs] fetchAudioBlob: 音频已读取 | [大小] ${blob.size} | [类型] ${blob.type}`);

      if (!blob || blob.size === 0) {
        console.warn('🔊 [ElevenLabs] fetchAudioBlob: API 返回空音频');
        return null;
      }

      console.log(`🔊 [ElevenLabs] fetchAudioBlob: 合成完成 | [大小] ${(blob.size / 1024).toFixed(1)} KB`);

      // 尾部净化：解码→裁剪→淡出→重封装 WAV，接入于缓存写入之前
      const sanitized = await sanitizeTtsBlob(blob);
      blob = sanitized.blob;

      elevenLabsCacheService.put(trimmedText, voiceId, model, blob).catch(() => {});
      ttsCloudCacheService.put(trimmedText, voiceId, 'elevenlabs', blob, model).catch(() => {});

      return blob;
    } catch (err) {
      if (t.isTimedOut()) {
        options?.onTimeout?.();
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`🔊 [ElevenLabs] fetchAudioBlob 失败: ${msg}`);
      return null;
    } finally {
      t.disarm();
    }
  },
};

export default elevenLabsService;

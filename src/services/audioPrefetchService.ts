/**
 * v3.1 第 1 项（P0·A）：当日学习池音频预缓存——**下载版**。
 *
 * 目的：「信号差时重复生成」的治本项。网好时把当天要学/要复习的句子音频提前拉进本地缓存，
 * 之后弱网播放直接本地命中，整条「云端取不回 → 是否生成」的链路根本不触发。
 *
 * 硬约束（预取绝不能变成预生成）：
 * - 只调用 geminiService.fetchCachedAudioOnly（本地缓存 + 云端回收，结构上没有 TTS API 分支）；
 *   不调用 fetchAudioBlob——它在本地与云端都没有时会直接合成并上传，拿来预取就是批量消耗额度。
 * - 任何失败都静默跳过，不重试到底、不提示、不阻塞。
 *
 * iOS 约束：Safari 没有 Network Information API，无法判断连接质量——只用 navigator.onLine 做门，
 * 小并发 + 单请求超时 + 连续失败即收手，弱网下不会和用户正在进行的播放抢带宽。
 */
import { Sentence } from '../types';
import { geminiService } from './geminiService';

/** 并发数：2 路——够快，又不至于在移动网络上形成突发 */
const PREFETCH_CONCURRENCY = 2;
/** 单句取回总超时（含元数据查询 + 下载） */
const PREFETCH_REQUEST_TIMEOUT_MS = 8000;
/** 单次预取上限（当日池 + 到期复习通常 3-13 句，30 是防御性上限） */
const PREFETCH_MAX_SENTENCES = 30;
/** 连续 N 句取回失败即判定当前网络不适合预取，本轮收手（下次 online / 池变化再试） */
const PREFETCH_MAX_CONSECUTIVE_FAILURES = 3;
/** 挂载后延迟启动：给页面首屏与数据同步让路 */
export const PREFETCH_MOUNT_DELAY_MS = 2500;

let running = false;
let queuedWhileRunning: Sentence[] | null = null;
let currentController: AbortController | null = null;
/** cancel() 之后又来了新的预取请求：请求要保留，只丢弃 cancel 之前排队的旧任务 */
let cancelRequested = false;
/** 连续未取到的句数（每轮从 0 开始计） */
let failedStreak = 0;
/** 本会话内已有定论的句子 id（本地已有 / 云端确无）——避免每次挂载重复查询 */
const settledIds = new Set<string>();

const isOnline = (): boolean =>
  typeof navigator === 'undefined' || navigator.onLine !== false;

/** Chromium 系的省流量偏好；iOS Safari 无此字段，恒不跳过 */
const isDataSaverOn = (): boolean => {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return !!conn && conn.saveData === true;
};

/** 父信号取消或超时，二者任一触发都中止本次请求 */
const createLinkedSignal = (parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; dispose: () => void } => {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener('abort', onParentAbort);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
};

const prefetchOne = async (sentence: Sentence, parent: AbortSignal): Promise<void> => {
  const linked = createLinkedSignal(parent, PREFETCH_REQUEST_TIMEOUT_MS);
  try {
    let outcome: Awaited<ReturnType<typeof geminiService.fetchCachedAudioOnly>>;
    try {
      outcome = await geminiService.fetchCachedAudioOnly(sentence.english, { signal: linked.signal });
    } catch {
      // 预取是尽力而为：任何异常（含运行环境缺方法）都只当「本次没取到」
      failedStreak++;
      return;
    }
    if (outcome === 'hit' || outcome === 'no-cloud-audio') {
      settledIds.add(sentence.id);
      failedStreak = 0;
    } else {
      failedStreak++;
    }
  } finally {
    linked.dispose();
  }
};

const runPrefetch = async (list: Sentence[]): Promise<void> => {
  const controller = new AbortController();
  running = true;
  currentController = controller;
  failedStreak = 0;

  try {
    const seen = new Set<string>();
    const queue: Sentence[] = [];
    for (const sentence of list) {
      if (!sentence || !sentence.id || seen.has(sentence.id) || settledIds.has(sentence.id)) continue;
      seen.add(sentence.id);
      queue.push(sentence);
      if (queue.length >= PREFETCH_MAX_SENTENCES) break;
    }

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted && cursor < queue.length) {
        const sentence = queue[cursor++];
        await prefetchOne(sentence, controller.signal);
        if (failedStreak >= PREFETCH_MAX_CONSECUTIVE_FAILURES) {
          console.log('🔊 [预取] 连续多句未取到，当前网络不适合预取，本轮收手');
          controller.abort();
        }
      }
    };

    await Promise.all(Array.from({ length: PREFETCH_CONCURRENCY }, () => worker()));
  } catch {
    // 预取失败不影响任何功能
  } finally {
    running = false;
    if (currentController === controller) currentController = null;
    const next = queuedWhileRunning;
    queuedWhileRunning = null;
    // 只有 cancel() 之前排队的旧任务才丢弃；因连续失败收手不打影响新请求
    const dropped = cancelRequested;
    cancelRequested = false;
    if (next && !dropped) audioPrefetchService.prefetch(next);
  }
};

export const audioPrefetchService = {
  /**
   * 触发一次预取（非阻塞，立即返回）。
   * 正在预取时再次触发：只记下最新的一份池子，当前这轮结束后再跑，不会叠加并发。
   */
  prefetch(sentences: Sentence[]): void {
    if (!Array.isArray(sentences) || sentences.length === 0) return;
    if (!isOnline() || isDataSaverOn()) return;
    if (running) {
      queuedWhileRunning = sentences;
      // cancel 之后的新请求不是「旧任务」，不能被丢
      cancelRequested = false;
      return;
    }
    cancelRequested = false;
    void runPrefetch(sentences);
  },

  /** 页面卸载时调用：中止进行中的请求并丢弃排队任务 */
  cancel(): void {
    queuedWhileRunning = null;
    cancelRequested = true;
    currentController?.abort();
  },
};

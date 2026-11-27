import { useState, useRef, useCallback, useEffect } from 'react';
import { Sentence } from '../../../types';
import { geminiService } from '../../../services/geminiService';
import { mediaSessionService } from '../../../services/mediaSessionService';
import { continuousAudioPlayer } from '../../../services/continuousAudioPlayer';
import { blacklistStorage } from '../../../services/blacklistStorage';
import { getLocalDateString } from '../../../utils/date';

const REPEATS_PER_SENTENCE = 5;
const INTER_REPEAT_BASE_DELAY = 450;
const INTER_REPEAT_JITTER = 200;
const INTER_SENTENCE_BASE_DELAY = 900;
const INTER_SENTENCE_JITTER = 300;
const MAX_CONSECUTIVE_ERRORS = 5;
const PLAY_TIMEOUT_MS = 15000;
const PLAY_TIMEOUT_PER_CHAR_MS = 250;
const READING_PROGRESS_KEY = 'd3s_dictation_reading_progress';

// P1（两段式竞速）：阶段2播放竞速超时估算——按 MP3 时长上界（64kbps≈8KB/s）折算 + 10s 裕量。
// TTS 实际输出约 128kbps（16KB/s），按 8KB/s 折算相当于约 2 倍时长裕量，宁可宽松不误杀正常播放。
const estimatePlayTimeoutMs = (blob: Blob): number => {
  const estimatedMs = (blob.size / 8000) * 1000;
  return Math.max(PLAY_TIMEOUT_MS, estimatedMs + 10000);
};

// 纯延迟：不受 iOS 后台定时器节流影响（setTimeout 在后台的最小间隔 ~1s，不会像 waitVisible 那样阻塞 3s+）
const waitDelay = (ms: number): Promise<void> =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

// 仅用于错误恢复后的等待：需要等用户回到前台再继续
const waitVisible = (ms: number): Promise<void> =>
  new Promise<void>(resolve => {
    setTimeout(() => {
      if (document.visibilityState === 'visible') {
        resolve();
        return;
      }
      const forceResolveTimer = setTimeout(() => {
        document.removeEventListener('visibilitychange', onVisible);
        resolve();
      }, 3000);
      const onVisible = () => {
        clearTimeout(forceResolveTimer);
        document.removeEventListener('visibilitychange', onVisible);
        resolve();
      };
      document.addEventListener('visibilitychange', onVisible);
    }, ms);
  });
const PRELOAD_LOOKAHEAD = 2;

const saveReadingProgress = (sentenceId: string, index: number): void => {
  try {
    const today = getLocalDateString();
    const progress = { sentenceId, index, date: today };
    localStorage.setItem(READING_PROGRESS_KEY, JSON.stringify(progress));
  } catch { /* ignore */ }
};

const loadReadingProgress = (): { sentenceId: string; index: number; date: string } | null => {
  try {
    const raw = localStorage.getItem(READING_PROGRESS_KEY);
    if (!raw) return null;
    const progress = JSON.parse(raw);
    if (progress && typeof progress.date === 'string' && typeof progress.index === 'number') {
      return progress;
    }
    return null;
  } catch {
    return null;
  }
};

interface DictationReadingState {
  isActive: boolean;
  currentIndex: number;
  currentRepeat: number;
  totalPlayed: number;
  errorMessage: string | null;
}

const jitterDelay = (base: number, jitter: number): number =>
  base + Math.floor(Math.random() * jitter);

export const useDictationReading = (
  sentences: Sentence[],
  dailySelection: Sentence[]
) => {
  const [state, setState] = useState<DictationReadingState>({
    isActive: false,
    currentIndex: 0,
    currentRepeat: 0,
    totalPlayed: 0,
    errorMessage: null,
  });

  const isActiveRef = useRef(false);
  const playGenerationRef = useRef(0);
  const totalPlayedRef = useRef(0);
  const sentencesRef = useRef(sentences);
  const dailySelectionRef = useRef(dailySelection);
  const startIdxRef = useRef(0);
  const preloadCacheRef = useRef<Map<number, Blob>>(new Map());
  const preloadGenRef = useRef(0);
  const goToPrevRef = useRef<(() => void) | null>(null);
  const goToNextRef = useRef<(() => void) | null>(null);
  // P0②：MediaSession 暂停/停止统一走正式 stopReading（存进度、停静音保活、setState 同步 UI）
  const stopReadingRef = useRef<(() => void) | null>(null);
  // P0②：循环实时维护的当前句下标（state 渲染可能滞后一帧，进度保存须用实时值）
  const currentIdxRef = useRef(0);

  useEffect(() => {
    sentencesRef.current = sentences;
  }, [sentences]);

  useEffect(() => {
    dailySelectionRef.current = dailySelection;
  }, [dailySelection]);

  const getReadingPool = useCallback((): Sentence[] => {
    const todayStr = getLocalDateString();
    const seen = new Set<string>();
    const pool: Sentence[] = [];

    for (const s of dailySelectionRef.current) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        pool.push(s);
      }
    }

    const reviewSentences = sentencesRef.current.filter(s => {
      if (s.intervalIndex === 0) return false;
      if (seen.has(s.id)) return false;
      const isLearnedToday = s.learnedAt && getLocalDateString(s.learnedAt) === todayStr;
      if (s.isPendingFirstReview && isLearnedToday) return false;
      const isDue = s.nextReviewDate && s.nextReviewDate <= Date.now();
      const reviewedToday = s.lastReviewedAt && getLocalDateString(s.lastReviewedAt) === todayStr;
      return isDue || reviewedToday;
    });

    for (const s of reviewSentences) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        pool.push(s);
      }
    }

    // 过滤黑名单中的句子
    const blacklist = blacklistStorage.getBlacklist();
    return blacklist.size > 0 ? pool.filter(s => !blacklist.has(s.id)) : pool;
  }, []);

  const playSentenceOnce = useCallback(async (
    sentence: Sentence,
    gen: number,
    cachedBlob?: Blob | null
  ): Promise<boolean> => {
    if (!isActiveRef.current || playGenerationRef.current !== gen) return false;

    // P1（两段式竞速）：原版用单一 race（max(15s, 字符数×250ms)）罩住「取音频+播放+speak」全程，
    // 弱网下取音频的耗时会吃掉播放预算，把正常播放中的音频拦腰强停。
    // 现拆为：阶段1 取音频 15s → 阶段2 播放按 blob 时长上界+10s → speak 兜底保留原公式。
    const doSpeakFallback = async (): Promise<boolean> => {
      const speakTimeoutMs = Math.max(PLAY_TIMEOUT_MS, sentence.english.length * PLAY_TIMEOUT_PER_CHAR_MS);
      let speakSettled = false;
      const speakResult = await Promise.race([
        (async () => {
          try {
            geminiService.startSpeechSynthesisKeepAlive();
            const result = await geminiService.speak(sentence.english, false);
            speakSettled = true;
            return result.success;
          } catch {
            speakSettled = true;
            return false;
          }
        })(),
        new Promise<boolean>(resolve => setTimeout(() => {
          if (!speakSettled) {
            console.warn(`🔊 [默写朗读] 竞速超时（speak 兜底 ${speakTimeoutMs}ms），按失败处理`);
            resolve(false);
          }
        }, speakTimeoutMs)),
      ]);
      if (!isActiveRef.current || playGenerationRef.current !== gen) return false;
      if (!speakResult) {
        geminiService.stop();
        continuousAudioPlayer.stop();
      }
      return speakResult;
    };

    const doPlay = async (): Promise<boolean> => {
      // ── 阶段1：取音频（15s 竞速；超时只放弃本次取回，不动任何播放）──
      let blob: Blob | null = cachedBlob ?? null;
      if (!blob) {
        let fetchSettled = false;
        const fetched = await Promise.race([
          geminiService.fetchAudioBlob(sentence.english)
            .then(b => { fetchSettled = true; return b; })
            .catch(() => { fetchSettled = true; return null; }),
          new Promise<null>(resolve => setTimeout(() => {
            if (!fetchSettled) {
              console.warn(`🔊 [默写朗读] 竞速超时（阶段1 取音频 ${PLAY_TIMEOUT_MS}ms），放弃本次取回`);
              resolve(null);
            }
          }, PLAY_TIMEOUT_MS)),
        ]);
        if (!isActiveRef.current || playGenerationRef.current !== gen) return false;
        blob = fetched ?? null;
      }

      if (blob) {
        // ── 阶段2：播放（按 blob 时长上界估算 + 10s 竞速；超时停播放器，按失败重试当前遍）──
        const playTimeoutMs = estimatePlayTimeoutMs(blob);
        let playSettled = false;
        const playOutcome = await Promise.race([
          continuousAudioPlayer.playBlob(blob)
            .then(() => { playSettled = true; return 'done' as const; })
            .catch((err: unknown) => {
              playSettled = true;
              if (isActiveRef.current && playGenerationRef.current === gen) {
                console.warn('🔊 [默写朗读] playBlob 失败:', err instanceof Error ? err.message : String(err));
              }
              return 'error' as const;
            }),
          new Promise<'timeout'>(resolve => setTimeout(() => {
            if (!playSettled) {
              console.warn(`🔊 [默写朗读] 竞速超时（阶段2 播放 ${playTimeoutMs}ms），停止播放器`);
              resolve('timeout');
            }
          }, playTimeoutMs)),
        ]);
        if (!isActiveRef.current || playGenerationRef.current !== gen) return false;
        if (playOutcome === 'done') return true;
        if (playOutcome === 'timeout') {
          continuousAudioPlayer.stop();
          return false;
        }
        // playBlob 抛错：保留原 catch 行为——播放器仍激活时降级 speak 兜底
        if (continuousAudioPlayer.isActivated()) {
          return await doSpeakFallback();
        }
        return false;
      }

      // ── 无缓存音频：speak 兜底（原行为）──
      return await doSpeakFallback();
    };

    const result = await doPlay();
    if (!result) {
      // 与原竞速超时兜底行为对齐：清理可能残留的播放
      geminiService.stop();
      continuousAudioPlayer.stop();
    }

    return result;
  }, []);

  const preloadNextSentences = useCallback(async (
    pool: Sentence[],
    currentIdx: number,
    gen: number
  ): Promise<void> => {
    if (!isActiveRef.current || playGenerationRef.current !== gen) return;

    const preloadStart = currentIdx + 1;
    const preloadEnd = Math.min(currentIdx + 1 + PRELOAD_LOOKAHEAD, pool.length);

    for (let i = preloadStart; i < preloadEnd; i++) {
      if (!isActiveRef.current || playGenerationRef.current !== gen) return;
      if (preloadCacheRef.current.has(i)) continue;

      const sentence = pool[i];
      try {
        const blob = await geminiService.fetchAudioBlob(sentence.english);
        if (!isActiveRef.current || playGenerationRef.current !== gen) return;
        if (blob) {
          preloadCacheRef.current.set(i, blob);
          console.log(`🔊 [默写朗读] 预加载完成: 第 ${i + 1} 句 "${sentence.english.slice(0, 30)}..."`);
        }
      } catch {
        // preload failure is non-critical
      }
    }
  }, []);

  const runReadingLoop = useCallback(async (gen: number, fromIndex?: number) => {
    while (isActiveRef.current && playGenerationRef.current === gen) {
      const pool = getReadingPool();
      if (pool.length === 0) {
        setState(prev => ({
          ...prev,
          isActive: false,
          errorMessage: '暂无可朗读的句子，请先学习或复习句子',
        }));
        isActiveRef.current = false;
        break;
      }

      preloadCacheRef.current.clear();

      const startIndex = fromIndex !== undefined ? fromIndex : startIdxRef.current;
      fromIndex = undefined;
      startIdxRef.current = 0;

      for (let i = startIndex; i < pool.length; i++) {
        if (!isActiveRef.current || playGenerationRef.current !== gen) return;

        const sentence = pool[i];
        currentIdxRef.current = i;
        saveReadingProgress(sentence.id, i);

        mediaSessionService.updateMetadata(sentence.english);
        mediaSessionService.setActionHandlers({
          // P0②：用户暂停/停止统一走正式 stopReading——存进度、停静音保活、setState 同步 UI。
          // 旧版只置 isActiveRef 不 setState：UI 永久冻结在「朗读中」、静音保活残留、进度丢失。
          onPause: () => {
            console.log('🔊 [默写朗读] MediaSession onPause（用户暂停）→ 停止朗读并保存进度');
            const stop = stopReadingRef.current;
            if (stop) { stop(); }
            else { isActiveRef.current = false; geminiService.stop(); continuousAudioPlayer.stop(); }
          },
          onStop: () => {
            console.log('🔊 [默写朗读] MediaSession onStop（用户停止）→ 停止朗读并保存进度');
            const stop = stopReadingRef.current;
            if (stop) { stop(); }
            else { isActiveRef.current = false; geminiService.stop(); continuousAudioPlayer.stop(); }
          },
          onPrevTrack: () => { goToPrevRef.current?.(); },
          onNextTrack: () => { goToNextRef.current?.(); },
        });

        setState(prev => ({
          ...prev,
          currentIndex: i,
          currentRepeat: 0,
          errorMessage: null,
        }));

        // P1：循环层取音频原先无任何超时兜底（弱网挂起会永久卡住整个循环）。
        // playSentenceOnce 内部阶段1已有 15s 竞速取音频，这里只传预加载缓存，不再裸取。
        let audioBlob: Blob | null = preloadCacheRef.current.get(i) || null;
        if (audioBlob) {
          console.log(`🔊 [默写朗读] 使用预加载缓存: 第 ${i + 1} 句`);
          preloadCacheRef.current.delete(i);
        }

        let consecutiveErrors = 0;
        let completedRepeats = 0;
        let preloadTriggered = false;

        while (completedRepeats < REPEATS_PER_SENTENCE) {
          if (!isActiveRef.current || playGenerationRef.current !== gen) return;

          // 实时检查黑名单，被排除则跳到下一句
          if (blacklistStorage.isBlacklisted(sentence.id)) {
            break;
          }

          if (!preloadTriggered) {
            preloadTriggered = true;
            preloadNextSentences(pool, i, gen);
          }

          const success = await playSentenceOnce(sentence, gen, audioBlob);
          if (!isActiveRef.current || playGenerationRef.current !== gen) return;

          if (!success) {
            consecutiveErrors++;
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
              // P1：跳句不再静默——StudyPage 朗读卡片渲染 errorMessage，下一句开始时自动清除
              console.warn(`🔊 [默写朗读] 第 ${i + 1} 句连续 ${MAX_CONSECUTIVE_ERRORS} 次播放失败，跳到下一句`);
              setState(prev => ({
                ...prev,
                errorMessage: `⚠️ 第 ${i + 1} 句连续 ${MAX_CONSECUTIVE_ERRORS} 次播放失败，已跳到下一句`,
              }));
              break;
            }
            await waitDelay(500);
          continue;
        }

        consecutiveErrors = 0;
        completedRepeats++;
        totalPlayedRef.current++;

          setState(prev => ({ ...prev, currentRepeat: completedRepeats }));

          if (completedRepeats < REPEATS_PER_SENTENCE) {
            mediaSessionService.holdAudioFocus();
            await waitDelay(jitterDelay(INTER_REPEAT_BASE_DELAY, INTER_REPEAT_JITTER));
          }
        }

        if (!isActiveRef.current || playGenerationRef.current !== gen) return;

        setState(prev => ({ ...prev, totalPlayed: totalPlayedRef.current }));

        // 句子切换：用静音保持主音频通道，防止 iOS 回收音频会话
        continuousAudioPlayer.beginTransition();
        // await 等待 prime 内部的 80ms 硬件释放完成，确保静音接力在干净的硬件状态上启动
        await continuousAudioPlayer.primeAudioChannelWithSilence();
        mediaSessionService.holdAudioFocus();
        await waitDelay(jitterDelay(INTER_SENTENCE_BASE_DELAY, INTER_SENTENCE_JITTER));
        continuousAudioPlayer.endTransition();
      }

      if (!isActiveRef.current || playGenerationRef.current !== gen) return;
    }
  }, [getReadingPool, playSentenceOnce, preloadNextSentences]);

  // P2：runReadingLoop 是 fire-and-forget——循环体内任何未捕获异常都会让循环带着
  // 未处理 rejection 静默死亡（isActive 卡 true、UI 冻结、保活残留）。
  // 统一收口：异常时记录日志并走正式 stopReading 清理（存进度、停保活、同步 UI）。
  const runReadingLoopSafe = useCallback((gen: number, fromIndex?: number) => {
    runReadingLoop(gen, fromIndex).catch(err => {
      console.error('🔊 [默写朗读] runReadingLoop 异常终止:', err instanceof Error ? err.message : String(err));
      if (isActiveRef.current) {
        const stop = stopReadingRef.current;
        if (stop) { stop(); }
        else { isActiveRef.current = false; geminiService.stop(); continuousAudioPlayer.stop(); }
      }
    });
  }, [runReadingLoop]);

  const startReading = useCallback(() => {
    const pool = getReadingPool();
    if (pool.length === 0) {
      setState(prev => ({
        ...prev,
        errorMessage: '暂无可朗读的句子，请先学习或复习句子',
      }));
      return;
    }

    continuousAudioPlayer.activate();
    mediaSessionService.startSilenceKeepAlive();

    // 通知系统这是音频应用，需要后台播放权限
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
    }

    isActiveRef.current = true;
    totalPlayedRef.current = 0;

    const gen = ++playGenerationRef.current;

    let startIndex = 0;
    const savedProgress = loadReadingProgress();
    if (savedProgress && savedProgress.date === getLocalDateString()) {
      const foundIndex = pool.findIndex(s => s.id === savedProgress.sentenceId);
      if (foundIndex >= 0) {
        startIndex = foundIndex;
        totalPlayedRef.current = savedProgress.index;
      }
    }

    setState({
      isActive: true,
      currentIndex: startIndex,
      currentRepeat: 0,
      totalPlayed: totalPlayedRef.current,
      errorMessage: null,
    });

    startIdxRef.current = startIndex;
    currentIdxRef.current = startIndex;
    runReadingLoopSafe(gen, startIndex);
  }, [runReadingLoopSafe, getReadingPool]);

  const stopReading = useCallback(() => {
    if (isActiveRef.current) {
      const pool = getReadingPool();
      // P0②：改用循环实时维护的当前句下标（state.currentIndex 可能滞后一帧）
      const currentIdx = currentIdxRef.current;
      if (currentIdx >= 0 && currentIdx < pool.length) {
        saveReadingProgress(pool[currentIdx].id, currentIdx);
      }
    }

    isActiveRef.current = false;
    playGenerationRef.current++;
    geminiService.stop();
    geminiService.stopSpeechSynthesisKeepAlive();
    continuousAudioPlayer.deactivate();
    mediaSessionService.stopSilenceKeepAlive();

    // 通知系统播放已停止
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none';
    }

    setState(prev => ({
      ...prev,
      isActive: false,
      currentRepeat: 0,
    }));
  }, [getReadingPool]);

  const toggleReading = useCallback(() => {
    if (state.isActive) {
      stopReading();
    } else {
      startReading();
    }
  }, [state.isActive, startReading, stopReading]);

  const goToPrevSentence = useCallback(() => {
    if (!state.isActive) return;
    const pool = getReadingPool();
    if (pool.length === 0) return;

    const wasActive = isActiveRef.current;
    if (wasActive) {
      isActiveRef.current = false;
      playGenerationRef.current++;
      geminiService.stop();
      continuousAudioPlayer.stop();
    }

    const newIdx = state.currentIndex > 0 ? state.currentIndex - 1 : pool.length - 1;
    saveReadingProgress(pool[newIdx].id, newIdx);

    setState(prev => ({
      ...prev,
      currentIndex: newIdx,
      currentRepeat: 0,
      errorMessage: null,
    }));

    if (wasActive) {
      isActiveRef.current = true;
      const gen = ++playGenerationRef.current;
      runReadingLoopSafe(gen, newIdx);
    }
  }, [state.isActive, state.currentIndex, getReadingPool, runReadingLoopSafe]);

  const goToNextSentence = useCallback(() => {
    if (!state.isActive) return;
    const pool = getReadingPool();
    if (pool.length === 0) return;

    const wasActive = isActiveRef.current;
    if (wasActive) {
      isActiveRef.current = false;
      playGenerationRef.current++;
      geminiService.stop();
      continuousAudioPlayer.stop();
    }

    const newIdx = state.currentIndex < pool.length - 1 ? state.currentIndex + 1 : 0;
    saveReadingProgress(pool[newIdx].id, newIdx);

    setState(prev => ({
      ...prev,
      currentIndex: newIdx,
      currentRepeat: 0,
      errorMessage: null,
    }));

    if (wasActive) {
      isActiveRef.current = true;
      const gen = ++playGenerationRef.current;
      runReadingLoopSafe(gen, newIdx);
    }
  }, [state.isActive, state.currentIndex, getReadingPool, runReadingLoopSafe]);

  useEffect(() => {
    goToPrevRef.current = goToPrevSentence;
    goToNextRef.current = goToNextSentence;
    stopReadingRef.current = stopReading;
  }, [goToPrevSentence, goToNextSentence, stopReading]);

  useEffect(() => {
    const currentGen = playGenerationRef.current;
    return () => {
      if (isActiveRef.current) {
        isActiveRef.current = false;
        playGenerationRef.current = currentGen + 1;
        geminiService.stop();
        geminiService.stopSpeechSynthesisKeepAlive();
        continuousAudioPlayer.deactivate();
        mediaSessionService.stopSilenceKeepAlive();
      }
    };
  }, []);

  const pool = getReadingPool();
  const currentSentence = pool[state.currentIndex] || null;
  const canGoPrev = pool.length > 1;
  const canGoNext = pool.length > 1;

  return {
    isDictationReadingActive: state.isActive,
    dictationReadingSentence: currentSentence,
    dictationReadingIndex: state.currentIndex,
    dictationReadingRepeat: state.currentRepeat,
    dictationReadingTotal: state.totalPlayed,
    dictationReadingError: state.errorMessage,
    dictationReadingPoolSize: pool.length,
    toggleDictationReading: toggleReading,
    startDictationReading: startReading,
    stopDictationReading: stopReading,
    goToPrevReadingSentence: goToPrevSentence,
    goToNextReadingSentence: goToNextSentence,
    canGoPrevReadingSentence: canGoPrev,
    canGoNextReadingSentence: canGoNext,
    REPEATS_PER_SENTENCE,
    // v3.1 第 1 项：把朗读池交给音频预缓存触发器（只读，不参与朗读循环任何逻辑）
    dictationReadingPool: pool,
  };
};

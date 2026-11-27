/**
 * v3.1 第 1 项：学习页音频预缓存触发器（下载版）。
 *
 * 对传入的句子池（顺序朗读池 = 当日新学 + 到期复习）在网好时把云端已有的音频提前落本地缓存，
 * 让弱网播放走本地命中，从源头绕开「云端取不回 → 是否生成」的判断。
 *
 * 触发时机：
 * - 进入学习页：延迟 PREFETCH_MOUNT_DELAY_MS 再启动，给首屏与数据同步让路
 * - 池子变化（学了新句 / 到期复习变化）：对新进池子的句子补取（已有定论的句子内部去重）
 * - 网络恢复（online 事件）：立即补取
 *
 * 约束：只走 audioPrefetchService（本地缓存 + 云端回收），绝不生成；离线、省流量模式不触发；
 * 离开页面即取消。任何失败静默，不影响任何功能。
 */
import { useEffect, useRef } from 'react';
import { Sentence } from '../../../types';
import { audioPrefetchService, PREFETCH_MOUNT_DELAY_MS } from '../../../services/audioPrefetchService';

export const useAudioPrefetch = (pool: Sentence[]): void => {
  const poolRef = useRef(pool);
  poolRef.current = pool;

  // 池子每次渲染都是新数组，用 id 序列做依赖，避免无谓的重复触发
  const signature = pool.map(s => s?.id || '').join(',');

  useEffect(() => {
    const trigger = () => audioPrefetchService.prefetch(poolRef.current);

    const mountTimer = setTimeout(trigger, PREFETCH_MOUNT_DELAY_MS);
    window.addEventListener('online', trigger);

    return () => {
      clearTimeout(mountTimer);
      window.removeEventListener('online', trigger);
      audioPrefetchService.cancel();
    };
  }, [signature]);
};

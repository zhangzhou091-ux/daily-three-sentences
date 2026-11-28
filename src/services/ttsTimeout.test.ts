/**
 * 弱网超时公共工具的单测：分段计时器 + 带超时的信号。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPhasedTimeout, runWithTimeoutSignal } from './ttsTimeout';

describe('createPhasedTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('arm(1000) 后推进 1000 毫秒：超时标记为真，信号已中止', async () => {
    const t = createPhasedTimeout();
    t.arm(1000);

    expect(t.isTimedOut()).toBe(false);
    expect(t.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);

    expect(t.isTimedOut()).toBe(true);
    expect(t.signal.aborted).toBe(true);
  });

  it('arm(1000) 后 disarm() 再推进 2000 毫秒：不超时、不中止', async () => {
    const t = createPhasedTimeout();
    t.arm(1000);
    t.disarm();

    await vi.advanceTimersByTimeAsync(2000);

    expect(t.isTimedOut()).toBe(false);
    expect(t.signal.aborted).toBe(false);
  });

  it('连续 arm(1000)、arm(1000)，只推进 1000 毫秒：只触发一次（没有两个定时器并存）', async () => {
    const t = createPhasedTimeout();
    t.arm(1000);
    t.arm(1000);

    // 只挂着一个定时器：arm 是「重新计时」，不是「再挂一个」
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);

    expect(t.isTimedOut()).toBe(true);
    expect(t.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('arm(1000) 后 disarm()，再 arm(5000)，推进 1000 毫秒：不触发（旧定时器已被清掉）', async () => {
    const t = createPhasedTimeout();
    t.arm(1000);
    t.disarm();
    t.arm(5000);

    await vi.advanceTimersByTimeAsync(1000);

    expect(t.isTimedOut()).toBe(false);
    expect(t.signal.aborted).toBe(false);

    // 新预算照常生效
    await vi.advanceTimersByTimeAsync(4000);

    expect(t.isTimedOut()).toBe(true);
    expect(t.signal.aborted).toBe(true);
  });
});

describe('runWithTimeoutSignal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('请求在预算内结束：返回结果，信号不中止，定时器被清掉', async () => {
    const outcome = await runWithTimeoutSignal(10000, async signal => {
      expect(signal.aborted).toBe(false);
      return 'ok';
    });

    expect(outcome).toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('请求卡住：到预算时信号被中止', async () => {
    const outcome = runWithTimeoutSignal(1000, signal =>
      new Promise<boolean>(resolve => {
        // 中止发生在推进定时器的那一拍，在这里读信号状态并带回结果
        signal.addEventListener('abort', () => resolve(signal.aborted), { once: true });
      })
    );

    await vi.advanceTimersByTimeAsync(999);
    // 差 1 毫秒还没到预算

    const resolvedBeforeDeadline = await Promise.race([outcome, Promise.resolve('pending')]);
    expect(resolvedBeforeDeadline).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('remainingMs ≤ 0：给已中止的信号，回调仍会被调用一次', async () => {
    let calls = 0;
    const seenAborted = await runWithTimeoutSignal(0, async signal => {
      calls += 1;
      return signal.aborted;
    });

    expect(calls).toBe(1);
    expect(seenAborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('请求卡住并以 AbortError 拒绝：异常原样抛出，定时器被清掉', async () => {
    const pending = runWithTimeoutSignal(1000, signal =>
      new Promise<string>((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })
    );
    // 断言必须先挂上再推进定时器：中止发生在推进的那一拍，之后才接会被当成没人处理的拒绝
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;

    expect(vi.getTimerCount()).toBe(0);
  });
});

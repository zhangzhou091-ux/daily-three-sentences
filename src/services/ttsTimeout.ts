/**
 * 弱网超时的公共工具：分段计时器、带超时的信号、各段预算常量。
 *
 * 向合成接口或云端存储要语音分两步：先收到响应头，再收到数据本身。
 * 原先的计时器在响应头到达时就停，数据卡住时会一直等。
 * 本文件给这两段各自计时。
 *
 * 纯工具文件，不引用任何其他模块（避免循环引用）。
 */

/** 读数据一段的预算（毫秒），所有方法共用。实测嫌短改这一个常量即可。 */
export const BODY_READ_TIMEOUT_MS = 30000;

/** 云端按路径 / 按哈希下载的单次预算（毫秒） */
export const CLOUD_DOWNLOAD_TIMEOUT_MS = 10000;

/** 云端存在性探测的单次预算（毫秒） */
export const CLOUD_EXISTENCE_PROBE_TIMEOUT_MS = 6000;

/**
 * 分段计时器：一个请求生命周期内复用同一个中止信号，按阶段重新计时。
 *
 * 用法：在外层 try 之前声明（catch / finally 里才读得到）。
 * - 请求发出前 arm(预算)，响应头到达后 disarm()
 * - 读数据前再 arm(预算)，读完 disarm()
 *
 * timedOut 只由计时器置真：其他原因的中止不会被误判成超时。
 * arm 与 disarm 都可重复调用。
 */
export function createPhasedTimeout() {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // 重新计时：先清掉上一个，避免两个定时器并存时旧的那个先到期把请求打断
  const arm = (budgetMs: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, budgetMs);
  };

  const disarm = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  return { signal: controller.signal, arm, disarm, isTimedOut: () => timedOut };
}

/**
 * 带超时的信号：remainingMs ≤ 0 时给一个已中止的信号（请求立即失败，不会发出）。
 * 请求正常结束后立即清定时器——不会在请求成功之后又误触发 abort。
 */
export const runWithTimeoutSignal = async <T>(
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

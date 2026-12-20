# 弱网超时修复方案（第二版 · 已被取代）

> **状态：已被 `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（第四版）取代，保留仅供对照。**
> 第四版保留了本版的两项改进（`timedOut` 布尔标记与外层秒数变量、`'blob' in r` 三态映射），并吸收了第三版的四处修正（公共分段计时器 `createPhasedTimeout`、`.download()` 是 3 处的口径、最坏时长约 90 秒），另修正了本版两处偏低的数据：最坏时长与各方法的真实时限表。
> **以第四版为准。**

- **状态**：方案定稿，未实施。行号以 2026-11-28 的代码为准。
- **前身**：`TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（v1）已被本文取代。v1 的 4 处必改与 13 处小问题已全部并入本文，文末「修订清单」列出与 v1 的逐条差异。
- **配套文件**：`TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_REVIEW.md`（审查报告，含全部实证记录）。

**边界规则不变**：确认云端有就不对计费引擎生成；确认没有就生成；无法确认就放行。本方案不触碰这条规则的判定逻辑，只给「无法确认」补上时间上限。

---

## 〇、本版相对 v1 的六处设计决策

| 决策 | 取法 | 理由 |
|---|---|---|
| 超时判定方式 | 用外层 `timedOut` 布尔标记，**不在 catch 里引用 `controller`** | `controller` 声明在 try 块内，catch 是兄弟块看不见（TS2304）；布尔标记同时解决 `adaptiveTimeout` 够不着的问题 |
| 计时器语义 | 覆盖「响应头 + 读数据」，**止于数据读完** | 播放期失败（自动播放被拒、播放超时、stop 打断）会被误判成超时；`loop=true` 时 finally 不执行 |
| 预算模型 | **两阶段**：响应头阶段用自适应预算（20/40/60 秒），数据阶段另给 20 秒 | 单阶段总预算下，good 网络只有 20 秒，长句会从「能成」变「超时」；两阶段不牺牲原有的响应头超时语义 |
| 清理时机 | 数据读完处 `finally` 清 + 函数级 `finally` 兜底 | 重试循环内抛错、循环内 `return` 会绕过内层 finally，计时器会悬空 |
| 下载预算函数 | `runWithTimeoutSignal` 抽到 `src/services/timeoutSignal.ts` 导出 | 现在是 `geminiService.ts` 模块私有（`:757`），两个引擎服务用不了 |
| 去重位置 | `useRef(Set)` 同步防重放 `SentenceList`，ManagePage 的 Set 作兜底 | state 是异步更新，挡不住同一 tick 的第二次点击；放 SentenceList 才能让 3.4 的断言落在同一层 |

---

## 步骤 0：抽出公共超时预算函数（新增，必做）

**文件**：新建 `src/services/timeoutSignal.ts`

```ts
/**
 * 带超时的信号：remainingMs ≤ 0 时给一个已中止的信号（请求立即失败，不会发出）。
 * 请求正常结束后立即清定时器——不会在请求成功之后又误触发 abort。
 * 约束：传给 fetch 的必须是短命信号（单次请求预算），否则调用方持有它时定时器不会释放。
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

/** 云端下载的单次预算（毫秒） */
export const CLOUD_DOWNLOAD_BUDGET_MS = 10000;
```

**改动**：`geminiService.ts:757-772` 的私有实现删除，改为 `import { runWithTimeoutSignal } from './timeoutSignal'`。守卫内 `:848`、`:854`、`:899` 三处调用行为不变。

---

## 步骤 1：合成接口计时器覆盖到读完数据（必做）

### 1.0 统一改造模板（四处一致）

每个方法按同一模板改：

1. **try 之前**声明三个变量（供 catch 与 finally 使用）：

```ts
    let timedOut = false;                                    // 计时器是否已触发
    let timeoutSeconds = BASE_SPEAK_TIMEOUT;                  // catch 里要用的秒数
    let timeoutId: ReturnType<typeof setTimeout> | null = null; // 供 finally 清理
```

2. **try 之内**把 `const controller` / `setTimeout` 换成可重置的计时器：

```ts
      const controller = new AbortController();
      const armTimer = (ms: number) => {
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, ms);
      };
      armTimer(timeoutSeconds);
```

3. **响应头到达后**把预算切换到数据阶段（写在 `await fetch(...)` 成功之后、重试循环的 `break` 之前）：

```ts
        response = await fetch(/* ... */);
        armTimer(BODY_READ_TIMEOUT_MS);   // 响应头已到，接下来只等数据
```

4. **删除**原来那处提前的 `clearTimeout(timeoutId)`。
5. **读数据处包 `try / finally`**，finally 里清计时器；边界严格止于「数据读完」，净化、缓存写入、播放全部留在计时器之外。
6. **错误响应体读取**要能被超时识别（不能用 `.catch(() => '')` 吞掉）：

```ts
        let errorText = '';
        try {
          errorText = await response.text();
        } catch (readErr) {
          if (timedOut) {
            return { success: false, error: `请求超时（${timeoutSeconds / 1000}秒），请检查网络连接` };
          }
          errorText = '';
        }
```

7. **catch 开头**判 `timedOut`，返回超时文案；**catch 之后补 finally** 兜底清计时器：

```ts
    } catch (err) {
      if (timedOut) {
        return { success: false, error: `请求超时（${timeoutSeconds / 1000}秒），请检查网络连接` };
      }
      /* 原有错误处理不变 */
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    }
```

**新增常量**（各引擎文件内，紧邻现有常量）：

```ts
/** 响应头到达后，读数据阶段的独立预算（毫秒） */
const BODY_READ_TIMEOUT_MS = 20000;
```

---

### 1.1 ElevenLabs `speak()`（`elevenLabsService.ts:635-913`）

| 位置 | 现状 | 改法 |
|---|---|---|
| `:686` 后（try 之前） | — | 新增 `timedOut` / `timeoutSeconds` / `timeoutId` 三个变量 |
| `:774` | `const adaptiveTimeout = getAdaptiveTimeout(networkQuality);` | 改为 `timeoutSeconds = getAdaptiveTimeout(networkQuality);`（外层变量，catch 要用） |
| `:775` | `const adaptiveRetries = ...` | 不变（只在 try 内用） |
| `:776-777` | `const controller` + `setTimeout` | 按 1.0 模板改成 `controller` + `armTimer(timeoutSeconds)` |
| `:793` | 日志里的 `${adaptiveTimeout}ms` | 改为 `${timeoutSeconds}ms` |
| `:795` 后 | — | 加 `armTimer(BODY_READ_TIMEOUT_MS);` |
| `:834` | `clearTimeout(timeoutId);` | **删除** |
| `:836`–`:884` | `!response` 判断 → 错误体读取 → `await response.blob()`（`:882`） | 整段包进 `try { ... } finally { if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; } }` |
| `:857` | `await response.text().catch(() => '')` | 按 1.0 第 6 条改写 |
| `:847` | `请求超时（${adaptiveTimeout / 1000}秒）` | 改为 `${timeoutSeconds / 1000}` |
| `:909`–`:913` | catch | 开头加 `if (timedOut) return { success: false, error: '请求超时（…秒），请检查网络连接' };`；catch 后补 finally 兜底 |
| `:892` / `:907` | `sanitizeTtsBlob` / `playAudioBlob` | **保持在计时器之外**（放在 finally 块之后） |

**注意**：`:823` 的 `return`（弱网断网时用陈旧缓存播放）会跳过 `:836` 起的 finally → 由函数级 finally 兜底清计时器；`:816`/`:819` 抛错同理。

### 1.2 MiniMax `speak()`（`minimaxTtsService.ts:639-797`）

| 位置 | 现状 | 改法 |
|---|---|---|
| `:638` 后（try 之前） | — | 新增三个变量，`timeoutSeconds` 初值 `SPEAK_TIMEOUT` |
| `:686-687` | `const controller` + `setTimeout(..., SPEAK_TIMEOUT)` | 改成 `controller` + `armTimer(timeoutSeconds)` |
| `:717` 后 | — | 加 `armTimer(BODY_READ_TIMEOUT_MS);` |
| `:719` | catch 内的 `clearTimeout(timeoutId);` | **删除**（否则响应头一到就清，读数据失去保护） |
| `:728-730` | `finally { clearTimeout(timeoutId); }` | **删除整个 finally**（它在 fetch 返回时就执行，正是要修的时点）；清理职责移交数据读取处与函数级 finally |
| `:732`–`:759` | `!response.ok` → 错误体 `response.json()`（`:735`）→ 主 `response.json()`（`:757`） | 整段包进 `try { ... } finally { 清计时器 }` |
| `:735` | 错误体读取包在 `try { } catch { }` 里 | catch 里若 `timedOut` 则返回超时文案 |
| `:721` | `请求超时，请检查网络连接后重试` | 保持不变（catch 与内层 catch 共用同一句） |
| `:793`–`:796` | 外层 catch | 开头加 `if (timedOut) return { success: false, error: '请求超时，请检查网络连接后重试' };`；catch 后补 finally 兜底 |

### 1.3 ElevenLabs `fetchAudioBlob()`（`elevenLabsService.ts:1102-1199`）

| 位置 | 现状 | 改法 |
|---|---|---|
| `:1107` | `options?: { checkCloudFirst?: boolean }` | 改为 `options?: { checkCloudFirst?: boolean; onTimeout?: () => void }` |
| `:1150` 前 | — | 新增三个变量（`timeoutSeconds` 初值 `BASE_SPEAK_TIMEOUT`） |
| `:1151-1152` | `const controller` + `setTimeout` | 改成 `controller` + `armTimer(timeoutSeconds)` |
| `:1167` 后 | — | 加 `armTimer(BODY_READ_TIMEOUT_MS);` |
| `:1169` | `clearTimeout(timeoutId);` | **删除** |
| `:1171`–`:1179` | `!response.ok` → `await response.blob()`（`:1177`） | 包进 `try { ... } finally { 清计时器 }` |
| `:1188` | `sanitizeTtsBlob` | 保持在计时器之外 |
| `:1195`–`:1199` | catch → `return null` | 开头加 `if (timedOut) { options?.onTimeout?.(); }`，其余照旧返回 `null`；catch 后补 finally 兜底 |

### 1.4 MiniMax `fetchAudioBlob()`（`minimaxTtsService.ts:986-1108`）

| 位置 | 现状 | 改法 |
|---|---|---|
| `:991` | `options?: { checkCloudFirst?: boolean }` | 改为 `options?: { checkCloudFirst?: boolean; onTimeout?: () => void }` |
| `:1033` 前 | — | 新增三个变量（`timeoutSeconds` 初值 `SPEAK_TIMEOUT`） |
| `:1034-1035` | `const controller` + `setTimeout` | 改成 `controller` + `armTimer(timeoutSeconds)` |
| `:1063` 后 | — | 加 `armTimer(BODY_READ_TIMEOUT_MS);` |
| `:1065` | `clearTimeout(timeoutId);` | **删除** |
| `:1067`–`:1073` | `!response.ok` → `await response.json()`（`:1072`） | 包进 `try { ... } finally { 清计时器 }` |
| `:1103` 起 | catch → 返回 `null` | 开头加 `if (timedOut) { options?.onTimeout?.(); }`；catch 后补 finally 兜底 |

### 1.5 时长

| 阶段 | ElevenLabs | MiniMax |
|---|---|---|
| 响应头 | 自适应 20 / 40 / 60 秒（`getAdaptiveTimeout` `:171-179`，good/medium/weak） | 30 秒（`SPEAK_TIMEOUT`） |
| 读数据 | 20 秒（`BODY_READ_TIMEOUT_MS`） | 20 秒 |
| 单次合成上限 | good 40 秒 / medium 60 秒 / weak 80 秒 | 50 秒 |

**回归影响**：good 网络下响应头超时仍是 20 秒（与现状一致，不回退）；新增的数据阶段预算独立，长句不会再因「20 秒总预算」被误杀。

### 1.6 新增用例（新文件 `src/services/ttsSynthesisTimeout.test.ts`）

桩：让 fetch 返回「响应头已到、数据流永不结束」的响应。

**前置条件（必须）**：mock `measureNetworkQuality()`，把网络质量固定为 `good`（否则 `speak()` 的响应头预算是 20/40/60 秒自适应，用例时限不可控、无法稳定断言）。桩需暴露可控的 `controller.abort()` 时机。

| 用例 | 断言 |
|---|---|
| ElevenLabs `speak`，数据卡住 | 在数据阶段时限内结束，`error` 含「请求超时」，不含「播放失败」 |
| MiniMax `speak`，数据卡住 | 同上，文案为「请求超时，请检查网络连接后重试」 |
| ElevenLabs `fetchAudioBlob`，数据卡住 | 在时限内返回 `null`，`onTimeout` 被调用 1 次 |
| MiniMax `fetchAudioBlob`，数据卡住 | 同上 |
| 对照：响应头一直不到 | 四个方法按各自响应头预算超时，文案与现状一致 |
| 对照：正常返回 | 四个方法照常成功 |
| 对照：播放期出错 | 播放失败仍报「播放失败」，**不得**被标成「请求超时」（守护 1.1 的边界） |

---

## 步骤 2：云端下载（必做）

### 2.1 包装器接上调用方的中止信号（`supabaseService.ts:48-76`）

现状：`:63` 写死 `signal: controller.signal`，调用方的信号被丢弃；`:65` 的 `clearTimeout` 在响应头到达时就执行，所以包装器自己的 30 秒**本来就不覆盖读数据期**（这正是缺陷本身）。

改法（整体替换函数体）：

```ts
// 带超时的 fetch 包装器
// 约束：调用方只应传短命信号（单次请求预算）——监听不摘除，长命信号会让监听累积。
export async function fetchWithTimeout(
  url: URL | RequestInfo,
  options: RequestInit,
  timeout: number = getSupabaseConfig().TIMEOUT
): Promise<Response> {
  const callerSignal = options.signal;

  // 调用方已中止：不发起网络请求，直接以 AbortError 结束
  if (callerSignal?.aborted) {
    const aborted = new Error('The operation was aborted.');
    aborted.name = 'AbortError';
    throw aborted;
  }

  const controller = new AbortController();
  let isTimeout = false;
  const timeoutId = setTimeout(() => {
    isTimeout = true;
    controller.abort();
  }, timeout);

  // 监听不摘除：响应头到达后响应体仍在读取，摘掉监听会让调用方中止无法中断读数据
  callerSignal?.addEventListener('abort', () => controller.abort(), { once: true });

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === 'AbortError' && isTimeout) {
      throw new Error(`请求超时 (${timeout}ms): ${url}`);
    }
    throw error;
  }
}
```

同时把 `fetchWithTimeout` 改为 `export`，供测试直接调用。

**要点**：
- 调用方已中止时**不发请求**（与 2.6 用例「原生 fetch 没被调用」一致，也与 v1 的 2.1 第 2 条一致）。
- 监听保留到请求结束，**不手动移除**；当前调用方传的都是预算函数新建的短命信号，成立。约束写成上面的注释。
- 包装器自身 30 秒仍只管响应头；读数据期的上限由各调用点的 10 秒预算提供。

### 2.2 `get()` 加中止信号（`ttsCloudCacheService.ts:396-434`）

```ts
  async get(
    text: string,
    voice: string,
    engine: TTSEngineType,
    modelId?: string,
    signal?: AbortSignal
  ): Promise<Blob | null> {
    ...
      const { data, error } = await client.storage
        .from(BUCKET_NAME)
        .download(path, {}, signal ? { signal } : undefined);
```

与 `:496` 的写法保持一致；不传信号时行为不变。

### 2.3 十处下载各加 10 秒预算

**清单（口径澄清）**：5 个单点 + 1 组 5 个调用点 = **10 个调用点**，不是 6 个。

| 位置 | 现状 | 改法 |
|---|---|---|
| `geminiService.ts:624`（播放第一步，ElevenLabs 登记路径） | `downloadByPath` | 见下方代码 |
| `geminiService.ts:635`（播放第一步，MiniMax 登记路径） | 同上 | 同上 |
| `geminiService.ts:1242`（取音频，ElevenLabs 登记路径） | 同上 | 同上 |
| `geminiService.ts:1252`（取音频，MiniMax 登记路径） | 同上 | 同上 |
| `ttsCloudCacheService.ts:963`（`getAnyEngine`，产品代码暂无调用方） | 同上 | 同上 |
| `elevenLabsService.ts:739`、`:754`、`:1142` | `ttsCloudCacheService.get(...)` | 套 10 秒预算并传信号 |
| `minimaxTtsService.ts:667`、`:1025` | `ttsCloudCacheService.get(...)` | 同上 |

**单点写法（务必映射返回值）**：

```ts
      const dl = await runWithTimeoutSignal(CLOUD_DOWNLOAD_BUDGET_MS, (s) =>
        ttsCloudCacheService.downloadByPathDetailed(cloudPathEl, s)
      );
      const cloudBlob = 'blob' in dl ? dl.blob : null;
```

`downloadByPathDetailed` 返回三态 `{ blob }` / `{ notFound: true }` / `{ error: true }`；信号被中止时它返回 `{ error: true }`（`:514`），**这个对象是真值**，直接当 `Blob` 用会走进成功分支。映射方式与守卫现成写法 `geminiService.ts:848-851` 一致。

**`get()` 调用点写法**（`get` 返回 `Blob | null`，可直接用）：

```ts
      const cloudBlob = await runWithTimeoutSignal(CLOUD_DOWNLOAD_BUDGET_MS, (s) =>
        ttsCloudCacheService.get(trimmedText, voiceId, 'elevenlabs', modelId, s)
      );
```

**语义说明**：`get()` 超时 → 视为「无法确认云端有没有」→ 按边界规则放行生成。这是 v1 就有的行为，本步只是给它加上时间上限，不改变判定。

### 2.4 可选：跳过守卫刚试过的哈希路径

`ttsCloudCacheService` 内记一张「最近失败」表（路径 → 时间戳），下载因超时或出错失败时写入；`get()` 开头查到同一路径 10 秒内失败过就直接返回 `null`。不加参数，不改调用方。收益：最坏时长各省 10 秒。不做不影响正确性。

### 2.5 最坏时长（网络卡死时，修正后）

| 入口 | 修复前 | 修复后 | 做 2.4 后 |
|---|---|---|---|
| 学习页点发音（`geminiService.speak`） | 一直等 | 登记路径 10 → 守卫 10 → `get()` 10 → 合成 40（EL）/ 50（MM），**合计约 60–70 秒** | 约 50–60 秒 |
| 默写朗读的取音频（`fetchAudioBlob`，外层 15 秒竞速） | 界面 15 秒放弃，后台链路一直挂着 | 界面不变；后台链路约 60–70 秒内结束 | 约 50–60 秒 |
| 管理页点生成（引擎 `fetchAudioBlob`） | `get()` 可一直等 | `get()` 最多 10 秒，之后进合成，合计约 50–60 秒 | 不变 |

说明：默写朗读的外层竞速（`useDictationReading.ts:199-209`）只是不等结果，不会中止后台链路。

### 2.6 新增用例（新文件 `src/services/supabaseFetchWrapper.test.ts`）

用真实 Supabase 客户端，把项目的包装器挂到 `global.fetch`，原生 `fetch` 用桩替换并记录它收到的信号。

| 用例 | 断言 |
|---|---|
| 调用方中止 | 发到网络层的信号变为已中止 |
| 调用方一开始就中止 | **原生 `fetch` 没被调用**（2.1 已实现「不发请求」） |
| 不传信号 | 行为不变：响应头超时仍是 30 秒 |
| 响应头已到、调用方中止 | 读数据的 Promise 在中止后结束（用真实 HTTP server 或可控流验证） |

在 `ttsCloudCacheService.test.ts` 加：

| 用例 | 断言 |
|---|---|
| `get()` 传信号 | 桩客户端的 `download` 收到 `{ signal }` |
| `get()` 不传信号 | `download` 的第三个参数为空 |

在 `geminiService.guard.test.ts` 加：

| 用例 | 断言 |
|---|---|
| 播放第一步的登记路径下载卡住 | 10 秒后进入下一步 |
| 取音频的登记路径下载卡住 | 同上 |

---

## 步骤 3：管理页「生成中」按句子记录 + 去重（建议做）

### 3.1 `SentenceList.tsx`（`:271-325`）

1. `:273-274` 两个状态合并为：

```ts
  const [generating, setGenerating] = useState<Map<string, TTSEngine>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
```

2. `:160` 改为 `generating.has(s.id)`；`:164` 的引擎名改为 `generating.get(s.id)`；`:182` 的判断改为 `generating.has(s.id)`。

3. 删除 `:296-309` 的 30 秒定时器 effect。**注意**：该 effect 里的「缓存出现即清 generating」（`:298-303`）会一并被删——这是有意的：新 `finally` 已覆盖「请求结束即清」，缓存先出现时也会在 `onUpdate()` 刷新后由 finally 清掉。

4. `handleGenerateClick`（`:320-325`）改为异步，并加**同步级**防重：

```ts
  const handleGenerateClick = async (engine: TTSEngine, s: Sentence) => {
    setEnginePopupId(null);
    if (inFlightRef.current.has(s.id)) return;   // ref 更新不排队，同一 tick 的第二次点击会被拦下
    inFlightRef.current.add(s.id);
    setGenerating(prev => new Map(prev).set(s.id, engine));
    try {
      await onGenerateAudio?.(s, engine);
    } finally {
      inFlightRef.current.delete(s.id);
      setGenerating(prev => {
        if (!prev.has(s.id)) return prev;
        const next = new Map(prev);
        next.delete(s.id);
        return next;
      });
    }
  };
```

5. `SentenceListProps`（`:11`）的类型改为：

```ts
  onGenerateAudio?: (sentence: Sentence, engine: TTSEngine) => void | Promise<void>;
```

### 3.2 `ManagePage.tsx`（`:263-338`）

1. 加 `const generatingIdsRef = useRef<Set<string>>(new Set());`（兜底，SentenceList 已做同步防重）。
2. `generateSentenceAudio` 开头判重并入集合，**整个函数体**包进 `try / finally` 在 finally 里删除集合项——现有代码有多个提前 `return`（`:270`、`:274`、`:289`、`:294`、`:308`、`:317`），必须全部纳入 finally，否则集合项永远删不掉、该句再也不能生成。
3. `onGenerateAudio` 总是返回 Promise：现有函数已是 `async`，`async` 函数总是返回 Promise，**无需改实现**，只需类型允许（见 3.1 第 5 条）。

### 3.3 超时提示（`ManagePage.tsx:304-333`）

```ts
      let timedOut = false;
      if (engine === 'elevenlabs') {
        ...
        blob = await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId, undefined, {
          checkCloudFirst: true,
          onTimeout: () => { timedOut = true; },
        });
      } else {
        ...
        blob = await minimaxTtsService.fetchAudioBlob(text, apiKey, voiceId, undefined, {
          checkCloudFirst: true,
          onTimeout: () => { timedOut = true; },
        });
      }

      if (blob) {
        ...
      } else {
        showToast(timedOut ? '网络慢，生成超时，请稍后重试' : '语音生成失败，请检查 API Key 和网络连接', 'error');
      }
```

### 3.4 新增用例（新文件 `src/components/manage/SentenceList.test.tsx`）

| 用例 | 断言 |
|---|---|
| 请求未结束时推进 31 秒 | 仍显示「生成中」（30 秒定时器已删，且 finally 未触发） |
| 请求结束 | 「生成中」消失 |
| 两句同时生成 | 两句都显示「生成中」 |
| 1 秒内连点两次 | 处理函数只被调 1 次（防重在 SentenceList 内，断言落在同一层，成立） |
| 处理函数抛错 | 「生成中」消失（finally 清理） |

---

## 步骤 4：修正测试的计时器推进量（可选，但只需改一处）

`elevenLabsService.test.ts` 的 `:460-462`：`advanceTimersByTimeAsync(100)` → `(600)`。

**只有这一处必改**：该用例 3 次重试全失败，需要 200 + 400 + 600 三段退避都推进到。
`:422-424` 与 `:531-533` 两条第 3 次尝试即成功（只需 200 + 400），今天已经推进到了；改成 600 无害但非必需。

原因：重试间隔是 200、400、600 毫秒递增（`elevenLabsService.ts:506`、`:517`），测试只推进到 700 毫秒，第三次重试没被触发，等到 5 秒超时。

影响：ElevenLabs 存量失败从 7 条降到 5 条，剩下 5 条是缺「数据为空换读法」的实现，要单独判断。

---

## 步骤 5：补两处同型缺陷（新增，建议做）

与步骤 1 同一个模式（响应头一到就清计时器，随后读数据不受限），方案 v1 未覆盖：

### 5.1 ElevenLabs `fetchVoices()`（`elevenLabsService.ts:916-955`）

- `:926-927` 改成 `controller` + `armTimer(8000)`；fetch 成功后 `armTimer(BODY_READ_TIMEOUT_MS)`。
- `:937` 的 `clearTimeout(timeoutId)` 删除。
- `:939`–`:951`（含 `:944` 的 `await response.json()`）包进 `try / finally` 清计时器。
- catch 里若 `timedOut`：记一条 warn 并返回预设列表 `POPULAR_VOICES`（保持现有降级行为），不抛错。

### 5.2 MiniMax `validateApiKey()`（`minimaxTtsService.ts:826-908`）

- `:833-834` 改成 `controller` + `armTimer(VALIDATE_TIMEOUT)`；fetch 成功后 `armTimer(BODY_READ_TIMEOUT_MS)`。
- `:864` 的 `clearTimeout(timeoutId)` 删除。
- `:866`–`:886`（含 `:867`、`:878` 的 `await response.json()`）包进 `try / finally` 清计时器。
- catch（`:898`）里已有 `AbortError → '验证请求超时，请检查网络连接'`（`:899-901`），**无需新增文案**，只要计时器覆盖到读完数据即可。

---

## 实施顺序

**步骤 0 → 步骤 1 → 步骤 2 → 步骤 3 → 步骤 5 → 步骤 4**（步骤 4 放最后，因为它只是测试修正，不影响产品行为）。

每步做完先跑对应用例，再进下一步。

---

## 验证标准

- 步骤 0–3、5 的新增用例全部通过。
- 现有用例计数不变：守卫 38、云缓存 31（加新用例前）、播放失败 5、占位符存储 5、占位符合并 6、管理页 1。
- 类型检查仍只有两类已知错误（`useRandomListening.test.ts` 缺导出、`elevenLabsService.test.ts` 访问私有成员）。
- 存量失败不变：保活 6 条、ElevenLabs 7 条、随机听力 4 条、学习页 1 条、本地存储测试加载失败。做了步骤 4 则 ElevenLabs 变为 5 条。
- 实施期间临时文件用完即删，工作区不留 `__audit`、`__repro`、`__probe` 前缀的文件。

---

## 不在本轮

- 5 条缺「数据为空换读法」的用例：补实现还是删用例，单独决定。
- `supabase/functions/minimax-tts/index.ts`：前端没有调用，是否还部署着本地看不出。
- 存在性探测无法确认即放行：已定边界，维持。本方案给探测加了 6 秒上限（`geminiService.ts:899-901` 已有），探测失败会归 `unknown` → 放行，不会卡死。

---

## 附：与 v1 的修订清单

| v1 的问题 | 本版处理 |
|---|---|
| 四个 catch 里引用 `controller`（编译不过，TS2304） | 改用外层 `timedOut` 布尔标记，`controller` 留在 try 内不动；`adaptiveTimeout` 也改为外层 `timeoutSeconds`，一并解决 |
| 包裹范围盖到 `:912`/`:797`/`:1198`（含播放） | 边界收紧到「读完数据即止」，播放/净化/缓存在计时器之外；补函数级 finally 兜底 |
| 2.3 把三态返回值当真值 | 明确映射 `'blob' in dl ? dl.blob : null`，并指明与守卫 `geminiService.ts:848-851` 同写法 |
| 3.4 去重断言与 3.2 实现位置错配 | 防重下移到 `SentenceList`（ref 级同步防重），断言位置随之成立；ManagePage 的 Set 作兜底 |
| 「所有提前返回都会经过 finally」 | 补函数级 finally；指出 `:823`、`:816`、`:819` 三条绕过路径 |
| 「错误响应读取不用单独处理」 | 给出显式改写，超时能被识别并返回超时文案 |
| 2.5「约 40 秒」 | 修正为约 60–70 秒（合成阶段本身还要 40–50 秒） |
| 2.1 第 7 条「不让它覆盖读数据期」 | 改为陈述现状：包装器 30 秒**本来就不覆盖**读数据期 |
| 2.6「调用方一开始就中止 → fetch 没被调用」 | 改实现使其成立：已中止则直接抛 AbortError，不发起请求 |
| 「六处」口径含混 | 改为「5 个单点 + 1 组 5 个调用点 = 10 个调用点」 |
| 2.1「监听不手动移除不会堆积」 | 保留结论，加注释约束「只传短命信号」 |
| 3.1 删 `:296-309` 的连带影响 | 写明「缓存出现即清 generating」是有意丢弃 |
| `ttsCloudCacheService.ts:527` 行号 | **v1 行号正确**（`:527` 就是 `downloadViaPublicUrl` 的方法签名），此前审查报告里的「应为 :528」一条作废 |
| 未评估 good 网络 20 秒回归风险 | 改为两阶段预算：响应头自适应 20/40/60 秒 + 数据阶段 20 秒 |
| 1.6 用例缺前置条件 | 明确要求 mock `measureNetworkQuality()` 固定网络质量，并补一条「播放期出错不得被标成超时」的守护用例 |
| 遗漏 `fetchVoices`、MiniMax `validateApiKey` | 补为步骤 5 |
| （新增）`runWithTimeoutSignal` 不可复用 | 补为步骤 0，抽出 `src/services/timeoutSignal.ts` |

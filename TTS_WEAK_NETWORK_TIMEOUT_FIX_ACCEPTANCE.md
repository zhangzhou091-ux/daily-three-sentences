# 弱网超时修复 —— 实施验收报告

**验收对象**：`TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md` 第七版方案（2026-11-28 实施）
**验收方式**：逐条比对方案文字与实际代码 + 实跑测试/类型检查 + 真实 HTTP 机制实证
**验收日期**：2026-11-28
**结论**：**通过，可交付。** 步骤 0→4 全部落地，未发现本次修复引入的新问题或新 bug。

---

## 一、总体结论

| 维度 | 结论 |
|---|---|
| 方案完整性 | 步骤 0 / 1 / 2 / 3 / 4 全部实施，与方案文字逐条一致 |
| 计时边界 | 响应头段与读数据段分别计时，播放阶段不计时（播放失败不会误报超时） |
| 作用域 | `createPhasedTimeout()` 一律声明在 `try` 之外，`catch` / `finally` 可达，无 `TS2304` |
| 三态返回 | `downloadByPathDetailed` 的 `{blob}/{notFound}/{error}` 用 `'blob' in r` 判别，无真值陷阱 |
| 去重 | 列表层 `useRef(Set)` 同步拦截 + 管理页第二层 `useRef(Set)`，同 tick 连点被拦住 |
| 边界不变量 | 确认云端存在 ⇒ 不调计费引擎；确认不存在 ⇒ 生成；无法确认 ⇒ 放行（fail-open） |
| 测试 | 232 条，216 通过，16 失败 —— **16 条全部为改动前存量失败**，无新增失败 |
| 类型检查 | 13 个错误，全部落在两类已知项（与改动前一致） |
| 临时文件 | 工作区无 `__probe` / `__audit` / `__repro` 残留 |

---

## 二、逐步骤实施核对

### 步骤 0：公共超时工具

| 要求 | 实际 | 判定 |
|---|---|---|
| 新增 `src/services/ttsTimeout.ts` | 71 行，纯工具、不引用其他模块，无循环引用 | ✅ |
| `BODY_READ_TIMEOUT_MS = 30000` | `ttsTimeout.ts:12` | ✅ |
| `CLOUD_DOWNLOAD_TIMEOUT_MS = 10000` | `ttsTimeout.ts:15` | ✅ |
| `CLOUD_EXISTENCE_PROBE_TIMEOUT_MS = 6000` | `ttsTimeout.ts:18` | ✅ |
| `createPhasedTimeout()` 提供 `arm` / `disarm` / `isTimedOut` | `ttsTimeout.ts:30-50` | ✅ |
| `arm()` 先清旧定时器（幂等） | `ttsTimeout.ts:37` `if (timer) clearTimeout(timer);` | ✅ |
| `timedOut` 只由计时器置真 | `ttsTimeout.ts:39`，其他原因的中止不误判超时 | ✅ |
| 迁移并导出 `runWithTimeoutSignal()` | 定义在 `ttsTimeout.ts:56`；原 `elevenLabsService` 内的旧定义已无残留（全局仅一处定义） | ✅ |
| 新增 `ttsTimeout.test.ts` | 8 条用例（方案要求 4 条，多写 4 条），全部通过 | ✅ |

### 步骤 1：合成接口六个方法

预算口径与方案 1.0 表格逐格一致：

| 方法 | 响应头预算 | 数据预算 | 总时限 | 代码位置 | 判定 |
|---|---|---|---|---|---|
| ElevenLabs `speak` | 20 / 40 / 60 秒（自适应） | 30 秒 | 50 / 70 / 90 秒 | `elevenLabsService.ts:689, 803, 876, 905` | ✅ |
| MiniMax `speak` | 30 秒 | 30 秒 | 60 秒 | `minimaxTtsService.ts:641, 693, 740, 769` | ✅ |
| ElevenLabs `fetchAudioBlob` | 20 秒 | 30 秒 | 50 秒 | `elevenLabsService.ts:1186, 1188, 1213` | ✅ |
| MiniMax `fetchAudioBlob` | 30 秒 | 30 秒 | 60 秒 | `minimaxTtsService.ts:1068, 1070, 1109` | ✅ |
| ElevenLabs `fetchVoices` | 8 秒 | 30 秒 | 38 秒 | `elevenLabsService.ts:954, 956, 973` | ✅ |
| MiniMax `validateApiKey` | 15 秒 | 30 秒 | 45 秒 | `minimaxTtsService.ts:852, 855, 889, 904` | ✅ |

关键实现细节核对：

- **错误体也是「读数据」**：ElevenLabs `speak` 在 `:876-879`、MiniMax `speak` 在 `:740-748`、MiniMax `validateApiKey` 在 `:904-917` 都对错误体单独计时并补了 `t.isTimedOut()` 分支 —— 被中止时用户看到的是「请求超时」而不是「API 错误（状态码）」。✅
- **播放阶段不计时**：所有 `t.disarm()` 都在 `blob()` / `json()` 之后、`playAudioBlob()` 之前；播放失败落到「播放失败」，不会被误报成超时。✅
- **不用改的两个方法**：ElevenLabs `validateApiKey`（`:1030` 仍是原 `AbortController`）—— 方案 1.7 已判定它只看状态码不读数据，实施与方案一致。✅
- **`finally { t.disarm(); }`**：六个方法全部到位，无定时器泄漏。✅

### 步骤 2：云端下载

| 要求 | 实际 | 判定 |
|---|---|---|
| `supabaseService` 转发调用方 signal | `:55` 取 `options.signal`；`:58-60` 已中止则直接抛 AbortError；`:70` 监听 abort 并转中止内部 controller | ✅ |
| 监听器不摘除 | `:69` 注释说明：响应头到达后 body 仍在读，摘掉监听会让调用方中止无法中断读数据 | ✅ |
| 超时与调用方中止可区分 | `:81` 仅当自身超时才转「请求超时 (Nms)」，调用方中止时原样抛 AbortError | ✅ |
| `get()` 加 signal | `ttsCloudCacheService.ts:400-405` 签名 `(text, voice, engine, modelId?, signal?)` | ✅ |
| `downloadByPathDetailed` / `downloadViaPublicUrl` / `verifyFileExistsDetailed` 加 signal | `:491` / `:536` / `:824`，底层 `.download(path, {}, signal ? { signal } : undefined)` 与 `fetch(url, { signal })` | ✅ |
| 三态映射 | `:479` `return 'blob' in result ? result.blob : null;` —— 无真值陷阱 | ✅ |
| 5 个单点 + 1 组 5 个调用点 | `elevenLabsService.ts:760, 777, 1176`；`minimaxTtsService.ts:670, 1058`；`geminiService.ts:625, 638, 1226, 1238` | ✅ |
| 存在性探测 6 秒 | `ttsCloudCacheService.ts:927`（管理页路径也覆盖到）、`geminiService.ts:883` | ✅ |
| 登记查询 10 秒 | `cloudAudioPaths.ts:89` `runWithTimeoutSignal(LOOKUP_TIMEOUT_MS=10000, ...)` + `.abortSignal(signal)` | ✅ |
| 空 client 守卫 | `cloudAudioPaths.ts:83`、`geminiService.ts:1369` | ✅ |

> **实施与方案的一处偏差（已在方案「实施记录」中登记，实现等价）**：方案 2.3 原文要求调用点改调 `downloadByPathDetailed` 并在调用点显式映射三态；实际实施给 `downloadByPath` 加了可选 `signal` 参数，三态→`Blob | null` 的映射仍收在 `downloadByPath` 内部完成。效果相同，且不破坏守卫用例靠方法名区分「耐心下载 / 快速取回」的约定。✅

### 步骤 3：管理页去重

| 要求 | 实际 | 判定 |
|---|---|---|
| 列表组件按句子记录 + 同步去重 | `SentenceList.tsx:282` `inFlightRef = useRef(new Set<string>())`；`:312-313` 在 `setGenerating` **之前**判重并登记 | ✅ |
| 状态用不可变 Map 更新 | `:274` `useState<Map<string, TTSEngine>>`；`:314` `new Map(prev).set(...)` | ✅ |
| 请求结束必然清标记 | `:320-327` `finally` 里 `delete` + 清理状态 | ✅ |
| 管理页第二层去重 | `ManagePage.tsx:264` `generatingIdsRef`；`:351-357` 判重 / 登记 / `finally` 清理 | ✅ |
| 去掉旧的 30 秒兜底定时器 | `SentenceList.tsx:298-299` 已注明原因：各段现在都有各自预算，不会无限等 | ✅ |
| 新增 `SentenceList.test.tsx` | 5 条用例，全部通过 | ✅ |

### 步骤 4：修正测试计时器推进量

`elevenLabsService.test.ts:463` 已由 `advanceTimersByTimeAsync(100)` 改为 `(600)`（行号因新增注释下移一行）。

实测效果：**该文件失败数由 7 条降为 5 条**，且降下的正是两条依赖播放重试计时的用例。方案要求的「只有 `:460-462` 必改、另两处改了无害但非必需」成立。✅

---

## 三、测试与类型检查

### 全量测试（`npx vitest run`）

```
Test Files  5 failed | 14 passed (19)
     Tests  16 failed | 216 passed (232)
```

### 16 条失败的逐条归因 —— **全部为改动前存量失败**

| 文件 | 条数 | 归因 | 是否本次引入 |
|---|---|---|---|
| `audioKeepAlive.test.ts` | 6 | 静音保活 / iOS 连续播放器，与语音超时链路无关 | 否 |
| `elevenLabsService.test.ts` | 5 | iOS `arrayBuffer` 降级（详见第五节） | 否 |
| `useRandomListening.test.ts` | 4 | `__randomListeningTestUtils` 未导出（与 `tsc` 同源错误） | 否 |
| `StudyPage.test.tsx` | 1 | 跨天切换默写记录，与语音超时链路无关 | 否 |
| `localStorageService.test.ts` | 1 | 文件级加载失败（`getSettings` 为 undefined） | 否 |

**判定依据**：改动前的实测失败清单里，ElevenLabs 文件为 7 条且其中 5 条正是这 5 条 `arrayBuffer` 用例（与本次改动的计时器推进量无关）；步骤 4 只降下了其中两条。其余四个文件的失败内容与语音超时链路无任何交集。

### 类型检查（`npx tsc --noEmit`）

13 个错误，全部落在方案「验证标准」列明的两类已知项：

- `useRandomListening.test.ts(3,10)` —— 缺 `__randomListeningTestUtils` 导出（1 处）
- `elevenLabsService.test.ts` —— 访问 `MockAudio` 的私有成员 `_src`（12 处）

**新增代码未引入任何类型错误**，方案中曾重点提示的 `TS2304`（`try` 内声明的 `controller` 在 `catch` 中不可见）未出现。

---

## 四、机制实证（真实 HTTP，非模拟）

用真实 `http.Server` 制造「响应头立即到达、数据永不结束」，配合与产品代码逐字等价的分段计时器：

```
[1] 响应头到达, 耗时 23 ms | isTimedOut = false
[2] 进入读数据阶段 | isTimedOut = false
[3] body 读取结局 = rejected:AbortError | 总耗时 1029 ms | isTimedOut = true
[4] signal.aborted = true
*** PASS: 数据卡住被分段计时器成功中断 ***
```

结论：**数据卡住确实会被 `AbortController.abort()` 打断，而不是无限等待**。这正是本次修复要解决的核心问题，已在真实网络栈上验证成立。

补充：`src/services/ttsSynthesisTimeout.test.ts` 用 `'stuck'` 模式（永远不来，直到被请求中止并以 AbortError 结束，与真实 `fetch` 一致）独立复现了同一行为，11 条用例全部通过，其中包含 4 条对照用例（正常返回、数据慢但在 30 秒内读完、响应头一直不到、播放被浏览器拒绝），确认**计时器不会误伤正常请求与播放**。

---

## 五、发现的问题

### 5.1 存量问题（与本次修复无关，但建议单独立项）

**① ElevenLabs 缺少 iOS `arrayBuffer` 降级（5 条用例长期失败）**

`elevenLabsService.ts` 的 `speak()` 与 `fetchAudioBlob()` 中**不存在任何 `arrayBuffer` 降级逻辑**（全文件仅 `:301` 的 `decodeAudioData` 内部用到 `arrayBuffer`），而 `elevenLabsService.test.ts` 有 5 条用例专门断言「`response.blob()` 返回空或抛异常时降级到 `arrayBuffer()`」。

经比对改动前的实测失败清单，这 5 条在修复前同样失败 —— **产品代码从未实现该降级，测试超前于实现**，不是本次修复删掉的。

风险：iOS Safari 上 `response.blob()` 可能返回空 Blob，届时会直接命中 `if (!blob || blob.size === 0) return null` / 「未收到音频数据」，iOS 端合成会失败。**建议单独立项补上该降级**（与本次弱网超时修复是两条独立的事）。

**② `useRandomListening.test.ts` 缺测试工具导出**

`useRandomListening.ts` 未导出 `__randomListeningTestUtils`，导致 4 条用例失败 + 1 个 `tsc` 错误。存量问题。

**③ `audioKeepAlive` / `StudyPage` / `localStorageService` 的 11 条存量失败**

与语音链路无关，存量问题。

### 5.2 环境问题（非代码）

**④ 整轮测试偶发「文件整块未执行」**

整轮 `vitest run` 偶发出现测试文件数从 19 掉到 17~18、用例数从 232 掉到 157~196，日志中伴随：

```
Error: EPERM: operation not permitted, open
'C:\Users\ADMINI~1\AppData\Local\Temp\<随机目录>\web\40b9f1f37d5bd759c353e90078138580f67eb091'
```

该堆栈全部位于 `node_modules/vitest/dist/chunks/resolveConfig*.js` 的 `Proxy.fetch → writeFile`，是 **vitest 自身往 Windows 临时目录写进程间通信文件被拒绝**（文件锁 / 安全软件），导致 worker 池中止、整批文件没跑。

已排除与本次修复的关联：

- 单独跑 `elevenLabsService.test.ts` 连跑 3 次，结果**恒为 1 failed / 5 条失败**，完全稳定；
- 单独跑新增的 `ttsTimeout.test.ts` + `ttsSynthesisTimeout.test.ts` 连跑 3 次，第 3 次同样触发 EPERM 并掉 1 个文件 —— **同样的错误在本次新增的文件上也会发生**，且错误发生在 vitest 内部而非任何业务代码。

改动前的基线连跑也出现过同一现象（13/14 个文件的波动）。**属环境性问题，不影响本次修复的验收结论**；如需稳定统计，建议给 vitest 配置 `cacheDir` / `pool: 'forks'` 或关闭 browser 相关通道，并排查占用 `%TEMP%` 的进程。

### 5.3 知晓即可（不构成缺陷）

`supabaseService.fetchWithTimeout` 的 `caller?.addEventListener('abort', ..., { once: true })` 会随请求次数累积监听器。当前所有调用方的 signal 都是**单次性**的（`runWithTimeoutSignal` 每次新建 controller；`createPhasedTimeout` 的 controller 最多被 `speak` 的重试循环复用 3 次），累积有界且无害。方案注释已写明这一约束，保留现状即可。

---

## 六、边界不变量复核

方案的核心业务规则 —— **确认云端有就不对计费引擎生成；确认没有就生成；无法确认就放行** —— 逐处核对通过：

| 情形 | 判定点 | 行为 | 判定 |
|---|---|---|---|
| 云端确认存在（存在性探测 `'exists'`） | `geminiService.ts:887-891` | `rememberCloudBlocked` + 返回 `CLOUD_AUDIO_BLOCKED_ERROR`，不调合成接口 | ✅ |
| 云端确认存在（下载成功但播放失败） | `elevenLabsService.ts:773, 792`；`minimaxTtsService.ts:685`；`geminiService.ts:960-961` | 返回 `CLOUD_AUDIO_PLAY_FAILED_ERROR`，**不调合成接口**（避免云端已有仍重复计费） | ✅ |
| 云端确认不存在（`'notFound'`） | `geminiService.ts:858-869` | 放行生成，并清除孤儿登记元数据 | ✅ |
| 无法确认（`'unknown'` / 探测超时 / 整体异常） | `geminiService.ts:903-908` | 放行（fail-open） | ✅ |
| 管理页人工生成 + 云端状态无法确认 | `ManagePage.tsx:287-290` | 明确阻止，而非当作「没有」放行重复生成 | ✅ |
| 页面层识别 | `StudyPage.tsx:517` | 按两个常量精确识别，提示文案正确 | ✅ |

文案分支无混用：数据卡住 → 「云端已有语音，当前信号差无法取回」；已取回但播不了 → 「云端已有语音，本次无法播放」。两文案在 `ttsGuardMessages.ts` 单一出处，服务层与调度层共用。

---

## 七、遗留风险（方案已明示，本轮不处理）

1. 语音链路以外的 Supabase 查询（同步、登录等）读数据仍无上限 —— 包装器挂在整个客户端上，本轮只给语音链路的登记查询加了预算。
2. `ttsCloudCacheService.put` 的上传队列读响应数据无上限 —— 后台任务，不影响用户等待。
3. 读数据统一 30 秒预算：按 2 MB / 70 KB/s ≈ 29 秒估算。能成功的请求改完不会变超时，只有数据段卡住超 30 秒才会被切断。
4. `geminiService.ts:734` 与 `ttsTimeout.ts:18` 各有一份 `CLOUD_EXISTENCE_PROBE_TIMEOUT_MS`（值同为 6000）。目前无害，但后续改动需同步两处，建议后续收敛为单一出处。

---

## 八、验收意见

**准予交付。** 本次修复完整落地了方案的步骤 0→4，计时边界、作用域、三态判别、双层去重、边界不变量五项关键不变量均经实码核对通过；核心机制已在真实 HTTP 栈上实证；测试与类型检查未新增任何失败或错误。

建议在本次之外单独立项处理：① ElevenLabs 的 iOS `arrayBuffer` 降级缺失（真实功能风险）；② `useRandomListening` 测试工具导出；③ vitest 的 Windows 临时目录 EPERM（影响测试统计的稳定性，非产品问题）。

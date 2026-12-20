# 《弱网超时修复方案（详细版）》审查报告

- **审查对象**：`TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（2026-11-28 07:21，状态：方案，未实施）
- **审查方式**：只读复核。逐行读码 + 四类实证（`tsc` 单独编译最小复现、真实 HTTP server 实验、`vitest` 逐处消融、`supabase-js` 源码通读）
- **代码改动**：本次审查**未改动任何产品代码**；临时探针文件已全部删除，工作区无 `__probe` / `__audit` / `__repro` 残留

---

## 一、总评

方案的技术判断和技术路线**都成立**：fetch 的响应头与响应体是两段独立耗时，现有计时器在响应头到达即停，这是真实缺陷；让计时器覆盖到读完数据、并把调用方的中止信号接进 Supabase 包装器，是正确的修法。

但**按现文照抄会编译不过**，另有三处逻辑倒置、一处断言与实现错配，以及两处同型缺陷被遗漏。需先改方案再实施。

| 类别 | 数量 | 内容 |
|---|---|---|
| P0 必改（照抄就出错） | 4 | 作用域编译错误、包裹边界错误、返回值三态陷阱、断言与实现位置错配 |
| P1 小问题 / 补充 | 13 | 表述不准、归因不准、遗漏同型缺陷、回归风险未评估（其中 1 条已撤回，见下） |
| 已核实属实、无需改动 | 12 类 | 行号、现状描述、用例计数、存量失败数、类型检查基线等 |

> **2026-11-28 修正**：P1 第 16 条（`ttsCloudCacheService.ts:527` 是注释行）经实读确认**判定错误**——`:527` 就是 `downloadViaPublicUrl` 的方法签名行，方案引用正确，该条已撤回。

---

## 第三版方案的判定（2026-11-28）

第三版相对第二版的四处修正，逐条压到代码上核对：

| 修正 | 判定 | 依据 |
|---|---|---|
| A 公共分段计时器 `createPhasedTimeout` | **方向正确**，需补一处 | 7 处复用确实消除了「每个方法手写 5 个变量」的重复来源；但 `arm()` 不先清旧定时器，漏一次 `disarm()` 就会留下无法清除的旧定时器并提前 abort |
| B `headerBudgetMs` 外层变量 | **正确** | `adaptiveTimeout`（`elevenLabsService.ts:774`）依赖 `try` 内测得的网络质量，确实不能整体提到 `try` 外；只把秒数复制到外层变量是正确的 |
| C `.download()` 是 3 处 | **正确** | 全量搜索确认只有 `:413`（`get()`，不传信号）、`:496`（`downloadByPathDetailed`，传信号）、`:830`（`verifyFileExistsDetailed` 的 403 分支，传信号）；`:830` 确实不在 `delete` 里 |
| D 最坏时长约 90 秒 | **正确，本报告此前偏低** | 取音频链路走引擎 `fetchAudioBlob`，响应头预算固定 20 秒（`elevenLabsService.ts:1152` 用 `BASE_SPEAK_TIMEOUT`），不是自适应的 60 秒；取回的 40 秒也成立——`geminiService.ts:622-643` 是两个独立 `if` 块顺序执行，两个引擎的登记路径各可占 10 秒 |

第三版需修的三处：

1. `createPhasedTimeout.arm()` 应先 `clearTimeout(timer)`，使「重新计时」幂等。
2. 用例时限与两阶段预算矛盾：数据卡住时请求已过响应头阶段，真实上限是 50（EL speak good）/ 60（MM speak、MM fetchAudioBlob）/ 38（fetchVoices）/ 45（validateApiKey）秒，不是 30 秒。
3. `finishOnTimeout` 会被外层 `catch` 调用，而 `catch` 块里抛出的异常不会被同一个 `catch` 接住——函数体必须整体包 `try / catch`，否则内部 `getStale()` 抛错会让函数以 rejected 结束。

结论：第三版的取舍全部成立，修正后即可实施。第四版已把这三处并入现行方案。

---

## 二、P0 必改 4 项

### 必改 1｜四个方法的 `catch` 里引用不到 `controller`——照方案写编译不过

方案 1.1 / 1.2 / 1.3 / 1.4 都要求在各自的 `catch` 里判断 `controller.signal.aborted`。但四个方法的 `controller` 都声明在**各自外层 `try { }` 块内部**，配对的 `catch` 是它的兄弟块，看不到块内 `const`：

| 方法 | `try {` 起于 | `const controller` | 配对 `catch` 起于 |
|---|---|---|---|
| `elevenLabsService.ts` `speak()` | `:687` | `:776` | `:909` |
| `minimaxTtsService.ts` `speak()` | `:639` | `:686` | `:793` |
| `elevenLabsService.ts` `fetchAudioBlob()` | `:1150` | `:1151` | `:1195` |
| `minimaxTtsService.ts` `fetchAudioBlob()` | `:1033` | `:1034` | `:1103` |

**实证**：单独编译最小复现（`try { const controller = new AbortController(); } catch { return controller.signal.aborted }`）→

```
error TS2304: Cannot find name 'controller'
```

**修法**：把 `controller` / `timeoutId` 的声明提到 `try` 之外（函数作用域），或改用外层 `timedOut` 布尔标记，在定时器回调里置位、在 `catch` 里读该布尔。

---

### 必改 2｜包裹范围与总览自相矛盾，会把播放期失败误报成「请求超时」

总览写「计时器覆盖到读完数据」，但 1.1 步骤 2 写「从 `:836` 到 `:912`（外层 `catch` 结束）整体包进 `try { ... } finally { ... }`」。

- **字面不成立**：`catch` 块本身不能被包进 `try`。
- **按意图理解也不对**：`:836`–`:912` 跨过了 `:882`（读数据）和 `:907` `await playAudioBlob(...)`，计时器会覆盖**播放期**。播放期的失败（自动播放被拒 `NotAllowedError`、`:627-630` 播放超时、用户中途 `stop`）发生时，若定时器已触发，`controller.signal.aborted` 为真 → 外层 `catch` 会把播放失败报成「请求超时（N 秒）」。
- **附带**：`loop = true` 分支下 `finally` 不会执行，计时器悬空。

**修法**：包裹边界止于「body 读完 + 必要解析完成」，播放单独处理；播放失败保持「播放失败」文案。

---

### 必改 3｜2.3 表格照抄会把失败结果当真值

`downloadByPathDetailed`（`ttsCloudCacheService.ts:482-518`）返回的是三态对象：

```
{ blob }  |  { notFound: true }  |  { error: true }
```

而四个调用点（`geminiService.ts:624` / `:635` / `:1242` / `:1252`）现在的写法是 `Blob | null`：

```ts
const cloudBlob = await ttsCloudCacheService.downloadByPath(cloudPathEl);
if (cloudBlob) { /* 成功分支 */ }
```

直接照抄 2.3 表格的 `runWithTimeoutSignal(10000, s => downloadByPathDetailed(p, s))`，`{ error: true }` 也是真值 → **失败结果会走进成功分支**。信号被中止时 `downloadByPathDetailed` 在 `:514` 明确返回 `{ error: true }`，这正是弱网下最常见的返回值。

**修法**：照守卫现成的正确写法（`geminiService.ts:848-851`）映射回 `Blob | null`：

```ts
const r = await runWithTimeoutSignal(10000, s => downloadByPathDetailed(p, s));
const cloudBlob = 'blob' in r ? r.blob : null;
```

---

### 必改 4｜3.4 的去重断言与 3.2 的实现位置错配

- 3.2 把去重放在 **ManagePage**（`useRef(new Set<string>())` + `generateSentenceAudio` 开头判重）。
- 3.4 的新测试文件却是 **`src/components/manage/SentenceList.test.tsx`**。
- 3.1 的 `handleGenerateClick`（`SentenceList.tsx:320-325`）**没有**防重；`generating` 是 Map 型 state，异步更新挡不住同一 tick 里的第二次点击。

照 3.4 写的「1 秒内连点两次 → 处理函数只被调 1 次」这条断言，在 SentenceList 侧不成立。

**修法**：二选一——① 在 `SentenceList` 内用 `useRef(Set)` 做**同步**级防重（ref 更新不排队，同 tick 内第二次点击即可拦截）；或 ② 该断言挪到 ManagePage 的测试文件。

---

## 三、方案的技术前提已实证成立（无需改动，列出以免后续误推翻）

1. **fetch 的 signal abort 确实能中断 body 读取。** 用真实 HTTP server（发出响应头后不结束 body）验证：`await res.blob()` 在 `controller.abort()` 后以 `AbortError` 拒绝 → 步骤 1 的技术路线成立，2.1「转发 caller abort → `controller.abort()`」也确实能中断读数据。
2. **2.1 的信号链路可行。** 通读 `node_modules/@supabase/supabase-js` / `storage-js` 源码确认：`.download(path, options, parameters)` → `_getRequestParams` 把 `parameters`（含 `signal`）展开进 fetch init → `fetchWithAuth` 保留 `init.signal` → 项目 `fetchWithTimeout` 收到 `options.signal` → 目前被 `:63` 的 `signal: controller.signal` 覆盖丢弃。
3. **方案对边界规则的处理正确，本次修复不触碰它。** 「确认云端有就不对计费引擎生成；确认没有就生成；无法确认就放行」由守卫 `runCloudRecoveryBeforeApi` 实现：存在性探测有独立 6 秒预算（`geminiService.ts:899-901`，`runWithTimeoutSignal(CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, …).catch(() => 'unknown')`），`verifyFileExistsDetailed` 内部所有 fetch 都带该信号（`ttsCloudCacheService.ts:824`、`:839`），异常统一归 `unknown` → 放行。**fail-open 在弱网下确实会触发**，不会因为探测卡死而永远不返回。

---

## 四、步骤 4 的归因需要修正（消融实测）

方案称三处 `advanceTimersByTimeAsync(100)` 是「同一原因」。逐处单改实测结果：

| 改动 | ElevenLabs 用例结果 |
|---|---|
| 只改 `:460-462` | **7 failed → 5 failed** |
| 只改 `:531-533` | 仍 7 failed |
| 只改 `:422-424` | 仍 7 failed |
| 三处全改 | 5 failed |

**结论**：只有 `:460-462` 必改（该用例 3 次重试全失败，需要 200+400+600 三段退避都推进到）；另两处在第 3 次尝试即成功，只需 200+400，今天已经推进到了，改成 600 无害但非必需。方案「三处同一原因」的归因不准，但「存量失败从 7 条降到 5 条」的结论**正确**。

---

## 五、P1 小问题 / 补充 13 项

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| 5 | 1.1 步骤 2 | 「所有提前返回都会经过 `finally`」不成立：重试循环内 `:816 measureNetworkQuality()`、`:819 getStale()` 抛错会跳过 `:836` 起的 `finally`；`:823` 的 `return` 同样跳过 `:834` 的 `clearTimeout` | 包裹起点提前到 fetch 循环之前，或用覆盖整个 `try` 的 `try/finally` |
| 6 | 1.1 步骤 4 / 1.2 步骤 4 | 「错误响应读取不用单独处理」不成立：`:857 response.text().catch(() => '')` 会把中止吞掉 → 返回「API 错误 (status)」，`:909` 的 aborted 检查不触发 → 不会死锁，但**文案是错的** | 中止时优先返回超时文案，再走错误体解析 |
| 7 | 2.5 第二行 | 「后台链路约 40 秒内结束」偏低：40 秒只到进合成之前，合成本身再需 20s（EL）/ 30s（MM），后台链路实际约 **60–70 秒** | 按 60–70 秒重述 |
| 8 | 2.1 步骤 7 | 表述反向：`fetchWithTimeout` 的 `clearTimeout(timeoutId)` 在 `:65`，**响应头一到就清**，所以包装器 30 秒本来就不覆盖读数据期（这正是缺陷本身），不是「不让它覆盖」 | 改为陈述现状 |
| 9 | 2.6 用例表 | 「调用方一开始就中止 → 原生 `fetch` 没被调用」与 2.1 改法矛盾：2.1 只做 `controller.abort()`，`fetch` 仍会被调用（只是立即 reject） | 断言改为「`fetch` 收到的信号已 aborted」 |
| 10 | 2.3 表格 | 「六处」口径含混：实为 **5 个单点 + 1 组 5 个调用点 = 10 个调用点**，易被读成 6 个点 | 拆开写清 |
| 11 | 2.1 步骤 4 | 「监听不手动移除不会堆积」只对短命信号成立；包装器挂在 `global.fetch` 上（`supabaseService.ts:534`），将来若传长命信号会积累监听 | 加注释约束「只传短命信号」 |
| 12 | 3.1 步骤 3 | 删除 `:296-309` 会连带删掉「缓存出现即清 generating」（`:298-303`）；新 `finally` 基本覆盖该场景 | 写明是有意丢弃而非漏删 |
| 13 | 步骤 1 未覆盖 | **ElevenLabs `fetchVoices`（`:916-955`）是同类漏洞**：`:937 clearTimeout` → `:944 await response.json()`，读数据在计时范围外 | 纳入本轮或明确写「不在本轮」 |
| 14 | 步骤 1 未评估 | **回归风险**：good 网络下 `adaptiveTimeout` 只有 20 秒（`getAdaptiveTimeout` `:171-179`），改后读数据也计入这 20 秒，长句可能从「能成」变成「超时」 | 先定 good 网络的读数据预算口径（如 20 秒只管响应头，读数据另给预算） |
| 15 | 1.6 用例 | 新用例必须先 mock `measureNetworkQuality()`：`speak()` 的超时是 20/40/60 秒自适应（取决于网络质量），不 mock 则时限不可控，用例无法稳定 | 在用例里固定网络质量 |
| 16 | 2.1 步骤 6 | **（撤回）** 此前判「`:527` 是注释行、方法签名在 `:528`」**有误** —— 实读确认 `:527` 就是 `downloadViaPublicUrl` 的方法签名行，方案的 `:527` 引用正确 | 无需改动 |
| 17 | 步骤 1 未覆盖 | **MiniMax `validateApiKey`（`minimaxTtsService.ts:826-908`）是同类漏洞**：`:864 clearTimeout`（响应头一到就清）→ `:867`、`:878` 的 `await response.json()` 在计时范围外 → 响应体卡住时**无限期挂起**（`:899` 的 AbortError 分支形同虚设，因为计时器已清、没人会 abort） | 纳入本轮或明确写「不在本轮」 |

> **对上一轮结论的更正**：上一轮我写「`validateApiKey` 不读 body，无此问题」——这只对 **ElevenLabs** 成立（EL `validateApiKey` `:992-1052` 只看 `response.status`，不读 body）。**MiniMax 的 `validateApiKey` 读 body**，同样中招。

---

## 六、已核实属实、无需改动的部分

| 核对项 | 结果 |
|---|---|
| 四处合成的行号与现状描述 | 全部属实（EL speak `:687/:776/:777/:834/:836/:857/:882/:907/:909`；MM speak `:639/:686/:687/:718-727/:728-730/:735/:757/:793`；EL fetchAudioBlob `:1150/:1152/:1169/:1177/:1195`；MM fetchAudioBlob `:1033/:1034/:1065/:1072/:1103`） |
| `supabaseService.ts:48-76` 包装器与 `:63` 覆盖点、`:534` 注入点 | 属实 |
| `ttsCloudCacheService.get()` `:396-434`、`:413` 不传信号、`:496` 已带信号、`downloadByPath` `:468`、`downloadViaPublicUrl` `:527` | 属实 |
| `geminiService` `:624/:635/:1242/:1252`（`downloadByPath`）、`:1386`（`downloadByPathDetailed` 带信号） | 属实 |
| `runWithTimeoutSignal` 在 `geminiService.ts:757-772`、模块私有未导出 | 属实（方案 2.3 需要把它导出或挪走，正确） |
| `get()` 的五个调用点：EL `:739/:754/:1142`、MM `:667/:1025` | 属实（`elevenLabsCacheService.ts:302` 的 `get` 是另一个服务自己的方法，不在其列） |
| 超时常量：EL 20/40/60 秒（自适应）、MM 30 秒、EL 校验 15 秒 | 属实 |
| 用例计数：守卫 38 / 云缓存 31 / 播放守卫 5 / 占位符存储 5 / 占位符合并 6 / 管理页 1 | 全部属实 |
| 存量失败：保活 6 / ElevenLabs 7 / 随机听力 4 / 学习页 1 / 本地存储测试加载失败 | 全部属实 |
| 类型检查只有两类已知错误（`useRandomListening.test.ts` 缺导出、`elevenLabsService.test.ts` 访问私有成员） | 属实 |
| 边界规则（确认有 → 不生成；确认没有 → 生成；无法确认 → 放行） | 本次修复不触碰，方案与之一致 |

---

## 七、实施建议

1. **先改方案，再动代码**：P0 四项必须落到方案文本里（否则第一步就会卡在编译错误上）。
2. **步骤 1 实施前先定两件事**：① good 网络下读数据的预算口径（对应 P1-14）；② `fetchVoices` 与 MiniMax `validateApiKey` 是否纳入本轮（对应 P1-13、P1-17）。
3. **步骤 4 改一处即可**：只改 `:460-462`，另两处可保持原样（改也无害）。
4. **步骤 2 的 `get()` 一行要注意**：按 `geminiService.ts:848-851` 的写法映射返回值，不要把 `CloudDownloadResult` 直接当 `Blob` 用。
5. 改完按方案原定顺序 1 → 2 → 3 → 4，每步跑对应用例；验证标准（用例计数不变、存量失败不变、类型检查只有两类已知错误）本身没问题，可继续沿用。

# 弱网超时修复方案 · 评审文档

| 项 | 内容 |
|---|---|
| **评审对象** | 《弱网超时修复方案（详细版）》及其后续修订版（第一版 → 第七版） |
| **评审结论** | **通过，须按本文第四节（第七版方案）实施**；第一版的 4 处缺陷已在第四版修正，第五版的 5 处补充已核实并修正 2 处，第六版的两处实现修正已核实，第七版再修 2.5 三处 |
| **评审方式** | 只读复核。逐行读码 + 五类实证（`tsc` 单独编译最小复现、真实 HTTP server 实验、`vitest` 逐处消融、`supabase-js`/`postgrest-js` 源码通读、行号逐条实读） |
| **代码改动** | 本轮评审**未改动任何产品代码**；临时探针文件已全部删除，工作区无 `__probe` / `__audit` / `__repro` 残留 |
| **行号基准** | 2026-11-28 的代码。本文档所有行号引用均已逐条实读复核 |
| **配套文件** | `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（第七版方案原文）、`TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_FINAL.md`（第二版，已被取代） |

---

## 一、评审结论

### 1.1 总评

方案的技术判断和技术路线**都成立**：fetch 的响应头与响应体是两段独立耗时，现有计时器在响应头到达即停，这是真实缺陷；让计时器覆盖到读完数据、并把调用方的中止信号接进 Supabase 包装器，是正确的修法。

第一版**按原文照抄会编译不过**，另有三处逻辑倒置、一处断言与实现错配，以及两处同型缺陷被遗漏。经四轮修订，问题已全部并入现行方案（第四版），本文档第四节即为**批准实施的方案正文**。

### 1.2 处置结论一览

| 类别 | 数量 | 状态 |
|---|---|---|
| P0 必改（照抄就出错） | 4 | ✅ 全部在第四版修正，处置位置见 §3.1 |
| P1 小问题 / 补充 | 13 | ✅ 12 项已修正；1 项（第 16 条）经复核判定错误，已撤回，见附录 B |
| 已核实属实、无需改动 | 12 类 | ✅ 复核清单见 §3.3 |
| 第四版自身的待修正 | 3 | ✅ 已在第四版修正（甲/乙/丙），见 §1.3 |

### 1.3 版本沿革与逐版判定

| 版本 | 状态 | 要点 |
|---|---|---|
| 第一版 | 已被取代 | 四处照着写会出错：`catch` 里引用 `controller`（TS2304）、`try/finally` 盖到播放、三态下载结果当真值、去重位置与用例错配 |
| 第二版 | 已被取代 | 上面四处改对；另有一份 `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_FINAL.md` 是同期的并行版本，已被取代 |
| 第三版 | 已被取代 | 引入公共分段计时器与 `headerBudgetMs`；纠正 `.download()` 是 3 处；最坏时长改约 90 秒；方法数由 7 更正为 6 |
| 第四版 | 已被取代 | 修第三版三处；补齐各方法真实时限表与工具单测 |
| 第五版 | 已被取代 | 补齐第四版五处：带参 `finishOnTimeout`、登记查询预算 2.4b、最坏时长重算 2.5、3.1 补齐 5 处、3.1 加 `catch`、3.4 补两条写法约束 |
| **第七版（现行）** | **批准实施** | 修 2.5 三处：管理页秒数按互斥分支取最大（30 / 10–12 秒，不是 36 / 16）、「96 到 142」笔误改「96 到 136」、数据卡住文案改 `CLOUD_AUDIO_BLOCKED_ERROR` |

**第三版四处修正的逐条判定**（均压到代码上核对）：

| 修正 | 判定 | 依据 |
|---|---|---|
| A 公共分段计时器 `createPhasedTimeout` | **方向正确**，需补一处 | 7 处复用确实消除了「每个方法手写 5 个变量」的重复来源；但 `arm()` 不先清旧定时器，漏一次 `disarm()` 就会留下无法清除的旧定时器并提前 abort |
| B `headerBudgetMs` 外层变量 | **正确** | `adaptiveTimeout`（`elevenLabsService.ts:774`）依赖 `try` 内测得的网络质量，确实不能整体提到 `try` 外；只把秒数复制到外层变量是正确的 |
| C `.download()` 是 3 处 | **正确** | 全量搜索确认只有 `:413`（`get()`，不传信号）、`:496`（`downloadByPathDetailed`，传信号）、`:830`（`verifyFileExistsDetailed` 的 403 分支，传信号）；`:830` 确实不在 `delete` 里 |
| D 最坏时长约 90 秒 | **正确** | 取音频链路走引擎 `fetchAudioBlob`，响应头预算固定 20 秒（`elevenLabsService.ts:1152` 用 `BASE_SPEAK_TIMEOUT`），不是自适应的 60 秒；取回的 40 秒也成立——`geminiService.ts:622-643` 是两个独立 `if` 块顺序执行，两个引擎的登记路径各可占 10 秒 |

**第三版仍需修的三处**（第四版已并入）：

1. **`createPhasedTimeout.arm()` 应先 `clearTimeout(timer)`**，使「重新计时」幂等。旧定时器句柄一旦被覆盖就再也清不掉，漏一次 `disarm()` 就会留下仍在计时的旧定时器，到点提前 abort。
2. **用例时限与两阶段预算矛盾**：数据卡住时请求已过响应头阶段，真实上限是 50（EL speak good）/ 60（MM speak、MM fetchAudioBlob）/ 38（fetchVoices）/ 45（validateApiKey）秒，不是 30 秒。
3. **`finishOnTimeout` 会被外层 `catch` 调用，而 `catch` 块里抛出的异常不会被同一个 `catch` 接住**——函数体必须整体包 `try / catch`，否则内部 `getStale()` 抛错会让函数以 rejected 结束，调用方拿不到 `SpeakResult`。

---

## 第五版方案的判定（2026-11-28）

第五版补齐第四版五处，逐条压到代码上核对：

| # | 第五版的补充 | 判定 | 依据 |
|---|---|---|---|
| 戊 | `finishOnTimeout` 带 `budgetMs` 参数 | **成立** | 实读确认方案文件 `:149` 带参数、本评审文档 `:312` 不带，确实不一致。不带参数时数据段卡住 30 秒后文案显示响应头预算「20 秒」，与实际等待不符。**已同步修正本评审文档 4.3 节** |
| 己 | 登记查询加预算（2.4b）+ 重算最坏时长（2.5） | **核心判断成立，实现需修两处** | 86 秒构成经实读逐段验证成立；调用点清单漏了预取服务 `:1365`；`queryCloudAudioPaths` 少一道空 `client` 守卫（`supabaseService.client` 类型为 `SupabaseClient \| null`） |
| 庚 | 3.1 补齐另外 5 处必须同步改的位置 | **成立** | `:41-42`（RowData 两字段）、`:57`（类型）、`:65`（行组件解构）、`:380`/`:390`（rowProps 及依赖数组）、`:1`（`useRef` 导入）——逐处实读确认，漏任何一处确实编译不过 |
| 辛 | 3.1 的 `handleGenerateClick` 加 `catch` | **成立** | `handleGenerateClick` 由按钮 `onClick` 直接调用，处理函数抛错时 rejection 无人接。`handleOverwriteFromCloud`（`:356-374`）已有同类 `catch` + `console.error` 写法，照它写一致 |
| 壬 | 3.4 补两条写法约束 | **成立** | `:415` 确为 `style={{ height: 'calc(100dvh - 280px)', minHeight: '400px' }}`，测试环境算出来 0、一行不渲染；「连点两次」分两次 `fireEvent.click` 时弹窗已卸载、用例会空过，必须在同一 `act` 内连续调两次原生 `click()` |

**第五版 2.4b 的三条技术依据已对 `postgrest-js@2.101.1` 源码逐条核实，全部成立**：

| 依据 | 源码位置 | 核实结果 |
|---|---|---|
| `.abortSignal(signal)` 把信号放进请求参数 | `:801-804` 设 `this.signal = signal`；`:108` 传入 fetch init 的 `signal` | ✅ `ilike`（`:1537`）、`limit`（`:670`）、`eq`（`:1168`）都是就地改 `this` 并返回 `this`，链上任意位置设置信号都生效 |
| 请求被中止时 PostgREST 转成 `{ error: { code: '' }, data: null }` | `:185-188`：`fetchError.name === 'AbortError'` → `code = ''` | ✅ `error.code` 不等于 `'PGRST116'`，`cloudAudioPaths.ts:93` 的判断原样返回 `unconfirmed` |
| 外层 `catch` 不用改 | `cloudAudioPaths.ts:105-108` 仍归 `unconfirmed` | ✅ |

**第五版仍需修的两处**（第六版已并入）：

1. **2.4b 的调用点清单漏了预取服务一处。** 第五版列的 5 处里 `:798` 被列了两次，实际清单是 `:618`（学习页第一段取回）、`:798`（播放守卫元数据确认）、`:1236`（默写朗读取音频）、**`:1365`（预取服务 `fetchCachedAudioOnly` 第三阶段）**、`ttsCloudCacheService.ts:883`（管理页 L2 守卫）。`:1365` 在 `:1363-1369`，查询异常返回 `'download-failed'`，`unconfirmed` 同样返回 `'download-failed'`（`:1372`）——判定方向与其他四处一致。
2. **`queryCloudAudioPaths` 少一道空 `client` 守卫。** `cloudAudioPaths.ts:79` 现有 `if (!supabaseService.client) return { status: 'none' };` 挡住了整个查询块，运行期逻辑不变；但第五版新提出来的模块级函数本身没有这道守卫，`client.from(...)` 在类型检查时会报「可能为 null」。改法见第六版。

**另有一条不影响方案的说明已核实**：MiniMax 确实返回十六进制文本（`minimaxTtsService.ts:714`/`:859`/`:1060` 的 `output_format: 'hex'`，`:768`/`:1082` 的 `hexToBytes`），线上传输量约为音频的 2 倍；1.0 里「2 MB 约 29 秒」按原始字节算，对 MiniMax 偏乐观——单句几百 KB，30 秒仍然够用。

---

## 二、评审方法与实证依据

### 2.1 四类实证

| 手段 | 做法 | 结论 |
|---|---|---|
| `tsc` 单独编译最小复现 | `try { const controller = new AbortController(); } catch { return controller.signal.aborted }` | `error TS2304: Cannot find name 'controller'` —— 证实第一版 P0-1 |
| 真实 HTTP server 实验 | 服务端发响应头后不结束 body，中途 `controller.abort()` | `await res.blob()` 以 `AbortError` 拒绝 —— 证实「signal abort 能中断 body 读取」 |
| `vitest` 逐处消融 | 分别只改 `:462` / `:533` / `:424`，对比失败数 | 只有 `:460-462` 必改（见 §2.3） |
| `supabase-js` 源码通读 | `storage-js` → `supabase-js` → `postgrest-js` | signal 链路成立（见 §2.2 第 2 条） |

### 2.2 关键技术前提已实证成立（列出以免后续误推翻）

1. **fetch 的 signal abort 确实能中断 body 读取。** 用真实 HTTP server（发出响应头后不结束 body）验证：`await res.blob()` 在 `controller.abort()` 后以 `AbortError` 拒绝 → 步骤 1 的技术路线成立，2.1「转发 caller abort → `controller.abort()`」也确实能中断读数据。
2. **2.1 的信号链路可行。** 通读 `node_modules/@supabase/supabase-js` / `storage-js` 源码确认：`.download(path, options, parameters)` → `_getRequestParams` 把 `parameters`（含 `signal`）展开进 fetch init → `fetchWithAuth` 保留 `init.signal` → 项目 `fetchWithTimeout` 收到 `options.signal` → 目前被 `:63` 的 `signal: controller.signal` 覆盖丢弃。
3. **方案对边界规则的处理正确，本次修复不触碰它。** 「确认云端有就不对计费引擎生成；确认没有就生成；无法确认就放行」由守卫 `runCloudRecoveryBeforeApi` 实现：存在性探测有独立 6 秒预算（`geminiService.ts:899-901`，`runWithTimeoutSignal(CLOUD_EXISTENCE_PROBE_TIMEOUT_MS, …).catch(() => 'unknown')`），`verifyFileExistsDetailed` 内部所有 fetch 都带该信号（`ttsCloudCacheService.ts:824`、`:839`），异常统一归 `unknown` → 放行。**fail-open 在弱网下确实会触发**，不会因为探测卡死而永远不返回。

### 2.3 步骤 4 的归因需要修正（消融实测）

第一版称三处 `advanceTimersByTimeAsync(100)` 是「同一原因」。逐处单改实测结果：

| 改动 | ElevenLabs 用例结果 |
|---|---|
| 只改 `:460-462` | **7 failed → 5 failed** |
| 只改 `:531-533` | 仍 7 failed |
| 只改 `:422-424` | 仍 7 failed |
| 三处全改 | 5 failed |

**结论**：只有 `:460-462` 必改（该用例 3 次重试全失败，需要 200+400+600 三段退避都推进到）；另两处在第 3 次尝试即成功，只需 200+400，今天已经推进到了，改成 600 无害但非必需。第一版「三处同一原因」的归因不准，但「存量失败从 7 条降到 5 条」的结论**正确**。

---

## 三、评审发现与处置

### 3.1 P0 必改 4 项 —— 已全部修正

#### P0-1｜四个方法的 `catch` 里引用不到 `controller`——照方案写编译不过

第一版 1.1 / 1.2 / 1.3 / 1.4 都要求在各自的 `catch` 里判断 `controller.signal.aborted`。但四个方法的 `controller` 都声明在**各自外层 `try { }` 块内部**，配对的 `catch` 是它的兄弟块，看不到块内 `const`：

| 方法 | `try {` 起于 | `const controller` | 配对 `catch` 起于 |
|---|---|---|---|
| `elevenLabsService.ts` `speak()` | `:687` | `:776` | `:909` |
| `minimaxTtsService.ts` `speak()` | `:639` | `:686` | `:793` |
| `elevenLabsService.ts` `fetchAudioBlob()` | `:1150` | `:1151` | `:1195` |
| `minimaxTtsService.ts` `fetchAudioBlob()` | `:1033` | `:1034` | `:1103` |

**实证**：单独编译最小复现 → `error TS2304: Cannot find name 'controller'`。

**第四版处置**：✅ 新建 `src/services/ttsTimeout.ts` 的 `createPhasedTimeout()`，在**外层 `try` 之前**声明（§4.2 步骤 0.1），四个方法统一改用它；超时判定改用外层 `timedOut` 布尔，不再在 `catch` 里访问块内变量。

---

#### P0-2｜包裹范围与总览自相矛盾，会把播放期失败误报成「请求超时」

第一版总览写「计时器覆盖到读完数据」，但 1.1 步骤 2 写「从 `:836` 到 `:912`（外层 `catch` 结束）整体包进 `try { ... } finally { ... }`」。

- **字面不成立**：`catch` 块本身不能被包进 `try`。
- **按意图理解也不对**：`:836`–`:912` 跨过了 `:882`（读数据）和 `:907` `await playAudioBlob(...)`，计时器会覆盖**播放期**。播放期的失败（自动播放被拒 `NotAllowedError`、`:627-630` 播放超时、用户中途 `stop`）发生时，若定时器已触发，`controller.signal.aborted` 为真 → 外层 `catch` 会把播放失败报成「请求超时（N 秒）」。
- **附带**：`loop = true` 分支下 `finally` 不会执行，计时器悬空。

**第四版处置**：✅ 计时器边界明确为「响应头阶段 + 读数据阶段」，**止于读完数据**（§4.2 步骤 1.0 的两阶段预算表）；各方法的净化、缓存写入、播放全部留在计时器之外，播放失败保持「播放失败」文案（步骤 1.1 第 10 步）。

---

#### P0-3｜2.3 表格照抄会把失败结果当真值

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

**第四版处置**：✅ 步骤 2.3 明确要求显式映射（照守卫 `geminiService.ts:848-851` 的现成写法）：

```ts
const r = await runWithTimeoutSignal(10000, signal =>
  ttsCloudCacheService.downloadByPathDetailed(path, signal)
);
const cloudBlob = 'blob' in r ? r.blob : null;
```

---

#### P0-4｜3.4 的去重断言与 3.2 的实现位置错配

- 第一版 3.2 把去重放在 **ManagePage**（`useRef(new Set<string>())` + `generateSentenceAudio` 开头判重）。
- 3.4 的新测试文件却是 **`src/components/manage/SentenceList.test.tsx`**。
- 3.1 的 `handleGenerateClick`（`SentenceList.tsx:320-325`）**没有**防重；`generating` 是 Map 型 state，异步更新挡不住同一 tick 里的第二次点击。

照 3.4 写的「连点两次 → 处理函数只被调 1 次」这条断言，在 SentenceList 侧不成立。

**第四版处置**：✅ 去重**下移到 `SentenceList`**，用 `useRef(new Set<string>())` 做**同步**级防重（ref 更新不排队，同 tick 内第二次点击即可拦截），与 3.4 的用例同层成立；ManagePage 保留第二层去重作为兜底（§4.2 步骤 3.1 / 3.2）。

---

### 3.2 P1 小问题 / 补充 13 项

| # | 位置 | 问题 | 建议 | 第四版处置 |
|---|---|---|---|---|
| 5 | 1.1 步骤 2 | 「所有提前返回都会经过 `finally`」不成立：重试循环内 `:816 measureNetworkQuality()`、`:819 getStale()` 抛错会跳过 `:836` 起的 `finally`；`:823` 的 `return` 同样跳过 `:834` 的 `clearTimeout` | 包裹起点提前到 fetch 循环之前，或用覆盖整个 `try` 的 `try/finally` | ✅ 步骤 1.1 第 9 步：给**外层** `try` 加 `finally { t.disarm(); }`，重试循环中途抛错或返回都会经过它 |
| 6 | 1.1 步骤 4 / 1.2 步骤 4 | 「错误响应读取不用单独处理」不成立：`:857 response.text().catch(() => '')` 会把中止吞掉 → 返回「API 错误 (status)」，`:909` 的 aborted 检查不触发 → 不会死锁，但**文案是错的** | 中止时优先返回超时文案，再走错误体解析 | ✅ 步骤 1.1 第 6 步、1.2 第 4 步、1.6 第 4 步均补了 `isTimedOut()` 判定 |
| 7 | 2.5 第二行 | 「后台链路约 40 秒内结束」偏低：40 秒只到进合成之前，合成本身再需 20s（EL）/ 30s（MM） | 按实际时长重述 | ✅ 步骤 2.5 表格已按两阶段预算逐条重算（90–130 / 90–100 / 60–70 秒） |
| 8 | 2.1 步骤 7 | 表述反向：`fetchWithTimeout` 的 `clearTimeout(timeoutId)` 在 `:65`，**响应头一到就清**，所以包装器 30 秒本来就不覆盖读数据期（这正是缺陷本身），不是「不让它覆盖」 | 改为陈述现状 | ✅ 步骤 2.1 现状描述已改为「`:65` 在响应头到达时就关计时，读数据期本来就不在它的 30 秒之内」 |
| 9 | 2.6 用例表 | 「调用方一开始就中止 → 原生 `fetch` 没被调用」与 2.1 改法矛盾：2.1 只做 `controller.abort()`，`fetch` 仍会被调用（只是立即 reject） | 断言改为「`fetch` 收到的信号已 aborted」 | ✅ 第四版改法升级为「caller 已中止 → 直接抛 `AbortError`，不调用 `fetch`」，断言随之成立（步骤 2.1 代码块第 2 步 + 步骤 2.6） |
| 10 | 2.3 表格 | 「六处」口径含混：实为 **5 个单点 + 1 组 5 个调用点 = 10 个调用点**，易被读成 6 个点 | 拆开写清 | ✅ 步骤 2.3 拆为「产品代码直接 `.download()` 的 3 处」+「10 个调用点」+「第 11 个包裹点（存在性探测）」三段写清 |
| 11 | 2.1 步骤 4 | 「监听不手动移除不会堆积」只对短命信号成立；包装器挂在 `global.fetch` 上（`supabaseService.ts:534`），将来若传长命信号会积累监听 | 加注释约束「只传短命信号」 | ✅ 步骤 2.1 代码块上方已加约束注释 |
| 12 | 3.1 步骤 3 | 删除 `:296-309` 会连带删掉「缓存出现即清 generating」（`:298-303`）；新 `finally` 基本覆盖该场景 | 写明是有意丢弃而非漏删 | ✅ 步骤 3.1 第 4 步明确标注「是有意去掉」并给出理由 |
| 13 | 步骤 1 未覆盖 | **ElevenLabs `fetchVoices`（`:916-955`）是同类漏洞**：`:937 clearTimeout` → `:944 await response.json()`，读数据在计时范围外 | 纳入本轮或明确写「不在本轮」 | ✅ 已纳入，列为步骤 1.5 |
| 14 | 步骤 1 未评估 | **回归风险**：good 网络下 `adaptiveTimeout` 只有 20 秒（`getAdaptiveTimeout` `:171-179`），改后读数据也计入这 20 秒，长句可能从「能成」变成「超时」 | 先定 good 网络的读数据预算口径 | ✅ 步骤 1.0 采用**两阶段预算**：响应头预算不变（20/40/60 秒自适应），读数据**单独给 30 秒** |
| 15 | 1.6 用例 | 新用例必须先 mock `measureNetworkQuality()`：`speak()` 的超时是 20/40/60 秒自适应，不 mock 则时限不可控 | 在用例里固定网络质量 | ✅ 步骤 1.8 开篇已写明「每个用例都先固定网络质量（桩掉 `measureNetworkQuality`）」 |
| 16 | 2.1 步骤 6 | **（撤回）** 此前判「`:527` 是注释行、方法签名在 `:528`」**有误** —— 实读确认 `:527` 就是 `downloadViaPublicUrl` 的方法签名行，方案的 `:527` 引用正确 | 无需改动 | ↩️ 已撤回，详见附录 B |
| 17 | 步骤 1 未覆盖 | **MiniMax `validateApiKey`（`minimaxTtsService.ts:826-908`）是同类漏洞**：`:864 clearTimeout`（响应头一到就清）→ `:867`、`:878` 的 `await response.json()` 在计时范围外 → 响应体卡住时**无限期挂起**（`:899` 的 AbortError 分支形同虚设，因为计时器已清、没人会 abort） | 纳入本轮或明确写「不在本轮」 | ✅ 已纳入，列为步骤 1.6 |

> **对更早一轮结论的更正**：此前写过「`validateApiKey` 不读 body，无此问题」——这只对 **ElevenLabs** 成立（EL `validateApiKey` `:992-1052` 只看 `response.status`，不读 body）。**MiniMax 的 `validateApiKey` 读 body**，同样中招。

---

### 3.3 已核实属实、无需改动的部分

| 核对项 | 结果 |
|---|---|
| 四处合成的行号与现状描述 | 全部属实（EL speak `:687/:776/:777/:834/:836/:857/:882/:907/:909`；MM speak `:639/:686/:687/:718-727/:728-730/:735/:757/:793`；EL fetchAudioBlob `:1150/:1152/:1169/:1177/:1195`；MM fetchAudioBlob `:1033/:1034/:1065/:1072/:1103`） |
| `supabaseService.ts:48-76` 包装器与 `:63` 覆盖点、`:534` 注入点 | 属实 |
| `ttsCloudCacheService.get()` `:396-434`、`:413` 不传信号、`:496` 已带信号、`downloadByPath` `:468`、`downloadViaPublicUrl` `:527` | 属实 |
| `geminiService` `:624/:635/:1242/:1252`（`downloadByPath`）、`:1386`（`downloadByPathDetailed` 带信号）、`:622-643` 两个独立 `if` 块顺序执行 | 属实 |
| `runWithTimeoutSignal` 在 `geminiService.ts:757-772`、模块私有未导出 | 属实（方案 0.3 需要把它导出或挪走，正确） |
| `get()` 的五个调用点：EL `:739/:754/:1142`、MM `:667/:1025` | 属实（`elevenLabsCacheService.ts:302` 的 `get` 是另一个服务自己的方法，不在其列） |
| 超时常量：EL 20/40/60 秒（自适应）、MM 30 秒、EL 校验 15 秒 | 属实 |
| 用例计数：守卫 38 / 云缓存 31 / 播放守卫 5 / 占位符存储 5 / 占位符合并 6 / 管理页 1 | 全部属实 |
| 存量失败：保活 6 / ElevenLabs 7 / 随机听力 4 / 学习页 1 / 本地存储测试加载失败 | 全部属实 |
| 类型检查只有两类已知错误（`useRandomListening.test.ts` 缺导出、`elevenLabsService.test.ts` 访问私有成员） | 属实 |
| `verifyFileExistsDetailed` 内部两个原生 fetch 在 `:824`（HEAD）、`:839`（Range GET），均带 `signal` | 属实 |
| `checkCloudAudioExists` 的探测循环在 `:917` 调 `verifyFileExistsDetailed(path)`，**未传信号** | 属实（管理页路径因此没有超时兜底，见步骤 2.3 第 11 个包裹点） |
| 边界规则（确认有 → 不生成；确认没有 → 生成；无法确认 → 放行） | 本次修复不触碰，方案与之一致 |

---

## 四、批准实施方案（第七版）

> 本节即 `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（第七版）正文，为本次评审批准的实施稿。第五版的核对结论见该方案文件同名小节。

### 4.1 步骤总览

| 步骤 | 内容 | 必要性 | 涉及文件 |
|---|---|---|---|
| 0 | 新建计时器工具文件 | 必做 | 新文件 `src/services/ttsTimeout.ts` |
| 1 | 合成接口六个方法：分段计时 + 超时文案 | 必做 | `elevenLabsService.ts`、`minimaxTtsService.ts` |
| 2 | 包装器接上调用方的中止信号；10 处下载各加 10 秒预算 | 必做 | `supabaseService.ts`、`ttsCloudCacheService.ts`、`geminiService.ts`、两个引擎服务 |
| 3 | 管理页「生成中」跟随请求，按句子记录，两层去重 | 建议做 | `SentenceList.tsx`、`ManagePage.tsx` |
| 4 | 修正 1 处测试的计时器推进量 | 可选 | `elevenLabsService.test.ts` |

实施顺序：0 → 1 → 2 → 3 → 4。每步做完先跑对应用例，再进下一步。

---

### 4.2 步骤 0：新建 `src/services/ttsTimeout.ts`

纯工具文件，不引用任何其他模块，不会有循环引用。放四样东西。

#### 0.1 分段计时器

```ts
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
```

要点：
- 在外层 `try` 之前声明，所以 `catch` 里能读到。
- 两段各自计时：请求发出前 `arm`，响应头到达后 `disarm`；读数据前再 `arm`，读完 `disarm`。
- 预算在 `arm` 时给，依赖网络质量的预算可以在函数内部再传进来。
- `timedOut` 只由计时器置真，其他原因的中止不会被误判成超时。
- `arm` 与 `disarm` 都可重复调用。

#### 0.2 常量

```ts
export const BODY_READ_TIMEOUT_MS = 30000;
```

读数据一段的预算，所有方法共用。实测嫌短改这一个常量即可。

#### 0.3 搬入 `runWithTimeoutSignal`

从 `geminiService.ts:757-772` 原样搬到这个文件并导出，`geminiService.ts` 改为引用。守卫的行为不变。

#### 0.4 工具的单测（新文件 `src/services/ttsTimeout.test.ts`）

| 用例 | 断言 |
|---|---|
| `arm(1000)` 后推进 1000 毫秒 | `isTimedOut()` 为真，`signal.aborted` 为真 |
| `arm(1000)` 后 `disarm()` 再推进 2000 毫秒 | `isTimedOut()` 仍为假，`signal.aborted` 仍为假 |
| 连续 `arm(1000)`、`arm(1000)`，只推进 1000 毫秒 | 只触发一次（验证 `arm` 幂等，不存在两个定时器并存） |
| `arm(1000)` 后 `disarm()`，再 `arm(5000)`，推进 1000 毫秒 | 不触发（验证旧定时器已被清掉） |

---

### 4.3 步骤 1：合成接口六个方法

#### 1.0 预算口径

| 阶段 | 修复前 | 修复后 |
|---|---|---|
| 等响应头 | 按网络质量 20 / 40 / 60 秒（ElevenLabs speak）、20 秒（ElevenLabs 取音频）、30 秒（MiniMax 两个方法）、8 秒（取语音列表）、15 秒（MiniMax 校验密钥） | 不变 |
| 读数据 | 不限时 | 统一 30 秒，从响应头到达起算 |

读数据给 30 秒的原因：一句话的音频在几百 KB 到 2 MB 之间，按 70 KB/s 算 2 MB 约 29 秒。现在能成功的请求改完后不会变成超时；只有数据段卡住超过 30 秒才会被切断。

> **MiniMax 的传输量偏大**：MiniMax 返回的是十六进制文本（`minimaxTtsService.ts:714`/`:859`/`:1060` 的 `output_format: 'hex'`，`:768`/`:1082` 用 `hexToBytes` 解码），线上传输量约为音频的 2 倍。上面的「2 MB 约 29 秒」按原始字节算，对 MiniMax 偏乐观——单句音频几百 KB，30 秒仍然够用。

**各方法的真实上限**（用例写时限时按这张表）：

| 方法 | 响应头预算 | 数据预算 | 数据卡住时的总时限 |
|---|---|---|---|
| ElevenLabs `speak`（good / medium / weak） | 20 / 40 / 60 秒 | 30 秒 | **50 / 70 / 90 秒** |
| MiniMax `speak` | 30 秒 | 30 秒 | **60 秒** |
| ElevenLabs `fetchAudioBlob` | 20 秒 | 30 秒 | **50 秒** |
| MiniMax `fetchAudioBlob` | 30 秒 | 30 秒 | **60 秒** |
| ElevenLabs `fetchVoices` | 8 秒 | 30 秒 | **38 秒** |
| MiniMax `validateApiKey` | 15 秒 | 30 秒 | **45 秒** |

#### 1.1 ElevenLabs `speak`（`elevenLabsService.ts:678-914`）

1. 在 `:686` 之后、外层 `try`（`:687`）之前加三样：
   - `const t = createPhasedTimeout();`
   - `let headerBudgetMs = BASE_SPEAK_TIMEOUT;`（给超时文案里的秒数用；`adaptiveTimeout` 依赖 `try` 内测得的网络质量，不能整体提到 `try` 外，所以只把秒数复制到一个外层变量）
   - 一个局部函数 `finishOnTimeout`：

```ts
    const finishOnTimeout = async (budgetMs: number = headerBudgetMs): Promise<SpeakResult> => {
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
```

   整个函数体必须包 `try / catch`：它会被外层 `catch` 调用，而 `catch` 块里抛出的异常不会被同一个 `catch` 接住。

   秒数用参数 `budgetMs`：`:836-848` 的响应头超时用默认值 `headerBudgetMs`；`:857` 错误体超时与外层 `catch` 的数据段超时要传 `BODY_READ_TIMEOUT_MS`——否则数据段卡住 30 秒后，文案里显示的是响应头预算的 20 秒，与实际等待时间不符。

2. 现有 `:838-847` 改为 `return finishOnTimeout();`，两段超时的行为就一致了。
3. `:774` 算出 `adaptiveTimeout` 后，紧接着 `headerBudgetMs = adaptiveTimeout;`。
4. 删除 `:776-777` 的 `controller` 和 `setTimeout`；重试循环之前 `t.arm(adaptiveTimeout)`；`:803` 改为 `signal: t.signal`。
5. 删除 `:834` 的 `clearTimeout`，改为 `t.disarm()`。
6. `!response.ok` 分支（`:856`）：`:857` 读错误体之前 `t.arm(BODY_READ_TIMEOUT_MS)`，读完 `t.disarm()`，再加一句 `if (t.isTimedOut()) return finishOnTimeout();`。原因是读错误体被中止时，已有的 `.catch(() => '')` 会吞掉错误，不加这句用户看到的是「API 错误（状态码）」。
7. `:882` 读数据之前 `t.arm(BODY_READ_TIMEOUT_MS)`，读完 `t.disarm()`。
8. 外层 `catch`（`:909`）开头加 `if (t.isTimedOut()) return finishOnTimeout();`。
9. 给外层 `try` 加 `finally { t.disarm(); }`。重试循环中途抛错或返回都会经过它。
10. 不动的部分：`:885` 之后的净化、缓存写入、`:907` 的播放都在计时器之外。播放失败照旧返回「播放失败: ...」。

**语义提示**：`finishOnTimeout` 现在会在**数据阶段超时**时也去试陈旧缓存（原来只有响应头都没到时才会）。这是增强，不是等价改写——数据卡住但云端/本地有可播的陈旧音频时，现在会播出来而不是直接报超时。写用例时按新语义断言。

#### 1.2 MiniMax `speak`（`minimaxTtsService.ts:637-798`）

1. 在 `:637` 之后、外层 `try`（`:639`）之前加 `const t = createPhasedTimeout();`。
2. 删除 `:686-687` 的 `controller` 和 `setTimeout`；fetch 之前 `t.arm(SPEAK_TIMEOUT)`；`:716` 改为 `signal: t.signal`。
3. 删除 `:719` 的 `clearTimeout`；`:728-730` 的 `finally` 改为 `finally { t.disarm(); }`。`:718-727` 的 `catch` 不动（其中 `:720-722` 已把 `AbortError` 归为「请求超时，请检查网络连接后重试」）。
4. `:735` 读错误体前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`；之后加一句：`t.isTimedOut()` 为真时返回「请求超时，请检查网络连接后重试」。
5. `:757` 读数据前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
6. 外层 `catch`（`:793`）开头：`t.isTimedOut()` 为真时返回同一句超时文案。
7. 给外层 `try` 加 `finally { t.disarm(); }`。
8. 缓存写入和 `:791` 的播放留在计时器之外。

#### 1.3 ElevenLabs `fetchAudioBlob`（`elevenLabsService.ts:1150-1199`）

1. `options` 参数加可选项 `onTimeout?: () => void`。
2. `:1150` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:1151-1152` 两行。
3. fetch 之前 `t.arm(BASE_SPEAK_TIMEOUT)`；`:1166` 改为 `signal: t.signal`；`:1169` 改为 `t.disarm()`。
4. `:1177` 读数据前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
5. `finally { t.disarm(); }`。
6. `catch`（`:1195`）里：`t.isTimedOut()` 为真时调用 `options?.onTimeout?.()`，然后照旧返回 `null`。
7. 净化和缓存写入留在计时器之外。

#### 1.4 MiniMax `fetchAudioBlob`（`minimaxTtsService.ts:1033-1107`）

与 1.3 相同：

1. `options` 加 `onTimeout`。
2. `:1033` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:1034-1035`。
3. fetch 之前 `t.arm(SPEAK_TIMEOUT)`；`:1062` 改为 `signal: t.signal`；`:1065` 改为 `t.disarm()`。
4. `:1072` 读数据前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
5. `finally`；`catch`（`:1103`）里识别超时后调用 `onTimeout`。

#### 1.5 ElevenLabs `fetchVoices`（`elevenLabsService.ts:925-961`）

现状：`:927` 起 8 秒计时，`:937` 关，`:944` 才读数据。数据卡住时语音列表一直刷不出来。

1. `:925` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:926-927`。
2. fetch 之前 `t.arm(8000)`；`:934` 改为 `signal: t.signal`；`:937` 改为 `t.disarm()`。
3. `:944` 前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
4. `finally { t.disarm(); }`。
5. 被中止时 `response.json()` 抛错，现有 `catch` 已经返回预设列表，不用改。

#### 1.6 MiniMax `validateApiKey`（`minimaxTtsService.ts:831-907`）

现状：`:864` 关计时后，`:867`、`:878` 才读数据。现有 `:899` 的超时分支因为没人中止，走不到。

1. `:831` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:833-834`。
2. fetch 之前 `t.arm(VALIDATE_TIMEOUT)`；`:861` 改为 `signal: t.signal`；`:864` 改为 `t.disarm()`。
3. `:867`、`:878` 两处读数据前后各 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。`:878` 在内层 `try` 里，照加。
4. `:878` 读完后加 `if (t.isTimedOut()) return { valid: false, error: '验证请求超时，请检查网络连接' };`。原因：`:878` 的中止异常会被 `:884` 的 `catch { /* ignore */ }` 吞掉，不加这句用户看到的是「API 错误（状态码）」而不是「验证请求超时」——这与 1.1 第 6 步、1.2 第 4 步是同一类问题。
5. `:867` 不用加这句：它被中止会抛到 `:898`，现有 `:899-900` 已返回「验证请求超时，请检查网络连接」。
6. 外层加 `finally { t.disarm(); }`。

#### 1.7 不用改的

- ElevenLabs `validateApiKey`（`:964` 起）：只看状态码，不读数据。
- ElevenLabs `:129-139` 的连通性检测：不读数据。

#### 1.8 新增用例（新文件 `src/services/ttsSynthesisTimeout.test.ts`）

每个用例都先固定网络质量（桩掉 `measureNetworkQuality`），否则 ElevenLabs `speak` 的响应头超时是 20 / 40 / 60 秒自适应的，时限不可控。用桩让请求返回「响应头已到、数据流永不结束」的响应。

**时限按 1.0 的「各方法的真实上限」表写，不要统一写 30 秒**；fake timer 推进到「该方法的上限 + 少量余量」。

| 用例 | 断言 |
|---|---|
| ElevenLabs `speak`，数据卡住（good 网络） | **50 秒内**结束，`error` 为「请求超时」，不是「播放失败」 |
| ElevenLabs `speak`，错误体卡住 | 返回「请求超时」，不是「API 错误」 |
| MiniMax `speak`，数据卡住 | **60 秒内**结束，`error` 为「请求超时」 |
| ElevenLabs `fetchAudioBlob`，数据卡住 | **50 秒内**返回 `null`，`onTimeout` 被调 1 次 |
| MiniMax `fetchAudioBlob`，数据卡住 | **60 秒内**返回 `null`，`onTimeout` 被调 1 次 |
| ElevenLabs `fetchVoices`，数据卡住 | **38 秒内**返回预设列表 |
| MiniMax `validateApiKey`，数据卡住 | **45 秒内**返回「验证请求超时」 |
| 对照：响应头一直不到 | 按各自响应头预算超时，文案与修复前相同 |
| 对照：数据读得慢但在 30 秒内读完 | 六个方法照常成功 |
| 对照：正常返回 | 六个方法照常成功 |
| 对照：播放被拒绝 | 返回「播放失败」，不是「请求超时」 |

---

### 4.4 步骤 2：云端下载

#### 2.1 包装器接上调用方的中止信号（`supabaseService.ts:48-76`）

现状：`:63` 写死 `signal: controller.signal`，调用方传入的信号被丢弃。`:65` 在响应头到达时就关计时，读数据期本来就不在它的 30 秒之内。

改法：

```ts
// 带超时的 fetch 包装器
// 约束：本包装器只接受单次请求新建的信号；传页面级的长期信号会在它上面堆积监听。
export async function fetchWithTimeout(
  url: URL | RequestInfo,
  options: RequestInit,
  timeout: number = getSupabaseConfig().TIMEOUT
): Promise<Response> {
  const caller = options.signal;

  // 调用方已经中止：不调用 fetch，直接以 AbortError 结束
  if (caller?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const controller = new AbortController();
  let isTimeout = false;
  const timeoutId = setTimeout(() => {
    isTimeout = true;
    controller.abort();
  }, timeout);

  // 监听不手动移除：响应头到达后响应体仍在读取，摘掉监听会让调用方中止无法中断读数据
  caller?.addEventListener('abort', () => controller.abort(), { once: true });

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

1. 把 `fetchWithTimeout` 改为导出，供测试用。
2. 不改直链下载 `downloadViaPublicUrl`（`ttsCloudCacheService.ts:527`），它用的是原生 `fetch`，信号一直是通的。
3. 不给包装器自己的 30 秒加读数据期覆盖。它挂在整个 Supabase 客户端上（`:534`），数据库查询也走它；各下载点的 10 秒预算更短，会先生效。

#### 2.2 `get()` 加中止信号（`ttsCloudCacheService.ts:396-434`）

签名末尾加可选参数 `signal?: AbortSignal`；`:413` 改为 `.download(path, {}, signal ? { signal } : undefined)`，与 `:496` 的写法一致。不传时行为不变。

#### 2.3 下载加预算：5 个单点 + 1 组 5 个调用点，共 10 处

**口径**：产品代码里直接调 `.download()` 的有 **3 处**：`:413`（`get()`，不传信号）、`:496`（按路径下载，传信号）、`:830`（存在性探测的 403 分支，传信号）。只有 `:413` 这一条路上没有信号，由 2.2 补上。需要套 10 秒预算的调用点共 10 处，预算函数用步骤 0 导出的 `runWithTimeoutSignal`。

**五个单点**：`geminiService.ts:624`、`:635`、`:1242`、`:1252`，以及 `ttsCloudCacheService.ts:963`。

这五处现在都是 `const cloudBlob = await downloadByPath(...)`，返回 `Blob | null`。换成带预算的三态结果后必须显式映射，否则失败结果 `{ error: true }` 也是真值，会走进成功分支：

```ts
const r = await runWithTimeoutSignal(10000, signal =>
  ttsCloudCacheService.downloadByPathDetailed(path, signal)
);
const cloudBlob = 'blob' in r ? r.blob : null;
```

后面的 `if (cloudBlob) { ... }` 不变。`getAnyEngine`（`:963` 所在函数）在产品代码里没有调用方，照改是为了以后有人调用时也安全。

**一组五个调用点**：`get()` 的调用处各套一层预算，把信号传进去。位置是 `elevenLabsService.ts:739`、`:754`、`:1142` 和 `minimaxTtsService.ts:667`、`:1025`：

```ts
const cloudBlob = await runWithTimeoutSignal(10000, signal =>
  ttsCloudCacheService.get(text, voice, engine, model, signal)
);
```

`get()` 本身返回 `Blob | null`，不用映射。MiniMax 的两处没有 `model` 参数，写成 `get(trimmedText, voiceId, 'minimax', undefined, signal)`。

**语义说明**：`get()` 超时 → 返回 `null` → 视为「无法确认云端有没有」→ 按边界规则放行生成。这是既有行为，本步只是给它加上时间上限，不改变判定。

**再加一处：存在性探测的预算**（`ttsCloudCacheService.ts:917`，第 11 个包裹点）。`checkCloudAudioExists` 的探测循环调 `verifyFileExistsDetailed(path)` 时不传信号，探测内的两个原生 `fetch`（`:824` HEAD、`:839` Range GET）**没有任何超时**。geminiService 路径的探测有 6 秒预算（`:899-901`），管理页路径没有——管理页 L2（`ManagePage.tsx:280`）和两个引擎 `fetchAudioBlob` 的 L3 守卫（`elevenLabsService.ts:1120`、`minimaxTtsService.ts:1003`）都进这里。改法：

```ts
const existence = await runWithTimeoutSignal(6000, s => this.verifyFileExistsDetailed(path, s))
  .catch(() => 'unknown' as const);
```

超时归「无法确认」，管理页现有逻辑会提示「网络不佳，无法确认云端是否已有语音，请稍后重试」并阻止生成——好过永久卡住。**这一步不加，步骤 3 让「生成中」跟随请求后，卡住的探测会让按钮永久显示「生成中」**（现在 30 秒定时器兜着，删掉后就没了兜底）。

#### 2.4 可选：跳过守卫刚试过的哈希路径

查询无法确认时，守卫会试当前音色的哈希路径（最多 10 秒），放行后引擎内部的 `get()` 试的是同一条路径，又等 10 秒。

改法：`ttsCloudCacheService` 内记一张「最近失败」表（路径 → 时间），下载因超时或出错失败时写入；`get()` 开头查到同一路径 10 秒内失败过就直接返回 `null`。返回 `null` 等于「无法确认」，按规则放行。

收益：最坏时长少 10 秒。不做也不影响正确性。

#### 2.4b 登记查询加预算（`cloudAudioPaths.ts:81-108`）· 必做

现状：`lookupCloudAudioPaths` 查云端 sentences 表时没有任何预算。网络断掉时每次要等包装器的 30 秒响应头超时；响应头到了、数据卡住时没有上限（包装器在响应头到达时就关计时，见 2.1）。这个查询在语音链路上共 5 个调用点：`geminiService.ts:618`（学习页点发音的第一段取回）、`:798`（播放守卫内的元数据确认）、`:1236`（默写朗读取音频）、`:1365`（**预取服务 `fetchCachedAudioOnly` 的第三阶段**）、`ttsCloudCacheService.ts:883`（管理页 L2 守卫）。

改法（只改这一个函数，5 个调用点都不用动）：

```ts
import { runWithTimeoutSignal } from './ttsTimeout';

/** 登记查询的预算，与下载同口径；超时按「无法确认」处理 */
const LOOKUP_TIMEOUT_MS = 10000;

// 放在 lookupCloudAudioPaths 之前的模块级函数
const queryCloudAudioPaths = async (trimmedText: string, signal: AbortSignal) => {
  const client = supabaseService.client;
  if (!client) return null;          // 没有配置云端 → 不查
  const userName = supabaseService.userName;
  const base = client
    .from('sentences')
    .select('tts_audio_path_el, tts_audio_path_mm')
    .ilike('english', escapeLikePattern(trimmedText))
    .limit(1)
    .abortSignal(signal);
  return userName ? await base.eq('username', userName).single() : await base.single();
};

// lookupCloudAudioPaths 内部 :89-91 两行 await 换成：
const r = await runWithTimeoutSignal(LOOKUP_TIMEOUT_MS, signal =>
  queryCloudAudioPaths(trimmedText, signal)
);
// r 为 null 表示没有配置云端 → 按「查到没有」处理
const { data, error } = r ?? { data: null, error: null };
```

依据（已对 `node_modules/@supabase/postgrest-js` 2.101.1 的源码核实）：
- `.abortSignal(signal)` 把信号放进请求参数（`:801-804` 设 `this.signal`，`:108` 传入 fetch init），经 2.1 的包装器转发到底层 fetch，响应头阶段和数据阶段都能被中止。`ilike`/`limit`/`eq` 都是就地改 `this` 并返回 `this`，链上任意位置设置信号都生效。
- 请求被中止时，PostgREST 把异常转成 `{ error: { code: '' }, data: null }`（`:185-188`），`error.code` 不等于 `PGRST116`，现有判断原样返回 `unconfirmed`。后面的 `catch` 不用改。

语义说明：`unconfirmed` 是已有的状态，五处调用方早就有处理——学习页守卫改试哈希路径；预取返回 `'download-failed'`（`:1372`）；管理页提示「网络不佳，无法确认云端是否已有语音」并阻止生成。本步只是把「最多 30 秒或无限等」变成「最多 10 秒」，判定方向不变。

不做 2.4b 的后果：正确性不受影响，但网络断掉时学习页点发音要 86 秒后才进合成（见 2.5），而不是第四版说的 40 秒。

#### 2.5 最坏时长（网络断掉、响应头也收不到时）

| 入口 | 修复前 | 步骤 0–3 后（不做 2.4b） | 做 2.4b 后 | 再做 2.4 后 |
|---|---|---|---|---|
| 学习页点发音（`geminiService.speak`） | 一直等 | 取回约 86 秒；之后进合成再等「响应头 20 到 60 秒 + 数据最多 30 秒」，合计约 **136 到 176 秒** | 取回约 46 秒，合计约 **96 到 136 秒** | 取回约 36 秒，合计约 **86 到 126 秒** |
| 默写朗读的取音频（`geminiService.fetchAudioBlob`，外层有 15 秒竞速） | 界面 15 秒放弃，后台链路一直挂着 | 界面不变；后台取回约 86 秒 + 合成「响应头 20（EL）/ 30（MM）+ 数据 30」秒，约 **136（EL）/ 146（MM）秒**内结束 | 约 **96 / 106 秒** | 约 **86 / 96 秒** |
| 管理页点生成（`ManagePage.tsx:280` 的 L2 守卫） | 登记查询与探测都可一直等 | 约 **30 秒**后提示「网络不佳，无法确认云端是否已有语音」并结束，不进合成 | 约 **10–12 秒** | 不变 |

说明：
- 86 秒的构成：登记查询 30 秒（`geminiService.ts:618`）→ 守卫里再查一次 30 秒（`:798`）→ 哈希路径下载 10 秒（`CLOUD_RECOVERY_BUDGET_MS` 是整个下载阶段的总预算，不是每个候选各 10 秒）→ 存在性探测 6 秒（`:899-901`；第一个候选「无法确认」即 fail-open 放行，所以只算一个）→ 引擎 `get()` 10 秒。五段在同一次调用里顺序执行。做 2.4b 后两次查询各降到 10 秒，合计 46 秒。
- 管理页那一行：登记查询查到登记才会去探测；探测结果是「无法确认」，L2 返回 `error`，管理页提示后直接返回。只有探测「确认不存在」（孤儿登记）时才会往下走到 `get()` 和合成，网络断掉时不会出现这种结果。
- 以上是「响应头也收不到」的情形。另一种情形「响应头能到、数据卡住」（本次修复针对的情形）下登记查询正常返回：学习页下载两个登记路径各 10 秒、守卫再试 10 秒后，探测的 HEAD 能拿到响应头，确认为「存在」，约 30 秒返回「云端已有语音，当前信号差无法取回」（`CLOUD_AUDIO_BLOCKED_ERROR`），同样不进合成。合成接口自身的上限见 1.0 的表。
- 网络质量检测（`measureNetworkQuality`）的耗时未计入。
- 默写朗读的外层竞速（`useDictationReading.ts:199-209`）只是不等结果，不会中止后台链路。

说明：
- 40 秒的构成：登记路径两个引擎各 10 秒（`geminiService.ts:622-643` 是两个独立的 `if` 块，顺序执行）→ 守卫 10 秒 → `get()` 10 秒，三段在同一次调用里顺序执行。
- 学习页点发音走引擎的 `speak()`，响应头预算是自适应的（20 / 40 / 60 秒）；默写朗读与管理页走引擎的 `fetchAudioBlob()`，响应头预算固定 20 秒（ElevenLabs）或 30 秒（MiniMax）。
- 默写朗读的外层竞速（`useDictationReading.ts:199-209`）只是不等结果，不会中止后台链路。

#### 2.6 新增用例

新文件 `src/services/supabaseFetchWrapper.test.ts`。用真实 Supabase 客户端，把项目的包装器挂到 `global.fetch`，原生 `fetch` 用桩替换并记录它收到的信号。

| 用例 | 断言 |
|---|---|
| 调用方中途中止 | 发到网络层的信号变为已中止 |
| 调用方一开始就中止 | 原生 `fetch` 没被调用 |
| 不传信号 | 行为不变：响应头超时仍是 30 秒 |
| 响应头已到、调用方中止 | 读数据的 Promise 在中止后结束 |

`ttsCloudCacheService.test.ts` 加两条：`get()` 传信号时桩客户端的 `download` 收到 `{ signal }`；不传时第三个参数为空。

`geminiService.guard.test.ts` 加三条：
- 播放第一步的登记路径下载卡住时 10 秒后进入下一步。
- 取音频的登记路径同样。
- 下载返回 `{ error: true }` 时不进成功分支。

新文件 `src/services/cloudAudioPaths.test.ts` 加两条（2.4b）：
- 登记查询的数据卡住：10 秒后返回 `unconfirmed`。
- 登记查询的响应头一直不到：10 秒后返回 `unconfirmed`（不再是 30 秒）。

---

### 4.5 步骤 3：管理页

#### 3.1 列表组件：按句子记录 + 同步去重（`SentenceList.tsx`）

现状：`generatingAudioId` 是单个值，句 A 生成中时点句 B 会把 A 的状态覆盖掉；另有固定 30 秒的定时器到点清空。

1. `:273-274` 两个状态合并为 `generating: Map<string, TTSEngine>`（句子 id → 引擎）。
2. 加 `const inFlightRef = useRef(new Set<string>())`。
3. `handleGenerateClick`（`:320-325`）改为：

```ts
  const handleGenerateClick = async (engine: TTSEngine, s: Sentence) => {
    setEnginePopupId(null);
    if (inFlightRef.current.has(s.id)) return;   // 同步去重
    inFlightRef.current.add(s.id);
    setGenerating(prev => new Map(prev).set(s.id, engine));
    try {
      await onGenerateAudio?.(s, engine);
    } catch (err) {
      // ManagePage 内部已提示；这里只防止没人接的 rejection，写法与下方 handleOverwriteFromCloud 一致
      console.error('[SentenceList] 生成语音异常:', err instanceof Error ? err.message : String(err));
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

4. 删除 `:296-309` 的整个定时器效果。其中「缓存出现即清生成中」的判断（`:298-303`）一并去掉，是有意去掉：请求结束时 `finally` 一定会清，这个判断已经多余。
5. `:160`、`:182` 的判断改为 `generating.has(s.id)`；`:164` 的引擎名从 `generating.get(s.id)` 取。
6. `SentenceListProps`（`:11`）的类型改为 `onGenerateAudio?: (sentence: Sentence, engine: TTSEngine) => void | Promise<void>;`。
7. **随状态改名必须同步改的 5 处**（漏任何一处都编译不过）：
   - `:1` 的导入加上 `useRef`。
   - `RowData` 的 `:41-42` 两个字段合并为 `generating: Map<string, TTSEngine>`。
   - `RowData` 的 `:57` 改为 `handleGenerateClick: (engine: TTSEngine, s: Sentence) => void | Promise<void>;`。
   - 行组件的解构（`:65`）：`generatingAudioId, generatingEngine` 换成 `generating`。
   - `rowProps`（`:380`）及其依赖数组（`:390`）：同样换成 `generating`。

同步去重用 `ref` 而不用状态的原因：状态更新是异步的，同一瞬间连点两次，第二次读到的还是旧值。

#### 3.2 管理页：第二层去重（`ManagePage.tsx:263-338`）

1. 加 `useRef(new Set<string>())`，记录正在生成的句子 id。
2. `generateSentenceAudio` 开头：id 已在集合里就直接返回；否则加入。
3. `finally` 里删除。**整个函数体**要包进 `try / finally`——现有代码有多个提前 `return`（`:270`、`:274`、`:289`、`:294`、`:308`、`:317`），必须全部纳入，否则集合项永远删不掉、该句再也不能生成。
4. `onGenerateAudio` 总是返回 Promise（现在已经是 `async`），供 3.1 等待。

#### 3.3 超时提示

调用两个引擎的 `fetchAudioBlob`（`:312`、`:321`）时传入 `onTimeout`，回调里记一个标记；`blob` 为空且标记为真时提示「网络慢，生成超时，请稍后重试」，否则保持原文案「语音生成失败，请检查 API Key 和网络连接」。

#### 3.4 新增用例（新文件 `src/components/manage/SentenceList.test.tsx`）

| 用例 | 断言 |
|---|---|
| 请求未结束时推进 31 秒 | 仍显示「生成中」 |
| 请求结束 | 「生成中」消失 |
| 两句同时生成 | 两句都显示「生成中」 |
| 同一瞬间连点两次 | 处理函数只被调 1 次 |
| 处理函数抛错 | 「生成中」消失 |

写用例前先定两条：

1. **桩掉 `react-window`**（现有测试里没有桩过它）。列表高度写的是 `calc(100dvh - 280px)`（`SentenceList.tsx:415`），测试环境里算出来是 0，一行都不渲染，找不到按钮。桩法：把 `List` 换成按 `rowCount` 循环渲染 `rowComponent` 的普通组件，每行传 `{ index, style: {}, ...rowProps }`。
2. **「连点两次」的写法**：在同一个 `act` 里，对弹窗里的同一个按钮连续调两次原生 `click()`。第一次点击后弹窗要等状态更新 flush 才会卸载，同一 `act` 内按钮还在，处理函数会被调到两次，去重才真正被考到。若分两次 `fireEvent.click`，弹窗已被卸载，用例会空过。

「处理函数抛错」用例额外断言：不产生未处理的 rejection。

---

### 4.6 步骤 4（可选）：修正测试的计时器推进量

只改一处：`elevenLabsService.test.ts:462` 的 `advanceTimersByTimeAsync(100)` 改为 `(600)`。

原因：这条用例三次重试全部失败，重试间隔是 200、400、600 毫秒递增，测试只推进到 700 毫秒，第三次没被触发。

`:424` 和 `:533` 两处不用改：那两条用例第三次尝试就成功，200 + 400 已经够。逐处单独验证的结果：只改 `:462` 失败数从 7 降到 5；只改另外任一处仍是 7。

影响：ElevenLabs 存量失败从 7 条降到 5 条。剩下 5 条是缺「数据为空换读法」的实现，要单独判断。

---

### 4.7 不在本轮

- 5 条缺「数据为空换读法」的用例：补实现还是删用例，单独决定。
- `supabase/functions/minimax-tts/index.ts`：前端没有调用，是否还部署着本地看不出。
- 存在性探测的判定边界（无法确认即放行/阻止）：已定边界，维持。但注意「探测有超时」只对 geminiService 路径成立（`:899-901` 的 6 秒预算）；管理页路径原本没有，已由 2.3 末尾的第 11 个包裹点补上。
- 语音链路以外的数据库查询（同步、登录等）读数据仍无上限：包装器挂在整个 Supabase 客户端上，本轮只给语音链路上的登记查询加了预算（2.4b）。
- 上传（`ttsCloudCacheService.put` 的上传队列）读响应数据无上限：后台任务，不影响用户等待，本轮不动。

### 4.8 验证标准

- 步骤 0 到 3 的新增用例全部通过：计时器工具 4 条、合成超时 11 条、包装器 4 条、登记查询 2 条、列表组件 5 条；外加 `ttsCloudCacheService.test.ts` 2 条、`geminiService.guard.test.ts` 3 条。
- 现有用例计数不变：守卫 38、云缓存 31（加新用例前）、播放失败 5、占位符存储 5、占位符合并 6、管理页 1。
- 类型检查仍只有两类已知错误（`useRandomListening.test.ts` 缺导出、`elevenLabsService.test.ts` 访问私有成员）。
- 存量失败不变：保活 6 条、ElevenLabs 7 条、随机听力 4 条、学习页 1 条、本地存储测试加载失败。做了步骤 4 则 ElevenLabs 变为 5 条。
- 实施期间临时文件用完即删，工作区不留 `__audit`、`__repro`、`__probe` 前缀的文件。

---

## 五、实施指引

### 5.1 顺序与门槛

| 步 | 前置 | 门槛 |
|---|---|---|
| 0 | — | `ttsTimeout.test.ts` 4 条通过；`geminiService.ts` 改引用后守卫 38 条仍全通过 |
| 1 | 步骤 0 | `ttsSynthesisTimeout.test.ts` 11 条通过；现有计数不变 |
| 2 | 步骤 0 | `supabaseFetchWrapper.test.ts` 4 条 + `ttsCloudCacheService.test.ts` 2 条 + `geminiService.guard.test.ts` 3 条 + `cloudAudioPaths.test.ts` 2 条通过 |
| 3 | 步骤 1（`onTimeout` 需要） | `SentenceList.test.tsx` 5 条通过 |
| 4 | — | ElevenLabs 用例从 7 failed 降到 5 failed |

### 5.2 回归风险清单

| 风险 | 来源 | 缓解 |
|---|---|---|
| good 网络下长句从「能成」变「超时」 | P1-14 | 已用两阶段预算消除：响应头预算不变，读数据单独给 30 秒 |
| 数据阶段超时也会去播陈旧缓存 | 步骤 1.1 语义提示 | 这是增强而非等价改写；用例按新语义断言 |
| `finishOnTimeout` 内部 `getStale()` 抛错导致 rejected | 第三版丙项 | 函数体整体包 `try / catch`，失败一律落到超时文案 |
| `arm()` 不幂等导致旧定时器提前 abort | 第三版甲项 | `arm()` 开头先 `clearTimeout(timer)`；0.4 配 4 条单测 |
| 管理页删除 30 秒定时器后，探测卡住会让「生成中」永久显示 | P1-13 / 步骤 3.1 第 4 步 | 步骤 2.3 的第 11 个包裹点给探测加 6 秒预算 |
| 包装器累积 abort 监听 | P1-11 | 包装器上方约束注释；现有调用方均为短命信号 |
| `CloudDownloadResult` 真值陷阱 | P0-3 | 统一显式映射 `'blob' in r ? r.blob : null` |
| 登记查询超时后 `error.code` 为 `''`，可能被误判成「查到没有」 | 第五版己项 | 源码核实 postgrest-js `:185-188` 对 `AbortError` 设 `code = ''`，不等于 `'PGRST116'` → 走 `cloudAudioPaths.ts:93` 的 `unconfirmed` 分支；用例覆盖 |
| `queryCloudAudioPaths` 里 `supabaseService.client` 可能为 `null` | 第六版己项修正二 | 函数内部加 `if (!client) return null;` 守卫；调用处 `r ?? { data: null, error: null }` |
| 超时文案里的秒数与实际等待不符 | 第五版戊项 | `finishOnTimeout` 带 `budgetMs` 参数，数据段超时传 `BODY_READ_TIMEOUT_MS` |

### 5.3 边界规则不变量（实施全程不得触碰）

```
确认云端有   → 不对计费引擎生成
确认云端没有 → 生成
无法确认     → 放行
```

本方案的所有超时改造都只会把「无法确认」从「无限等待」变成「有限等待后放行」，**不改变判定方向**：

- `get()` 超时 → `null` → 无法确认 → 放行（步骤 2.3 语义说明）
- `downloadByPathDetailed` 超时 → `{ error: true }` → 映射为 `null` → 放行
- 存在性探测超时 → `unknown` → 无法确认 → 放行（步骤 2.3 第 11 个包裹点）
- geminiService 守卫的探测超时 → `unknown` → 放行（既有行为，`geminiService.ts:899-901`）
- 登记查询超时 → `error.code === ''` → 不等于 `'PGRST116'` → `unconfirmed` → 放行（步骤 2.4b）

> 注：管理页的 L2 守卫在 `guard.error` 时**阻止**生成（`ManagePage.tsx:287-290`），这是管理页既有的独立策略，与守卫的 fail-open 不同。本次改动只给它加超时，不改其阻止/放行的方向。

---

## 附录 A：文件与行号索引

### A.1 本次评审涉及的产品文件

| 文件 | 关键位置 | 内容 |
|---|---|---|
| `src/services/elevenLabsService.ts` | `:65` `:67` `:70-73` | `BASE_SPEAK_TIMEOUT=20000`、`VALIDATE_TIMEOUT=15000`、`MAX_RETRIES=3`、`RETRY_BASE_DELAY=1000`、`IOS_PLAYBACK_RETRIES=3`、`IOS_PLAYBACK_DELAY=200` |
| | `:171-179` / `:181-190` | `getAdaptiveTimeout`（good/medium/weak = 20/40/60 秒）/ `getAdaptiveRetries`（3/4/5/0） |
| | `:394` | `playAudioBlob(audioBlob, loop, rate)` |
| | `:627-630` | 播放超时 `doReject(new Error('音频播放超时'))` |
| | `:686` `:687` `:774` `:776-777` `:782-832` `:803` `:834` `:836-854` `:838-847` `:856-857` `:882` `:885` `:907` `:909` | `speak()` 全链路 |
| | `:916-955` | `fetchVoices()`（`:925` `:927` `:934` `:937` `:944`） |
| | `:992-1052` | ElevenLabs `validateApiKey()`（只看 status，不读 body） |
| | `:1102` `:1107` `:1112` `:1116-1118` `:1120` `:1135` `:1150-1199` `:1151-1152` `:1166` `:1169` `:1177` `:1195` | `fetchAudioBlob()`（`:1102` 签名、`:1107` options 仅 `checkCloudFirst`）与 L3 守卫（`:1120`） |
| `src/services/minimaxTtsService.ts` | `:637` `:639` `:686-687` `:667` `:716` `:718-727` `:728-730` `:732` `:735` `:757` `:791` `:793` | `speak()` 全链路；`SPEAK_TIMEOUT=30000` |
| | `:831-907` `:833-834` `:861` `:864` `:867` `:878` `:884` `:898-900` | `validateApiKey()` |
| | `:986` `:991` `:999-1001` `:1003` `:1025` `:1033-1107` `:1034-1035` `:1062` `:1065` `:1072` `:1103` | `fetchAudioBlob()`（`:986` 签名、`:991` options 仅 `checkCloudFirst`）与 L3 守卫（`:1003`） |
| `src/services/supabaseService.ts` | `:48-76` `:63` `:65` `:534` | `fetchWithTimeout` 包装器与其注入点 |
| `src/services/ttsCloudCacheService.ts` | `:396-434` `:413` `:468` `:482-518` `:496` `:514` `:527` `:815-853` `:824` `:830` `:839` `:875` `:917` `:935` `:963` | 云缓存 `get` / `downloadByPath` / `downloadByPathDetailed` / `downloadViaPublicUrl` / `verifyFileExistsDetailed` / `checkCloudAudioExists` / `getAnyEngine` |
| `src/services/geminiService.ts` | `:624` `:635` `:719` `:727` `:729` `:757-772` `:777` `:798` `:822` `:848-851` `:899-901` `:951` `:1200` `:1236` `:1242` `:1252` `:1363-1372` `:1365` `:1386` | 守卫、`runWithTimeoutSignal`、下载点、登记查询调用点 |
| `src/services/cloudAudioPaths.ts` | `:23` `:66` `:79` `:81-108` `:89-91` | `escapeLikePattern`、`lookupCloudAudioPaths`、空 client 守卫、待改的云端查询块 |
| `src/services/elevenLabsCacheService.ts` | `:301-303` | `getStale(text, voiceId, modelId)` |
| `src/components/manage/SentenceList.tsx` | `:8-16` `:11` `:160` `:164` `:182` `:273-274` `:296-309` `:298-303` `:320-325` | 生成中状态、定时器 effect、点击处理 |
| `src/pages/ManagePage.tsx` | `:263-338` `:270` `:274` `:280` `:287-290` `:289` `:294` `:308` `:312` `:317` `:321` `:1254` | `generateSentenceAudio`、L2 守卫、`fetchAudioBlob` 调用 |
| `src/pages/StudyPage/hooks/useDictationReading.ts` | `:15` `:199-209` | `PLAY_TIMEOUT_MS=15000`、15 秒竞速（不中止后台链路） |
| `src/services/elevenLabsService.test.ts` | `:422-424` `:460-462` `:531-533` | 三处 `advanceTimersByTimeAsync` |
| `src/constants/index.ts` | `:119` | `getSupabaseConfig().TIMEOUT = 30000` |

### A.2 本轮新建/修改的文件

| 文件 | 状态 |
|---|---|
| `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md` | 第四版方案原文（现行） |
| `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_FINAL.md` | 第二版，已被取代，保留供对照 |
| `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_REVIEW.md` | 审查报告（判定过程与实证记录） |
| `TTS_WEAK_NETWORK_TIMEOUT_REVIEW.md` | **本文档**（第四版 + 审查报告合并版，评审文档） |

---

## 附录 B：撤回与更正记录

| 时间 | 内容 |
|---|---|
| 2026-11-28 | **P1 第 16 条撤回**：此前判「`ttsCloudCacheService.ts:527` 是注释行、`downloadViaPublicUrl` 方法签名在 `:528`」**有误**。实读 `:520-543` 确认 `:527` 就是 `downloadViaPublicUrl` 的方法签名行，第一版的 `:527` 引用正确，该条无需改动。 |
| 2026-11-28 | **对「`validateApiKey` 不读 body，无此问题」的更正**：该说法只对 **ElevenLabs** 成立（`:992-1052` 只看 `response.status`）。**MiniMax 的 `validateApiKey` 读 body**（`:867`、`:878` 的 `await response.json()`），同样中招，且响应体卡住时无限期挂起。已列为 P1 第 17 条并纳入方案步骤 1.6。 |
| 2026-11-28 | **第三版判定**：四处修正（公共分段计时器 / `headerBudgetMs` / `.download()` 口径 / 最坏时长）方向全部正确；`.download()` 是 3 处、最坏时长约 90 秒两项，经全量搜索与实读确认。 |
| 2026-11-28 | **第四版三处修正**：`arm()` 幂等、用例时限按各方法真实上限、`finishOnTimeout` 整体包 `try/catch`。已并入现行方案。 |
| 2026-11-28 | **第五版判定**：五处补充中**四项成立**（戊/庚/辛/壬）、己项核心判断成立但实现需修两处。已并入第六版。 |
| 2026-11-28 | **第六版两处修正**：① 2.4b 的调用点清单漏了预取服务 `geminiService.ts:1365`（第五版把 `:798` 列了两次）；② 第五版新提的 `queryCloudAudioPaths` 少一道空 `client` 守卫，`supabaseService.client` 类型为 `SupabaseClient \| null`，类型检查会报错。 |
| 2026-11-28 | **第五版 2.4b 的三条技术依据已对 `postgrest-js@2.101.1` 源码逐条核实，全部成立**：`:801-804` 设 `this.signal`、`:108` 传入 fetch init、`:185-188` 对 `AbortError` 设 `code = ''`；`ilike`/`limit`/`eq` 均为就地改 `this` 并返回 `this`，链上任意位置设置信号都生效。 |
| 2026-11-28 | **MiniMax 十六进制传输量**已核实：`minimaxTtsService.ts:714`/`:859`/`:1060` 的 `output_format: 'hex'`，`:768`/`:1082` 的 `hexToBytes` 解码，线上传输量约为音频的 2 倍；1.0 的「2 MB 约 29 秒」按原始字节算，对 MiniMax 偏乐观但不影响 30 秒预算。 |

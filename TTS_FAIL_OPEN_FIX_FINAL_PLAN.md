# TTS 三条放行路径修复 · 终稿方案（v1.0）

> 2026-11-28 19:30 定稿。**状态：核心部分已实施并通过验证（2026-11-28 19:40–19:58，实施记录见文末「实施记录」）**。
> 本文件是三轮「方案-复核-裁决」的收敛终稿。此前各版方案、记忆日志中的旧行号表与本文件冲突处，**一律以本文件为准**。
> 实施前请重读本文件 §6 验证规程；实施须另获用户明确指令。

## 实施记录（2026-11-28）

已实施：Step 1（离线短路三处）、Step 2（删除 EL 离线队列，B1）、Step 4（:963 catch → UNCONFIRMED）、Step 5 的三条日志、Step 6（用例改 2 + 新增 12 + 证伪验证）、Step 7（文档与记忆）。详细记录见 `TTS_WEAK_NETWORK_DUPLICATE_GENERATION_PLAN.md` 第 8.5 节。

与本方案的差异：

- Step 3（云端日志分级）与 Step 5 的诊断面板计数器未做：不属于触发控制，不减少任何一次重复生成，改动面却扩大到云端服务和界面。
- Step 4：`blockAsUnconfirmed` 原定义在 `try` 内，`catch` 里访问不到；已提到 `try` 之外。
- Step 1c：离线拦截不调用 `blockAsUnconfirmed`（不记 30 秒记忆），与本文件 §1.5 的结论一致。
- Step 1d：`isBilledTtsEngine` 未上移，另加同位置的 `isOfflineAndBilled` 辅助函数（运行时才调用，不受定义顺序影响）。
- Step 3 的事实更正：§7「弱网重复生成两步方案未实施」有误，该方案已于当日 18:40 前实施并验证通过。
- 实施中发现：两处测试替身 `clearSentenceAudioMetadata` 同步返回 `undefined`，原先靠整体放行才没暴露；已改为 async（与本方案无关，但改 :963 后会暴露）。

---

## 0. 修复对象与定性（三条放行路径）

| # | 路径 | 现行为 | 定性 | 处置 |
|---|---|---|---|---|
| ① | 系统报离线 | 无条件放行 → EL 离线队列 → 联网自动补发、绕过守卫 | **真缺陷** | 收紧 + 删 EL 队列 |
| ② | 未配置云端 | 放行 | **正常态**（唯一正确行为） | 判定不变，补分级日志 + 诊断可见 |
| ③ | 守卫内部意外出错 | 整体 fail-open 放行 | **边界过宽** | 收窄为 UNCONFIRMED（计费引擎不生成） |

守卫既有不变量（`geminiService.ts:661` 一带成文）：**「登记查不到、无法确认 ⇒ 计费引擎不生成」**。①③ 的收紧方向都是向该不变量收敛，不是新造规则；② 是「无物可守」，放行即正确。

---

## 1. 关键机制事实（多轮实证，实施前提）

1. **EL 离线队列自动补发是 ① 的真正扣费机制**：`elevenLabsService.ts:784-788` 离线无缓存时把请求 push 进 `pendingRequests`（上限 3，`:114`）并返回补发才 resolve 的 Promise；`:141-144` online 事件触发 `:227-233` `processPendingRequests`，`:230` 直接调 `elevenLabsService.speak` 真发出——**不经过 geminiService 守卫、不查 sentences 表登记**。MiniMax 无此队列（`minimaxTtsService.ts:638-667` 离线直接报错），故只动 EL 侧。
2. **补发非必然扣费**：EL 补发走自身正常路径，会再查一次云缓存（`:811-830`，路径哈希含 modelId，`cloudAudioPaths.ts:39-50`）；同模型同音色命中 → 播旧录音不扣费。风险窗口 = 旧录音在**别的模型（如 v3 录音 + 现选 v4）或别的音色**路径下，EL 窄口径查不中。
3. **本地模糊缓存不看 modelId**：`elevenLabsCacheService.findByText`（`:442-478`）只按 `textPreview`（前 80 字符，`:455`）过滤；本地命中发生在守卫之前（`geminiService.ts:587`）。→ 离线队列真正咬人的场景收窄为**「这台设备本地完全没有该句录音」**（新设备/清过缓存/只在云端有）。
4. **守卫的 `:800` 离线判定太靠后**：`speak` 顺序是 `tryUnifiedCacheFirst`（`:1002` 调用）→ 守卫（`:1007` 调用），而 `tryUnifiedCacheFirst` 内部就有云端登记查询（`:616`/`:619` 一带，10 秒预算）+ 云端下载（`:624-647`）。只改 `:800` 做不到「离线不发云端请求」也做不到「立刻提示」→ **主短路必须前置**。
5. **`rememberDecision`（:773-782）绑定 online 监听，联网即清空 `cloudBlockedMemo`/`cloudUnconfirmedMemo`（:777-780）**。→ 离线拦截**不记 30 秒记忆**：决定正确（更简单），理由是「离线判断无需记忆」，不是「会被记忆挡住」。
6. **免费引擎豁免口径**：`isBilledTtsEngine`（`geminiService.ts:785`）过滤 edgeTts/webSpeech；守卫返回 UNCONFIRMED 后，`speak:1019`/`fetchAudioBlob:1316` 的过滤让免费引擎天然落到 API 分支。沿用此口径，免费引擎离线仍放行（webSpeech 离线可用；EdgeTTS 离线自然失败）。

---

## 2. 权威锚点表（2026-11-28 19:28 快照，mtime 核验无并发写入）

实施当天若任一文件 mtime 变化，先重读锚点再动手。

| 文件 | 锚点 | 用途 |
|---|---|---|
| `geminiService.ts` | `:800` | 离线无条件 ALLOW（守卫入口）→ 改 UNCONFIRMED 并挪到记忆检查之后，**留作第二道保险** |
| 同上 | `:614`/`:616` 之间 | **主短路插入点**：本地 4 段命中全部落空之后、云端登记查询 try 之前 |
| 同上 | `:785` | `isBilledTtsEngine` 定义（const 无提升，短路若在 :614 一带用到需上移或等价内联） |
| 同上 | `:963` | `catch { /* 整体 fail-open */ }` → 改 UNCONFIRMED 并记录异常对象 |
| 同上 | `:1002`/`:1007` | `tryUnifiedCacheFirst` → 守卫的调用顺序 |
| 同上 | `:1019`/`:1021` | speak 的计费引擎 unconfirmed 拦截分支（`:1016` 是「回收音频播放失败→CLOUD_AUDIO_PLAY_FAILED_ERROR」分支，勿混） |
| 同上 | `:1278` 一带 | fetchAudioBlob 二次登记查询前 → **第二处短路插入点** |
| 同上 | `:1316`/`:1320` | fetchAudioBlob 的 unconfirmed / blocked 拦截分支 |
| `elevenLabsService.ts` | `:47`/`:114`/`:127`/`:141-144`/`:227-233`/`:772-792`/`:784-788` | 队列删除面（类型/上限/数组/online 分支/processPendingRequests/离线分支本体）；`:773-782` 陈旧缓存分支**保留** |
| 同上 | `:940`/`:1251` | `response.blob()` 无 arrayBuffer 兜底（iOS 缺口，**本次不修**，见 §7） |
| `minimaxTtsService.ts` | `:638-667` | 离线直接报错、无队列（不动） |
| 测试 | `geminiService.guard.test.ts:389` | 「离线 → 不进守卫，维持原行为」现断言 `success:true`（:396-398）→ **必须改写** |
| 测试 | `elevenLabsService.test.ts:1151` | 「iOS 离线状态无缓存且队列已满时应返回错误」依赖队列 → **必须改写** |
| 文案 | `CLOUD_AUDIO_UNCONFIRMED_ERROR` | 已存在；`StudyPage.tsx:521` 识别 + `:525` 4 秒自动消失，**不新增文案** |

---

## 3. 实施步骤（7 步，5 个产品文件 + 测试 + 文档）

### Step 1 — 离线短路（三处，判定收紧）

**1a. 主短路**（`geminiService.ts` `tryUnifiedCacheFirst`，插在 `:614` 本地命中 try/catch 之后、`:616` 云端登记查询 try 之前）：

- 条件：`!navigator.onLine && isBilledTtsEngine(engine)`（`navigator` 不存在时不拦，保持现状）。
- 行为：`return { success: false, error: CLOUD_AUDIO_UNCONFIRMED_ERROR }`（复用现有文案，StudyPage 已识别、4 秒消失）。
- **不记 30 秒记忆**（§1.5）。本地缓存命中路径在短路之前，**离线有本地录音照播**，不受影响。

**1b. 第二短路**（`fetchAudioBlob`，`:1278` 二次登记查询前）：同条件、同行为（该处返回 `null` 由调用链按既有回退处理）。

**1c. 守卫 `:800` 改造（第二道保险）**：把 `if (!navigator.onLine) return ALLOW;` 改为——先走记忆检查（挪到 `popMemo` 之后），仍离线则 `return blockAsUnconfirmed('离线，无法确认云端是否已有录音')`；`isBilledTtsEngine` 过滤天然放行免费引擎。1a/1b 在前，此处通常不会到达，保留防旁路（如未来新调用方）。

**1d.** `isBilledTtsEngine` 上移到 `tryUnifiedCacheFirst` 之前（或短路处内联等价判断），避免 const 暂时性死区/阅读障碍。

### Step 2 — 删除 EL 离线队列（B1 断队列，产品语义：离线点的句子**恢复后不自动出声**）

`elevenLabsService.ts`：
- 离线且 `getStale`（`:773-782`）无命中 → **不再入队**，直接返回现有文案「当前处于离线状态，且无可用缓存。请连接网络后重试」（不新增文案；若现无此句则返回同义离线提示并注明）。
- **保留** `:773-782` 陈旧缓存分支（离线能播旧录音是最好的结果）。
- 删除面：`PendingSpeakRequest`（`:47`）、`MAX_PENDING_REQUESTS`（`:114`）、`pendingRequests`（`:127`）、`updateNetworkStatus` 的 online 分支（`:141-144`）、`processPendingRequests`（`:227-233`）、离线入队段（`:784-788`）、`getPendingRequestCount`（`:1165`）、`clearPendingRequests`（`:1169`）。
  - 后两个**全项目零调用方**（grep 已核）；设置页 pendingCount 来自 `syncQueueService`（数据同步队列），**不影响设置页 UI**。
  - `networkOnline`（`:123`）仍被 `getNetworkQuality`（`:1162`）使用，**保留**。
- 选 B1 不选 B2（恢复时重查守卫再补发）的理由：B2 把守卫引入 EL 层、破坏分层；且离线点的句子恢复时用户多半已不想听，自动补发=突然出声+扣费。B2 需求出现时另行立项。

### Step 3 — `:801` 未配置云端：判定不变，补分级日志

- `if (!supabaseService.client) return ALLOW;` **保持不变**。
- 区分两种成因（`supabaseService.ts` 的 `_client = null` 三处 `:381/:539/:571` + 初始化失败 `:540-556`）：
  - 从未配置 → debug 级日志（纯本地模式，正常）；
  - 曾配置过但初始化失败/被重置 → **warn** 级日志 + 诊断面板提示「云端功能不可用，已降级为本地模式」（用户需知道自己失去了云端去重保护）。

### Step 4 — `:963` catch 收窄

- `catch { /* 整体 fail-open */ }` + `return ALLOW;` → `catch (err) { console.warn('…守卫内部异常…', err); return blockAsUnconfirmed('守卫内部异常'); }`（即 UNCONFIRMED，计费引擎不生成、免费引擎经 `isBilledTtsEngine` 放行）。
- **异常对象必须记录**（现 catch 连 err 都丢弃，是排查最后一条线索）。
- 采用「整体 UNCONFIRMED」而非「判定段/执行段分段」：更简单，与 `:661` 不变量一致。**代价已明确接受**（§5.2）：守卫自身出未预期 bug 时计费引擎报「网络不佳」而非出声（制造哑巴），本地缓存播放不受影响。
- try 块内容错边界（多轮解剖）：`lookupCloudAudioPaths`/`clearSentenceAudioMetadata`/`verifyFileExistsDetailed`/`downloadByPathDetailed`/`buildHashCandidates` 均自带容错，真正能裸奔到 `:963` 的只有 `popMemo`/`rememberDecision`/settings 读取等**本地同步路径**。

### Step 5 — 观测（三条放行全部可见）

- 三处放行各加 `console.warn`（离线拦截 / 未配置降级 / 内部异常），现三处完全静默。
- `DiagnosticsPanel.tsx` 暴露三个计数器（本次会话内三条各触发多少次）。

### Step 6 — 用例（改 2 + 新增 9 + 证伪验证）

**必须改写的 2 条**：
1. `geminiService.guard.test.ts:389`「离线 → 不进守卫，维持原行为」（现断言 `result==={success:true}` 且 download/verify 未调）→ 拆成两条：计费引擎断言 `success:false` + `elSpeak` 未被调用；免费引擎断言放行。
2. `elevenLabsService.test.ts:1151`「离线无缓存且队列已满时应返回错误」→ 改为「离线无缓存 → 直接返回离线错误，不入队」。

**新增 9 条**：
1. 离线 + 计费引擎（v3/v2/v4/minimax 参数化）→ 不生成、不进队列、不扣费
2. 离线 + 免费引擎 → 放行
3. 离线 + 已有 blocked 记忆 → 拦截（验证记忆检查先于离线判断）
4. 离线 + 命中陈旧/本地缓存 → 播缓存，不生成
5. 离线全程零云端请求（断言 lookup/download 未被调）
6. 离线 `fetchAudioBlob` 返回 null
7. 离线不进 `elevenLabsService.speak`（队列移除后无永不 settle 的 Promise）
8. 联网后同句正常走守卫（补发语义消失）
9. 守卫内部抛异常 → 计费引擎不生成（`:963` 专属用例，现缺失）

**证伪验证**（实施完成后做一次）：临时回退 `:800`/短路，确认新用例精确失败后还原，证明用例真的咬住新行为。

### Step 7 — 文档与注释同步

- `TTS_WEAK_NETWORK_DUPLICATE_GENERATION_PLAN.md` 新增 8.5 节（记录本修复与弱网两步方案的边界）。
- 同步各改动点代码注释；工作记录写 `.workbuddy/memory/2026-11-28.md`（**只写这一个文件**，另一份 `20261128.md` 是历史双写产物，不再追加）。

---

## 4. 不新增文案清单

| 场景 | 复用文案 |
|---|---|
| 离线 + 计费引擎 + 无本地缓存（守卫/短路） | `CLOUD_AUDIO_UNCONFIRMED_ERROR`（StudyPage:521 识别、:525 4 秒消失） |
| 离线 + EL 层直连（旁路） | 现有离线提示「当前处于离线状态，且无可用缓存…」 |
| 守卫内部异常 | `CLOUD_AUDIO_UNCONFIRMED_ERROR`（同上） |
| 云端降级（:801 warn） | 诊断面板文案（唯一新增，非报错 toast） |

---

## 5. 代价与已知连带影响（实施前必读）

1. **离线时朗读链会连着跳句**：`fetchAudioBlob` 离线返回 null，触发两条朗读链回退（`useDictationReading.ts:200/278`、`useRandomListening.ts:210/340`）——离线每句立刻失败并停在该句/跳到下一句。体验代价，接受（离线本就无新音频可听）。
2. **`:963` 放弃「执行段出错不制造静音」**：守卫自身 bug 时计费引擎变哑（报「网络不佳」），本地缓存播放不受影响。与 `:661` 不变量一致的取舍，已在 Step 4 明确接受。
3. **离线点的句子恢复后不自动出声**（B1 产品语义）：需用户联网后再点一次。换来的是**绝不自动扣费、绝不突然出声**。
4. **残余洞（不在本次范围）**：换过音色 + 弱网场景仍可能重复生成——那是弱网两步方案（`TTS_WEAK_NETWORK_DUPLICATE_GENERATION_PLAN.md`，候选扩全模型变体 + 计费引擎拦截）的范围，与本修复是两条独立轨道。
5. `navigator.onLine` 是建议值：`true` 时走既有「查不到→unconfirmed→不生成」路径不受影响；`false` 时才走新短路。假在线（状态为 true 但实际不通）由既有查询超时/失败路径兜底。

---

## 6. 基线与验证规程（实施后判定「无新失败」用）

**实施前先重跑基线**（工作区有并发改写史，勿沿用记忆里的旧总数）。最近实测参考：

| 项 | 数值 | 归因 |
|---|---|---|
| `npx tsc --noEmit` | **13 条** | 12×`elevenLabsService.test.ts` TS2341（MockAudio._src 私有属性）+ 1×`useRandomListening.test.ts` TS2305 |
| 全量 `vitest --no-file-parallelism` | 269 条用例 / **16–17 条失败**（两次跑差异 1） | ①`elevenLabsService.test.ts` 5 条（iOS arrayBuffer 降级用例，与 tsc 类型错误**同文件不同因**）②`useRandomListening.test.ts` 4 条（文件级坏，TS2305）③`audioKeepAlive` 6 条 ④`StudyPage.test.tsx` 跨天用例 **flaky**（16/17 差异来源）⑤`localStorageService.test.ts` 文件级失败 |
| v4 相关 4 文件 | 67/67 绿 | 勿碰 |

**判定规程**：
- 「无新失败」按**文件名 + 用例名逐条比对**，不看总数（flaky 与文件级失败会污染总数）。
- 并行跑有 vitest EPERM 整文件缺席 flake，比对须用 `--no-file-parallelism`。
- iOS arrayBuffer 5 条存量失败**允许保持红**（不在本次范围），但不得再增。

---

## 7. 明确不在本次范围（勿顺手动）

| 项 | 现状 | 归属 |
|---|---|---|
| iOS arrayBuffer 兜底（`elevenLabsService.ts:940/:1251` 仅 blob()） | 5 条用例仍红 | 独立缺陷，建议单独立项（补 blob→arrayBuffer 降级） |
| 弱网重复生成两步方案（候选扩全模型变体 + 拦截） | 方案已裁决正确，**未实施** | `TTS_WEAK_NETWORK_DUPLICATE_GENERATION_PLAN.md`，等用户指令 |
| 美音相关改动 | **未做**（grep 无痕迹） | 用户另行指令 |
| 文档表头版本号笔误（v2.1 vs v2.2） | 未同步 | 随下次文档维护 |
| /tmp 三个遗留备份 | 未清理 | 用户确认后处理 |
| SettingsPage:108 `modelId?` 可选参数 | 隐患未修 | 低优先 |
| 账号侧 v4 权限探针（v2 §11 两步 curl） | 未跑 | 用户账号侧操作 |

---

## 8. 规模与影响面汇总

- **产品文件 5 个**：`geminiService.ts`、`elevenLabsService.ts`、`DiagnosticsPanel.tsx`、（`supabaseService.ts` 仅日志辅助/可选）、注释若干；测试 2 改 + 9 新增；文档 1 节 + 记忆。
- **约 60–80 行**（含用例）。不含 API 端点变更、不动数据库、无数据迁移、不新增用户可见文案（除诊断面板提示）。
- speak（`:1004` 一带）与 fetchAudioBlob（`:1311` 一带）共用守卫，两条播放路径同等生效。

---

## 9. 产品语义定案（不再留待裁决）

**离线时点句子、网络恢复后不自动出声（B1）**。理由：恢复瞬间自动补发 = 突然出声 + 可能扣费 + 需把守卫引入 EL 层（破坏分层）；而「离线点的句子」在恢复时用户多半已不想听。用户联网后再点一次，守卫正常查云端——有录音播旧的，没有才生成。若后续要「恢复即自动播」，按 B2 单独立项（守卫回传 + 补发前重查），不在本次混做。

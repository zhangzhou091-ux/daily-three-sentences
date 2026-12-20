# 弱网重复生成优化方案（v1 方案稿 + v3.1 实施记录）

> 状态：**已按 v3.1 实施（2026-11-27），尚未部署**。实施内容、与方案稿的差异、验证结果见文末「v3.1 实施记录」。
> 下文「方案稿 v1」保留为决策历史；其中两处已被后续对证推翻——① 方案 A 不能用 `fetchAudioBlob` 预取（会变成预生成）；② 「播放路径不拦截」已被 HEAD-blocked 取代（见实施记录）。

## 方案稿 v1（历史）

> 背景：用户实测确认「重复生成只在信号差时发生」= 修复部署后剩余原因中的 fail-open 设计内放行。
> 目标：在不破坏「弱网绝不静音」原则的前提下，把弱网场景下的 TTS API 浪费降到最低。
> 约束：主要使用环境为 iPhone 17 标准版 iOS Safari。**iOS Safari 不支持 Network Information API**（`navigator.connection` 为 undefined，`isWeakNetwork` 在 iPhone 上恒为 false，见 `ManagePage.tsx:21-26` 注释自证）——一切方案不得依赖连接质量探测。
> 状态：~~方案稿，未实施~~ → 已按 v3.1 实施，见文末。行号以本备份目录为准。

## 弱网重复生成的现行链路（现状）

播放路径守卫 `tryCloudRecoveryBeforeApi`（`geminiService.ts:680-757`）：
1. 元数据确认（本地 IndexedDB → 云端 sentences 表兜底）→ 有路径
2. 下载尝试：`downloadByPathDetailed`（SDK）1 次 → 网络错误分支 → `downloadViaPublicUrl`（直链）1 次
3. **两次尝试几乎立即失败（弱网超时/请求失败）→ 放行 → 调 TTS API 重新合成**

问题实质：弱网下「重试下载」只给了 2 次几乎零间隔的机会，而「生成」的代价（TTS API 请求 + 合成等待 + 结果下载 + 上传 Storage）**比耐心重试一次 ~50KB 的下载更重**——弱网时生成本身也要 5-15 秒。把同样的等待时间花在下载重试上，成功率不低于生成且零 API 费用。

## 方案 A（P0 · 治本）：当日学习池音频预缓存

**思路**：弱网问题的根源是「要播的音频不在本地」。在网好时把当天要学的句子音频提前拉进本地缓存，弱网播放直接本地命中，整条弱网链路根本不触发。

**实现**：
1. 新增预取模块（如 `src/services/audioPrefetchService.ts`）：对给定句子列表逐句调 `geminiService.fetchAudioBlob`（已有幂等原语——本地有则零网络；云端有则下载并经 `syncToLocalCache` 落 IndexedDB，见 `geminiService.ts:1064/1074` 实证）
2. 触发点：StudyPage 挂载后 + `online` 事件 + 学习池/朗读池就绪时；并发限制 2-3，失败静默不重试（下次触发自然补）
3. 范围：当日学习池（约 5-10 句）+ 顺序朗读池前 N 句；约几百 KB，数据量可忽略
4. iOS 约束适配：**不用 `navigator.connection` 判断网质**（iPhone 上恒 undefined）——直接 `navigator.onLine` 门 + 并发小 + 失败静默；`saveData` 仅在支持处（Chromium）作为礼貌跳过
5. 可选：设置页加「允许蜂窝网络预取」开关（默认开，因量小；iOS 无法区分蜂窝/WiFi，说明写进开关文案）

**效果**：已预取的句子在弱网下播放 = 本地缓存命中 = **零网络零 API**。这是对「信号差才发生」的直接根治。

**规模**：新模块 ~80 行 + StudyPage 挂载钩子 ~15 行 + 可选设置项。风险低（fetchAudioBlob 是现成幂等链路，预取只是提前调用它）。

## 方案 B（P1 · 对症）：守卫「耐心下载」替代「立即生成」

**思路**：弱网时把等待时间从「花在 TTS API 上」改为「优先花在下载重试上」。

**实现**（改 `tryCloudRecoveryBeforeApi` 的网络错误分支，`geminiService.ts:744-752`）：
- 网络错误（非 404）时进入退避重试：最多 3 轮，每轮「SDK download + public URL 直链」，轮间隔 500ms / 1.5s / 3s，总预算 **≤ 10 秒**
- 预算约束：`fetchAudioBlob` 外层竞速超时为 15 秒（`useDictationReading.ts` 取音频阶段），守卫重试预算 10s 留 5s 余量；`speak` 链无外层竞速，自然兼容
- 404 分支**不变**（孤儿自愈语义保持）；重试耗尽 → 照旧放行生成（fail-open 底线不动，绝不静音）
- 每轮重试间用 `playGenerationRef`/代数机制不适用（这是 geminiService 层）——用简单的预算计时器防无限等待

**效果**：弱网下云端确有音频的句子，大概率在 10 秒内下载成功（省 API 费用）；少数耗尽场景行为与现状完全一致。

**规模**：单函数内改 ~25 行。风险低（只在「即将调 API」的分支内加重试，正常路径零改动）。

## 方案 C（P1 · 管理页手动生成 fail-closed）

**思路**：播放路径必须 fail-open（弱网绝不静音），但**管理页手动点「生成」是用户在场的人工动作**——查询失败时明确告知并阻止，优于静默重复生成。

**实现**：
1. `checkCloudAudioExists` 返回值增加错误区分：`{ exists: boolean; error?: boolean }`（云端查询抛网络异常时 `error: true`，与「查到没有」区分）
2. `ManagePage` L2 守卫（`ManagePage.tsx` generateSentenceAudio）：`guard.error === true` 时弹「网络不佳，无法确认云端是否已有语音，请稍后再试」并 return（不生成）
3. 播放路径不引入此语义（`tryCloudRecoveryBeforeApi` 的 catch 保持放行）

**规模**：服务层 ~10 行 + 页面 ~8 行。风险低。

## 否决的方案（含理由）

- **API 调用前最后一次 HEAD 确认**：在正常路径加延迟，且方案 B 的重试已覆盖同一目标——收益不抵代价
- **播放路径 fail-closed**：弱网 = 用户没声音，违反本项目第一原则，八轮对证已三次确认此底线
- **基于 `navigator.connection` 的分档策略**：iPhone 上该 API 不存在（本方案文档开头约束），分档在主要使用环境上不可实现

## 不做的事

- 不改 `19f85d5`/`373e290`/`7d06043` 已上线的守卫语义（404 自愈、元数据正向确认、fail-open 底线）
- 不做全量句子预取（只预当天池子，数据量与必要性平衡）
- 不引入后台同步/Service Worker 后台预取（iOS PWA 后台限制不可靠，前台挂载时预取已足够）

## 实施顺序与验收

**顺序**：A（P0）→ B、C（可并行，均小改）。

**验收标准**（真机 iOS Safari）：
1. 网好时打开学习页 → 控制台（dev 构建）出现预取日志 → 断网/弱网播放已预取句子 → 本地命中、无任何 API 痕迹（dev 日志）/ 无新 TTS 计费
2. 弱网（可模拟限速）播放未预取且云端有音频的句子 → 守卫重试日志出现 3 轮 → 最终「云端回收命中」而非「合成完成」
3. 管理页弱网点「生成」→ 弹「网络不佳」提示、不发起生成
4. 回归：正常网速播放/生成行为与现状完全一致（A/B/C 均不改正常路径）

## 现状代码事实（方案依据，均已实读核实）

| 事实 | 位置 |
|---|---|
| 守卫下载重试仅 2 次（SDK+直链）且零间隔 | `geminiService.ts:728-753` |
| 云端取回后回写本地缓存（幂等预取原语） | `geminiService.ts:1064/1074`（fetchBlob 链）+ `733/748`（守卫链） |
| iOS Safari 无 Network Information API | `ManagePage.tsx:18-26`（注释自证 + `!conn` 降级） |
| 取音频阶段外层竞速 15 秒 | `useDictationReading.ts`（P1 两段式超时） |
| 404 孤儿自愈语义 | `geminiService.ts:737-742` |

---

# v3.1 实施记录（2026-11-27，本地已完成，未推送部署）

## 全系统统一不变量

**正向确认存在（元数据在手 + 探测为存在）⇒ 永不生成；确认不存在（404）⇒ 清陈旧元数据后放行自愈；无法确认 ⇒ 放行。**

> 这取代了 v1 方案稿里「弱网绝不静音」的播放路径底线。依据：该底线是 AI 侧的设计取舍，用户从未明确要求；而「禁止重复生成」用户五次以上明确强调。代价（已向用户明示）：弱网下「云端已有但取不回」的句子，从「能听到但重复计费」变成「明确拦截、零计费、听不到」。

## 实施清单（按实际依赖顺序 2 → 3 → 4 → 5 → 1）

| 序 | 项 | 落点 | 内容 |
|---|---|---|---|
| 2 | 三态化 | `ttsCloudCacheService.verifyFileExistsDetailed` | 返回 `exists / notFound / unknown`。非 2xx/404/403 时退化 1 字节 Range GET，只有错误体给出明确 404 证据才判 `notFound`，否则一律 `unknown`。旧 `verifyFileExists` 保留布尔语义（仅 `exists` 为 true） |
| 3 | 耐心下载 | `geminiService.runCloudRecoveryBeforeApi` | 10 秒硬预算，最多 3 轮「SDK → 直链」，轮间退避 500ms / 1500ms。下载层只加可选 `AbortSignal`（`downloadByPathDetailed` / `downloadViaPublicUrl`），不在内部重试 |
| 4 | HEAD-blocked | 同上 + `speak` / `fetchAudioBlob` 两个调用点 | 预算耗尽后做三态探测：存在 → 拦截并提示「云端已有语音，当前信号差无法取回，请稍后重试」；404 → 自愈；unknown → 放行。仅对计费引擎（ElevenLabs / MiniMax）生效 |
| 5 | 管理页 fail-closed | `checkCloudAudioExists` + `ManagePage` + 两处服务层兜底 | 返回值增 `error` 标记：阶段 2 查询异常（`PGRST116` 零行除外）或阶段 3 任一候选为 `unknown` 且无任一确认存在。管理页遇 `error` 阻止并提示；服务层兜底遇 `error` 拒绝生成 |
| 1 | 预缓存（下载版） | 新增 `audioPrefetchService.ts`、`useAudioPrefetch.ts`、`geminiService.fetchCachedAudioOnly` | 只走「本地缓存 + 云端回收」，**结构上没有 TTS API 分支**。学习页挂载延迟 2.5s、朗读池变化、网络恢复时触发；并发 2、单句 8s 超时、连续 3 句取不到即本轮收手、离开页面取消 |

## 与定稿规格的三处差异（均为实施中的自审结论）

1. **单次请求超时不是一律 `min(4s, 剩余预算)`，改为渐进式**：首个请求拿满剩余预算，其余请求才用 `min(4s, 剩余)`。一律 4s 会把「慢但在动」的下载（例如 6 秒下完）三次全部砍断、最后误拦截；渐进式下快速失败场景与原规格完全一致，只是多了「慢下载能完成」这一种成功情形。已由单测固定。
2. **进守卫之前的两次下载保持不带超时**（`fetchAudioBlob` 与 `tryUnifiedCacheFirst` 里的 `downloadByPath`，均为既有行为）。推演结论：给它们加 4s 上限同样会误伤慢下载，而挂死场景的总时长加不加几乎一样（朗读链里这段时间本就被外层 15s 竞速占满）。
3. **新增三项规格外的配套**（规格没写但不加会出新问题）：
   - 拦截记忆（TTL 30s，网络恢复即清）：朗读链每句会连续进守卫多次，没有它弱网下每句要空转约 1 分钟才跳句
   - 同一句并发进守卫共用同一次下载：取音频竞速与 speak 兜底会同时进入，否则弱网下请求量翻倍
   - 拦截只对计费引擎生效：EdgeTTS / Web Speech 不耗额度，拦截只会白白制造静音

## 已知边界（设计内，未处理）

- 进守卫前的首次下载若挂死，要等网络层自己报错（iOS 上可能长达数十秒）才会进入守卫并给出提示——期间无声音，但**不会生成**。
- 拦截记忆 30s 内，即使信号已恢复但未触发 `online` 事件，同一句仍直接拦截；30s 后自动重试。
- 极端弱网下探测本身也失败（unknown）→ 仍放行生成，这是 fail-open 的保留边界。

## 验证结果

- 类型检查：源码零错误（13 条既有错误全在 `elevenLabsService.test.ts` / `useRandomListening.test.ts` 两个旧测试文件，与改动前一致）
- 生产构建：成功
- 新增单测 51 条，全部通过：`ttsCloudCacheService.test.ts`（26 条，三态判定 + error 标记 + 下载 signal）、`geminiService.guard.test.ts`（25 条，拦截 / 放行 / 自愈 / 耐心下载轮次 / 拦截记忆 / 并发合并 / 预取绝不调 API）
- 回归：`src/pages` + `src/services` 共 148 条，18 条失败与已部署版本逐条比对后确认全部为既有失败（部署版本同样稳定失败）；另有 1 条部署版本里就存在的间歇性用例（`audioKeepAlive` 的「息屏播放恢复」组，依赖链未触及本轮改动的任何文件）。对照方法：把已部署提交 `7d06043` 展开到临时目录，用同一套依赖跑同一批测试。

## 真机验收（待用户执行，iPhone 17 标准版 Safari）

1. 正常网络打开学习页 → 稍后播放当天句子应直接本地命中；ElevenLabs 后台无新增生成记录
2. 弱信号下播放「云端已有但未缓存」的句子 → 出现「云端已有语音，当前信号差无法取回，请稍后重试」提示，ElevenLabs 后台**无**该句的新记录
3. 弱信号下在管理页对「云端已有」的句子点生成 → 被阻止并提示网络不佳
4. 核对 ElevenLabs 后台：修复前同句存在重复记录，修复后应归零

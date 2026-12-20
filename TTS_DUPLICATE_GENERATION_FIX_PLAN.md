# TTS 重复生成修复方案（实施设计稿 v2.1 · 合并定稿）

> 基线：五轮对证最终定论（见 `.workbuddy/memory/2026-11-17.md`）。
> v2 说明：合并两份独立方案的优势定稿——主体采用「复用既有重试队列 + 错误类型区分 + getPublicUrl」的工程化设计，并入 v1 的 `count === 0` 判定、回归保护测试项与私有桶退化说明。
> v2.1 说明：经第六轮外部评审对证后微调——吸收两点实施细节（队列挤占提示、本地写失败分类日志）与一点弱网优化（skipFileVerify），并复核确认评审所提「flush 挂载点 / 手工拼 URL / 独立队列」三项修正针对的是 v2.1 已排除或已采用的设计，无需改动。
> 状态：**已实施（2026-11-17 五项修复 + 2026-11-18 追加修复 6，均在本目录执行）**。验证：`tsc --noEmit` 新增代码零错误（既有测试文件 15 条类型错误与本次无关）；`vite build` 成功；ManagePage.test.tsx 通过；elevenLabsService.test.ts 7 个 iOS 兼容用例与 StudyPage.test.tsx 1 个跨天用例为改动前既有失败（未触碰相关逻辑）。**修复已推送正式仓库 main（commit `19f85d5`，五项修复；修复 6 待同路径推送）**。行号以本备份目录为准。

## 设计总原则（不可违反）

1. **fail-open 收敛**：任何校验、下载失败 → 放行生成，绝不制造静音。已作废「元数据 404 → 拦截重生成」规则（404 = 文件确认不存在 = 重生成是合法自愈）。
2. **守卫只做正向确认**：确认存在 → 尽力取回（重试下载 + 直链兜底）；取不回 → 放行生成。
3. 不改变播放链现有的「参数变化播放旧录音」兜底行为（`findByText` 模糊命中 + 元数据路径下载，两者都不动）。**播放路径同时是 pending 状态唯一的自动修复通道，不得阻断。**
4. 修复 3/4 依赖 bucket 为 `public: true`（`ttsCloudCacheService.ts:240-243` 自建桶已满足）；未来若改私有桶，直链探测 403 时退回 SDK download 判定（200→存在，404→不存在），行为仍 fail-open。

---

## 修复 1（P0）：上传成功后元数据写失败纳入重试

**堵最常见事故源：跨设备孤儿文件（Storage 有文件、sentences 表无路径）。**

- **位置**：`ttsCloudCacheService.ts` — `executeUpload`（L73-162）、`updateSentenceAudioPath`（L168-219，云端写表失败目前仅 warn，L211-213）。
- **改法**（复用既有重试机制，改动最小）：
  1. `updateSentenceAudioPath` 返回 `boolean`（本地写成功且云端写成功）。**判定失败的条件除 `error` 外，必须包含 `count === 0`**——update 匹配 0 行（句子行尚未同步到云端表）时不报错但什么都没写，须视为可重试状态（行稍后由 `syncQueueService` 同步，届时 update 才能命中）。
  2. `UploadTask` 增加可选 `metadataOnly: true`；`executeUpload` 上传成功但元数据写失败时，任务以 `metadataOnly` 重新入队，走既有的 `MAX_UPLOAD_RETRIES` + 退避逻辑（L124-133）。本地 IndexedDB put 幂等，重做无害。
  3. `metadataOnly` 任务跳过 `storage.upload`，只执行元数据写入。
- **不做持久化重试队列**（明确决策）：iOS PWA 被杀会丢内存队列，持久化复杂度不匹配收益。接受残余窗口：「重试耗尽 + 会话被杀」的跨设备孤儿——该场景下次任意设备生成时会经守卫→生成→上传→元数据重试自动闭环，只损失一次冗余生成。同设备不受影响（本地路径已先写入）。
  - **v2.1 复核**：外部评审曾主张「封顶 50 条、FIFO、flush 时按当前句子集过滤」的有界 localStorage 持久化可改变性价比。复核结论：维持不做（最小改动原则 + 自愈闭环已成立），记为**后续可选升级**——仅当残余窗口在实践中高频出现再启用。若将来实施，**flush 触发点必须挂在 Supabase 客户端就绪时机（`isSupabaseReady()` 首次为 true 或初始化回调），严禁挂 `ensureBucket` 成功处**——后者是惰性的：仅首次上传（`executeUpload` L81-84）或用户手动触发诊断/设置检测（`DiagnosticsPanel.tsx:307`、`SettingsPage.tsx:814`）时执行，整个会话不上传就永不 flush（已实查调用点核证）。
- **实施细节（v2.1 吸收）**：
  1. **本地写失败分两类记日志**：「本地句子不存在」（L190，重试本地写入无意义，`metadataOnly` 重试实际服务的是云端写入）与「IndexedDB put 异常」（L192-193）。不改设计，仅日志区分，便于排查。
  2. **队列挤占提示**：`metadataOnly` 任务复用 `uploadQueue` 时可能被批量上传任务挤占（共享并发位）。默认接受（元数据写入轻量、退避已有）；仅当实测出现饥饿，再考虑独立队列且并发为 1——按最小改动原则，本期不预建。
- **验收**：mock 云端 update 报错 → 控制台出现 `metadataOnly` 重试日志；恢复后重试成功；设备 B 的 L2 守卫能查到路径。

## 修复 2（P1）：pending 状态语义修正

- **位置**：`ManagePage.tsx` L252-258（L1 守卫）。
- **现状**：`'pending'`（上次生成中断的占位符）被 truthy 判断当真实路径拦截，提示「云端已有语音」——但 pending 意味着上传失败、云端大概率**没有**文件，提示语义反了。
- **改法**：
  1. L1 拆分：字段 === `'pending'` 走独立分支，提示「上次生成未完成（云端无文件），请先清除语音缓存后重试」。逃生通道已验证（`sentenceAudioService.ts:47-52` → `storageService.clearSentenceAudio` 能清掉 pending）。
  2. 可选增强（本期可不做）：pending 且 `ttsCloudCacheService.getQueueLength() === 0 && getActiveUploads() === 0`（上传队列空闲 = 确定失败，L597-603 已有现成方法）时自动清字段并允许直接重新生成。
- **播放路径不改**：`downloadByPath('pending')` 失败后落 API 重生成、上传成功后自愈元数据——这是当前唯一能自动修复 pending 的路径。
- **验收**：字段置 `'pending'` 点生成 → 新提示；真实路径 → 维持拦截；清缓存后可重新生成。

## 修复 3（P1）：播放路径正向确认 + 重试下载（防弱网重复生成）

**堵第二大来源：元数据路径存在但下载失败（弱网）→ 直接落 API 生成。**

- **位置**：`geminiService.ts` 两个 API 分发点——speak 链（`tryUnifiedCacheFirst` 返回 null 后、引擎分发前，L681-683 附近）与 fetchBlob 链（缓存链全部 miss 后、L978 引擎分支前）。ManagePage 的 L2 不动。
- **改法**：
  1. **错误类型区分**：新增 `downloadByPathDetailed(storagePath)`，返回 `{ blob }` | `{ notFound: true }` | `{ error: true }`（当前 `downloadByPath` L352-384 把三者全塌缩为 null）。原 `downloadByPath` 保留为薄包装（返回 `Blob | null`），存量调用点（`getAnyEngine`、geminiService 四处）零改动，重构半径受控。
  2. **直链兜底用 SDK API**：`client.storage.from(BUCKET_NAME).getPublicUrl(path)` 取直链 URL + `fetch` 再试（桶 public:true，无需鉴权、走不同传输路径，SDK 下载抖动时常常可用）。不用手工拼 URL 字符串。
  3. **判定规则**（挂在两条播放链的 API 分支前，统一 helper）：
     - `notFound`（确定孤儿）→ 放行生成，**顺带清掉该句陈旧元数据字段**；
     - 网络错误 → 重试一次（含直链）→ 仍失败放行生成（fail-open，可用性优先）；
     - 重试拿到 blob → 复用播放并回写本地缓存，**跳过 TTS API**；
     - 仅 `networkQuality !== 'offline'` 时启用。
  4. 元数据完全缺失（云端表也无路径）→ 无从取回，直接放行生成（与现状一致）。
- **验收**：设备 B（清 IndexedDB、已登录）播放云端已有句 → 日志出现「直链重试命中」、无 TTS API 请求；Slow 3G 下载超时 → 仍走生成不静音；404 孤儿 → 放行生成且元数据被清理。
- **风险**：守卫命中场景多 1-2 个请求延迟（远小于一次 TTS 合成）；多设备并发竞态维持既有结论（upsert 同路径覆盖，无孤儿），不做分布式锁。

## 修复 4（P2）：verifyFileExists 换 HEAD 直链探测

- **位置**：`ttsCloudCacheService.ts` `verifyFileExists`（L610-639，仅 L2 守卫阶段 3 调用）。
- **改法**：`getPublicUrl(path)` + `fetch HEAD`——2xx → 存在；404 → 不存在；其他/异常 → false（维持 fail-open「未能确认」语义）。若服务端不支持 HEAD，退化用 `Range: bytes=0-0` GET（206/404 判定）。函数签名与返回语义不变，调用方零改动。
- **收益**：一次请求替代 list，去掉 search 语义依赖与全量目录开销，弱网成功率更高。
- **风险**：私有桶直链 403 会误判——保留 SDK download 作第二判定（见总原则 4）；当前 public:true 下直链即足够。

## 修复 5（P2 附带加固）：守卫查询的 username 过滤与 ilike 转义

- **位置**：三处 `sentences` 表查询——`ttsCloudCacheService.ts` `checkCloudAudioExists` 阶段 2（L670-684）、`geminiService.ts` 两处兜底直查（L625-638、L941-954）：
  1. 补 `.eq('username', supabaseService.userName)`（userName 非空时），堵 `limit(1)` 随机取到他人/无路径行；
  2. `ilike` 传入前套用已有 `escapeLikePattern`（L164-166，需导出或抽公共 util），堵 `%`/`_` 文本匹配错行。
  3. （v2.1 吸收）L2 守卫弱网场景可传 `skipFileVerify: true`（`checkCloudAudioExists` 现成参数，L648-698）跳过阶段 3 文件验证——阶段 3 弱网时本就 fail-open，跳过行为等价且省一次 Storage 请求。

## 不做的事（范围控制，含理由）

- **不做 fail-closed**：弱网拦生成 = 用户没声音，可用性代价不接受。
- **不持久化上传/元数据重试队列**：复杂度不匹配收益（残余窗口见修复 1，系统会自愈）。
- **不动编辑句子的删缓存逻辑**（`ManagePage.tsx:323-328`）：try-catch 吞删除失败是接受的权衡，孤儿可手动清。
- **旧 key 孤儿文件（v1 等）不做自动清理**：需全桶 listAll + 表比对，风险大于收益，留作一次性手动维护（列出两引擎目录全部对象 → 与 sentences 表两列路径求差 → 分批 ≤50 逐批 remove，人工确认后执行）。

---

## 实施顺序

P0（修复 1）→ P1（修复 2、3，可并行）→ P2（修复 4、5，可并行）→（可选）v1 孤儿手动清理。

## 测试矩阵（合并前必过）

| # | 场景 | 预期 |
|---|---|---|
| 1 | 全新句子生成（无云端音频） | 生成 + 上传 + 写表成功，L1 之后拦截 |
| 2 | 上传成功后 mock update 报错 | `metadataOnly` 重试日志；恢复后成功 |
| 3 | update 匹配 0 行（行未同步） | 同样触发 `metadataOnly` 重试 |
| 4 | 字段为 'pending' 时点生成 | 新提示；清缓存后可重新生成 |
| 5 | 设备 B（清 IndexedDB、已登录）播放云端已有句 | 守卫/直链命中，无 TTS API 请求 |
| 6 | Slow 3G 播放，守卫命中但下载超时 | 仍走生成，不静音 |
| 7 | 孤儿元数据（文件已删，404） | 放行生成（自愈）+ 清陈旧元数据 |
| 8 | 弱网下 L2 阶段 3 探测失败 | 放行（fail-open 维持） |
| 9 | 文本含 `%`/`_`、同名多行 | 阶段 2 匹配到正确行 |
| 10 | 换音色/引擎/模型播放 | 维持现状：播旧录音，不触发生成（回归保护） |
| 11 | 现有测试回归 | `StudyPage.test.tsx`、`ManagePage.test.tsx`、`elevenLabsService.test.ts` 全绿（均已确认存在） |

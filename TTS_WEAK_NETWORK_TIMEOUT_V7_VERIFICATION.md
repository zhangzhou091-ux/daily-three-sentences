# 弱网超时修复方案 · 第七版核对结论

| 项 | 内容 |
|---|---|
| **核对对象** | 《弱网超时修复方案（最终版 · 第七版）》（用户提交的第七版全文，与磁盘 `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md` 逐字一致，627 行） |
| **核对方式** | 只读复核。逐行实读产品代码 + 依赖源码通读 + 时长逐段算术验算 + 用例计数逐条清点 |
| **核对结论** | **第七版的三处修正全部成立，可以作为批准实施的稿子。** 全文引用的行号、常量、时长算术、用例计数逐条核对无误。本轮只查出一处**文档自指错误**（两份文件互相指错对方的章节），已修正 |
| **代码改动** | 本轮**未改动任何产品代码**；仅修正两处文档标注 |
| **行号基准** | 2026-11-28 的代码。本文所有行号引用均已逐条实读复核 |
| **配套文件** | `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（第七版方案原文）、`TTS_WEAK_NETWORK_TIMEOUT_REVIEW.md`（完整评审文档）、`TTS_WEAK_NETWORK_TIMEOUT_V5_VERIFICATION.md`（第五版核对结论） |

---

## 一、总体判定

第七版是本轮系列的**收口版**：它只做三件事——修 2.5 的三处数字与文案，其余全部沿用第六版。

**核对结论：三处修正全部成立。** 具体是：

| # | 第七版声称的修正 | 判定 | 依据 |
|---|---|---|---|
| 1 | 2.5 管理页秒数按**互斥分支取最大**（30 / 10–12 秒，不是 36 / 16） | **成立** | `checkCloudAudioExists`（`ttsCloudCacheService.ts:875-933`）的两条失败路径确实互斥，详见第三节 |
| 2 | 「96 到 142」笔误改「96 到 136」 | **成立** | 46 + 90（EL weak 网络上限）= 136，算术已验算 |
| 3 | 数据卡住文案改 `CLOUD_AUDIO_BLOCKED_ERROR`（「当前信号差无法取回」） | **成立** | blocked 分支在 `geminiService.ts:980-982`，常量定义在 `ttsGuardMessages.ts:13`；「本次无法播放」是 `:976-977` 的另一支，用在这里确实错位 |

**除这三处外，第七版全文的其余内容也一并核过**——步骤 0 到步骤 4 的全部行号引用、超时常量、时长算术、用例计数，逐条属实（见第四至八节）。

---

## 二、第七版三处修正的逐条核实

### 2.1 修正一：管理页秒数应为「互斥分支取最大」

第七版把 2.5 管理页那一行从「36 / 16 秒」改为「30 / 10–12 秒」，理由是两条失败路径互斥、不叠加。实读 `checkCloudAudioExists`（`ttsCloudCacheService.ts:875-933`）确认：

```
:883  const lookup = await lookupCloudAudioPaths(trimmedText);
:884  if (lookup.status === 'unconfirmed') {
:885    return { exists: false, error: true };      ← 路径甲：查询失败，不探测
:886  }
:890-894  收集候选（EL 路径 + MM 路径，最多 2 个）
:896  if (candidates.length === 0) return { exists: false };   ← 路径乙：无候选
:916-924  for (const { path, engine } of candidates) {
:917    const existence = await this.verifyFileExistsDetailed(path);   ← 探测
        ...
:926  if (sawUnknown) return { exists: false, error: true };
```

配合 `cloudAudioPaths.ts` 的两段查询：

- **本地有登记** → `:75` 立即 `return { status: 'found' }`，**不查云端** → 进入 `:916` 探测循环，每个候选 6 秒（`geminiService.ts:899-901` 的预算口径），最多 2 个候选 = **12 秒**。
- **本地无登记** → 走云端查询 → 断网时 30 秒（做 2.4b 后 10 秒）超时 → `:884` 返回 `unconfirmed` → **探测根本不跑**。

所以最坏值是 `max(30, 12) = 30` 秒（做 2.4b 后 `max(10, 12) = 12` 秒），**不是 30 + 12 = 42**。第七版的判定正确。

**附带确认**：第七版说「只有探测『确认不存在』（孤儿登记）时才会往下走到 `get()` 和合成」——实读 `:931-932` 确认孤儿路径返回 `{ exists: false }`（无 `error`），L2 守卫放行，链路成立。

### 2.2 修正二：「96 到 142」是笔误

2.5 表格「做 2.4b 后」一列，学习页点发音的合计秒数。验算：

```
取回 46 秒（两次登记查询各 10 秒）
+ EL good 上限 50 秒（20 响应头 + 30 数据） = 96 秒
+ EL weak 上限 90 秒（60 响应头 + 30 数据） = 136 秒
```

**136 正确，142 是笔误。** 第七版改对了。

### 2.3 修正三：数据卡住应走 `CLOUD_AUDIO_BLOCKED_ERROR`

场景是「响应头能到、数据卡住」：守卫确认云端**存在**但**取不回**。实读 `geminiService.ts:969-983`：

```ts
:969  if (recovery.kind === 'blob') {              ← 取回成功
:970    const played = await playCachedBlob(...);
:971    if (played) return { success: true };
:975    if (isBilledTtsEngine(ttsEngine)) {
:976      console.warn(`... | ${CLOUD_AUDIO_PLAY_FAILED_ERROR}`);   ← 取回成功但播不了
:977      return { success: false, error: CLOUD_AUDIO_PLAY_FAILED_ERROR };
:978    }
:980  } else if (recovery.kind === 'blocked' && isBilledTtsEngine(ttsEngine)) {
:981    console.warn(`... | ${CLOUD_AUDIO_BLOCKED_ERROR}`);        ← 确认存在但取不回
:982    return { success: false, error: CLOUD_AUDIO_BLOCKED_ERROR };
:983  }
```

- 「确认存在但取不回」→ `recovery.kind === 'blocked'` → `:980-982` → `CLOUD_AUDIO_BLOCKED_ERROR`
- 「取回成功但播放失败」→ `:975-977` → `CLOUD_AUDIO_PLAY_FAILED_ERROR`

常量定义在 `src/services/ttsGuardMessages.ts:13`：`'云端已有语音，当前信号差无法取回，请稍后重试'`。原方案写的「云端已有语音，本次无法播放」属于 `:976-977` 那一支，**用在这里确实错位**。第七版改对了。

---

## 三、本轮查出的一处文档自指错误（已修正）

第七版与配套的评审文档**互相指错了对方的章节**：

| 位置 | 原文 | 实际 |
|---|---|---|
| 方案文件 `:5` | 「第五版原文完整保留在 `TTS_WEAK_NETWORK_TIMEOUT_REVIEW.md` 第四节，可供对照」 | REVIEW 第四节是「批准实施方案（第七版）」，**装的是第七版正文**，不是第五版原文 |
| 评审文档 `:237` | 「第五版原文完整保留在方案文件里，可供对照」 | 方案文件里只有第五版的**核对结论表**，**没有第五版原文** |

两处均已改为准确表述（指向「第五版五处补充的核对结论」一节）。这是文档表述问题，不影响方案本身的任何技术内容。

---

## 四、步骤 1：六个方法的行号与常量（全部属实）

逐条实读，第七版引用的行号全部命中：

### 1.1 ElevenLabs `speak`（`:678-914`）

| 方案引用 | 实读内容 | 判定 |
|---|---|---|
| `:686` 之后加声明 | `const ios = isIOS();` | ✅ |
| `:687` 外层 try | `try {` | ✅ |
| `:774` `adaptiveTimeout` | `const adaptiveTimeout = getAdaptiveTimeout(networkQuality);` | ✅ |
| `:776-777` 待删的 controller 与 setTimeout | `const controller = new AbortController();` / `setTimeout(() => controller.abort(), adaptiveTimeout)` | ✅ |
| `:803` 改 signal | `signal: controller.signal,` | ✅ |
| `:834` 待删的 clearTimeout | `clearTimeout(timeoutId);` | ✅ |
| `:836-848` 超时文案段 | `if (!response) { ... 请求超时（${adaptiveTimeout/1000}秒）... }` | ✅ |
| `:856-857` 错误体 | `if (!response.ok) {` / `const errorText = await response.text().catch(() => '');` | ✅ |
| `:882` 读数据 | `audioBlob = await response.blob();` | ✅ |

### 1.2 MiniMax `speak`（`:637-798`）

| 方案引用 | 实读内容 | 判定 |
|---|---|---|
| `:639` 外层 try | `try {` | ✅ |
| `:686-687` | controller 与 `setTimeout(() => controller.abort(), SPEAK_TIMEOUT)` | ✅ |
| `:716` signal | `signal: controller.signal,` | ✅ |
| `:719` clearTimeout | 在 catch 内 | ✅ |
| `:720-722` AbortError 文案 | `return { success: false, error: '请求超时，请检查网络连接后重试' };` | ✅ 方案说「不动」正确 |
| `:728-730` finally | `} finally { clearTimeout(timeoutId); }` | ✅ |
| `:735` 读错误体 | `const errorData = await response.json();` | ✅ |

### 1.3 / 1.4 两个 `fetchAudioBlob`

| 方案引用 | 实读 | 判定 |
|---|---|---|
| EL `:1150` try、`:1151-1152` controller/timeoutId、`:1166` signal、`:1169` clearTimeout、`:1177` blob、`:1195` catch | 全部命中 | ✅ |
| MM `:1033` try、`:1034-1035`、`:1062` signal、`:1065` clearTimeout、`:1072` blob、`:1103` catch | 全部命中 | ✅ |

### 1.5 ElevenLabs `fetchVoices`（`:925-961`）

| 方案引用 | 实读 | 判定 |
|---|---|---|
| `:925` try | `try {` | ✅ |
| `:926-927` 待删的 controller 与计时 | `const controller = new AbortController();` / `setTimeout(() => controller.abort(), 8000)` | ✅ **8 秒确认** |
| `:934` signal | `signal: controller.signal,` | ✅ |
| `:937` clearTimeout | `clearTimeout(timeoutId);` | ✅ |
| `:944` 读数据 | `const data = await response.json();` | ✅ |

### 1.6 MiniMax `validateApiKey`（`:831-907`）

| 方案引用 | 实读 | 判定 |
|---|---|---|
| `:831` try | `try {` | ✅ |
| `:833-834` | controller 与 `setTimeout(() => controller.abort(), VALIDATE_TIMEOUT)` | ✅ **15 秒确认** |
| `:861` signal | `signal: controller.signal,` | ✅ |
| `:864` clearTimeout | `clearTimeout(timeoutId);` | ✅ |
| `:867` 读数据（成功分支） | `const result = await response.json();` | ✅ |
| `:878` 读数据（错误分支） | `const errorData = await response.json();` | ✅ |
| `:884` catch 吞掉异常 | `} catch { // ignore }` | ✅ **方案说「被吞掉」正确** |
| `:899-900` 已有超时文案 | `if (err instanceof DOMException && err.name === 'AbortError') return { valid: false, error: '验证请求超时，请检查网络连接' };` | ✅ **方案说「不用改」正确** |

### 1.0 各方法真实上限表（全部可复算）

| 方法 | 响应头预算 | 数据预算 | 总时限 | 方案标注 | 判定 |
|---|---|---|---|---|---|
| EL `speak`（good/medium/weak） | 20 / 40 / 60 | 30 | 50 / 70 / 90 | 同 | ✅ |
| MM `speak` | 30 | 30 | 60 | 同 | ✅ `SPEAK_TIMEOUT = 30000`（`:39`） |
| EL `fetchAudioBlob` | 20 | 30 | 50 | 同 | ✅ `BASE_SPEAK_TIMEOUT = 20000`（`:65`） |
| MM `fetchAudioBlob` | 30 | 30 | 60 | 同 | ✅ |
| EL `fetchVoices` | 8 | 30 | 38 | 同 | ✅ 实读 8000ms |
| MM `validateApiKey` | 15 | 30 | 45 | 同 | ✅ `VALIDATE_TIMEOUT = 15000`（`:40`） |

---

## 五、步骤 2：云端下载（全部属实）

### 5.1 包装器（`supabaseService.ts:48-76`）

实读确认第七版的现状描述准确：

- `:63` 写死 `signal: controller.signal` —— 调用方信号被丢弃 ✅
- `:65` 的 `clearTimeout(timeoutId)` 在响应头到达后就执行 —— 读数据期本来就不在 30 秒内 ✅
- `:534` 把包装器注入整个 Supabase 客户端 —— 所以不能给它加读数据期覆盖（数据库查询也走它）✅
- `supabaseService.client` 类型是 `SupabaseClient | null`（`:113`）✅ —— 这是 2.4b 里空守卫的根因

### 5.2 `.download()` 三处口径（第七版正确）

全量搜索产品代码里直接调 `.download()` 的地方，只有 3 处：

| 行号 | 内容 | 是否传信号 |
|---|---|---|
| `ttsCloudCacheService.ts:413` | `.download(path);` | ❌ 不传（由 2.2 补） |
| `ttsCloudCacheService.ts:496` | `.download(storagePath, {}, signal ? { signal } : undefined);` | ✅ 传 |
| `ttsCloudCacheService.ts:830` | `.download(trimmedPath, {}, signal ? { signal } : undefined);` | ✅ 传（存在性探测的 403 分支） |

第七版说「只有 `:413` 这一条路上没有信号，由 2.2 补上」——**正确**。

### 5.3 第 11 个包裹点（存在性探测）—— 判定准确

第七版说 `checkCloudAudioExists` 的探测循环调 `verifyFileExistsDetailed(path)` 时**不传信号**。实读 `:917` 确认：`await this.verifyFileExistsDetailed(path);` —— 确实没有第二参数。

而 `verifyFileExistsDetailed(storagePath, signal?)`（`:815`）的签名**本身是接受 signal 的**，其内部两个原生 fetch（`:824` HEAD、`:839` Range GET）也都传了 `signal`。所以准确的说法是：**这两个 fetch 有 signal 能力，但当前调用方没传**。第七版原文写的是「探测内的两个原生 `fetch`（`:824` HEAD、`:839` Range GET）**没有任何超时**」——就「当前调用链上无超时上限」这个结论而言成立；`:824`/`:839` 一旦拿到信号，中止是能生效的（真实 HTTP 实验已验证）。

**改法正确**：`runWithTimeoutSignal(6000, s => this.verifyFileExistsDetailed(path, s)).catch(() => 'unknown' as const)` —— 超时归「无法确认」，`checkCloudAudioExists` 返回 `{ exists: false, error: true }`（`:926-928`），L2 守卫在 `ManagePage.tsx:287-290` 提示「网络不佳，无法确认云端是否已有语音，请稍后重试」并阻止生成。**判定方向不变，符合边界规则。**

### 5.4 2.4b 的三条依据（已对 postgrest-js@2.101.1 源码核实，全部成立）

| 依据 | 源码位置 | 结果 |
|---|---|---|
| `.abortSignal(signal)` 把信号放进请求参数 | `:801-804` 设 `this.signal`；`:108` 传入 fetch init | ✅ `ilike`(`:1537`)/`limit`(`:670`)/`eq`(`:1168`) 均就地改 `this` 并返回 `this`，链上任意位置设信号都生效 |
| 中止时转成 `{ error: { code: '' }, data: null }` | `:185-188`：`AbortError` → `code = ''` | ✅ 不等于 `'PGRST116'` → `cloudAudioPaths.ts:93` 原样返回 `unconfirmed` |
| `.catch` 不用改 | `cloudAudioPaths.ts:105-108` | ✅ |

### 5.5 2.5 时长表（算术逐项验算通过）

| 入口 | 方案数值 | 验算 | 判定 |
|---|---|---|---|
| 学习页（不做 2.4b） | 86 + 50/90 = 136–176 | 86+50=136，86+90=176 | ✅ |
| 学习页（做 2.4b） | 46 + 50/90 = 96–136 | 46+50=96，46+90=136 | ✅ |
| 默写（做 2.4b） | 96 / 106 | 46+50=96，46+60=106 | ✅ |
| 学习页（再做 2.4） | 36 + 50/90 = 86–126 | 36+50=86，36+90=126 | ✅ |
| 默写（再做 2.4） | 86 / 96 | 36+50=86，36+60=96 | ✅ |
| 管理页 | 30 / 10–12 | 见 2.1 | ✅ |

**86 秒构成逐段复核**（学习页点发音，响应头也收不到）：

| 段 | 秒 | 依据 |
|---|---|---|
| 登记查询（第一段取回） | 30 | `geminiService.ts:618` |
| 守卫里再查一次 | 30 | `:798` |
| 哈希路径下载 | 10 | `CLOUD_RECOVERY_BUDGET_MS = 10000`（`:719`）是**整个下载阶段的总预算**，非每候选各 10 秒 |
| 存在性探测 | 6 | `:899-901`；第一个候选 `unknown` 即 fail-open 放行，只算一个 |
| 引擎 `get()` | 10 | 步骤 2.3 新增预算 |
| **合计** | **86** | 五段顺序执行 ✅ |

---

## 六、步骤 3：管理页（全部属实）

| 方案引用 | 实读 | 判定 |
|---|---|---|
| `:273-274` 两个状态 | `useState<string \| null>(null)` × 2 | ✅ |
| `:296-309` 定时器 effect | 30 秒 `setTimeout`，含 `:298-303` 的「缓存出现即清」 | ✅ |
| `:320-325` `handleGenerateClick` | 由按钮 `onClick` 直接调用，**无 `catch`** | ✅ 方案说「要加 catch」正确 |
| `:356-374` `handleOverwriteFromCloud` | 已有 `catch` + `console.error` 写法 | ✅ 可作参照 |
| `:11` `SentenceListProps` | `onGenerateAudio?: (sentence: Sentence, engine: TTSEngine) => void;` | ✅ 需改成 `void \| Promise<void>` |
| `:41-42` `RowData` 两字段 | `generatingAudioId` / `generatingEngine` | ✅ |
| `:57` 类型 | `handleGenerateClick: (engine: TTSEngine, s: Sentence) => void;` | ✅ |
| `:65` 行组件解构 | `audioDeleteConfirmId, generatingAudioId, generatingEngine, enginePopupId,` | ✅ |
| `:380` / `:390` | `rowProps` 与依赖数组同款解构 | ✅ |
| `:1` React 导入 | `import React, { memo, useState, useEffect, useCallback, useMemo } from 'react';` | ✅ 确需加 `useRef` |
| `:415` 列表高度 | `style={{ height: 'calc(100dvh - 280px)', minHeight: '400px' }}` | ✅ |

**ManagePage 侧**：`generateSentenceAudio` 的 6 个提前 return（`:270`、`:274`、`:289`、`:294`、`:308`、`:317`）、两个引擎调用点（`:312`、`:321`）、L2 守卫调用（`:280`）全部核实存在。

**两条写法约束成立**：

- `isWeakNetwork()`（`ManagePage.tsx:21-26`）依赖 `navigator.connection`，**iOS Safari 没有这个 API** → 恒返回 `false` → `skipFileVerify` 永不触发 → 一定走探测路径。这正是第七版说「探测卡住会让按钮永久显示『生成中』」的前提，成立。
- 「连点两次须在同一 `act` 内」——第一次点击后弹窗要等状态 flush 才卸载，分两次 `fireEvent.click` 会空过，成立。

---

## 七、步骤 4 与验证标准（全部属实）

### 步骤 4

三处 `advanceTimersByTimeAsync` 实读：

| 行号 | 内容 | 判定 |
|---|---|---|
| `:422-424` | `(200)` `(400)` `(100)` | ✅ |
| `:460-462` | `(200)` `(400)` `(100)` | ✅ **这是必改的那处** |
| `:531-533` | `(200)` `(400)` `(100)` | ✅ |

第七版说「只改 `:462`，`:424` 和 `:533` 不用改」——与上一轮的逐处消融实测一致（只改 `:462` 失败数 7→5；只改另两处仍是 7）。

### 验证标准的用例计数（逐条清点，全部吻合）

| 声称 | 实点 | 判定 |
|---|---|---|
| 计时器工具 4 条 | 0.4 节表格 4 行 | ✅ |
| 合成超时 11 条 | 1.8 节表格 11 行 | ✅ |
| 包装器 4 条 | 2.6 节表格 4 行 | ✅ |
| 登记查询 2 条 | 2.6 节「`cloudAudioPaths.test.ts` 加两条」 | ✅ |
| 列表组件 5 条 | 3.4 节表格 5 行 | ✅ |
| `ttsCloudCacheService.test.ts` 2 条 | 2.6 节「加两条」 | ✅ |
| `geminiService.guard.test.ts` 3 条 | 2.6 节「加三条」 | ✅ |

新增测试文件均尚不存在（`ttsTimeout.test.ts`、`ttsSynthesisTimeout.test.ts`、`supabaseFetchWrapper.test.ts`、`cloudAudioPaths.test.ts`、`SentenceList.test.tsx`）——符合「方案未实施」的状态。

---

## 八、结论

**第七版可以批准实施。** 它的三处修正全部成立，全文行号、常量、时长算术、用例计数逐条属实。本轮只查出一处**文档自指错误**（两份文件互相指错对方的章节），已修正——不影响任何技术内容。

**边界规则全程未被触碰**：所有超时改造都只把「无法确认」从「无限等待」变成「有限等待后放行」，不改变判定方向。

- `get()` 超时 → `null` → 无法确认 → 放行
- `downloadByPathDetailed` 超时 → `{ error: true }` → 显式映射为 `null` → 放行
- 存在性探测超时 → `unknown` → 无法确认 → 放行（geminiService 路径既有 6 秒预算；管理页路径由第 11 包裹点补上）
- 登记查询超时 → `unconfirmed` → 学习页改试哈希路径；管理页提示并阻止生成

**产品代码零改动。** 实施顺序 0 → 1 → 2 → 3 → 4，每步跑对应用例后再进下一步。

---

## 附录：本轮核对涉及的文件与行号

### 产品文件

| 文件 | 行号 | 核对内容 |
|---|---|---|
| `src/services/elevenLabsService.ts` | `:65` | `BASE_SPEAK_TIMEOUT = 20000` |
| | `:67` | `VALIDATE_TIMEOUT = 15000` |
| | `:73` | `IOS_PLAYBACK_DELAY = 200` |
| | `:774` | `getAdaptiveTimeout(networkQuality)` |
| | `:776-777` | controller 与 setTimeout |
| | `:803` | `signal: controller.signal` |
| | `:834` | `clearTimeout(timeoutId)` |
| | `:836-848` | 超时文案段 |
| | `:856-857` | 错误体读取 |
| | `:882` | `response.blob()` |
| | `:925-944` | `fetchVoices`（`:927` 8000ms、`:937` clearTimeout、`:944` json） |
| | `:997` | EL `validateApiKey` 的 VALIDATE_TIMEOUT |
| | `:1150-1177` | EL `fetchAudioBlob` |
| `src/services/minimaxTtsService.ts` | `:39` | `SPEAK_TIMEOUT = 30000` |
| | `:40` | `VALIDATE_TIMEOUT = 15000` |
| | `:639` `:686-687` `:716` `:719-730` `:735` | MiniMax `speak` 各点 |
| | `:831-900` | MiniMax `validateApiKey`（`:884` catch ignore、`:899-900` 超时文案） |
| | `:1033-1072` | MM `fetchAudioBlob` |
| `src/services/ttsCloudCacheService.ts` | `:413` `:496` `:830` | 三处 `.download()` |
| | `:815-853` | `verifyFileExistsDetailed`（`:824` HEAD、`:839` Range GET、`:917` 调用点不传信号） |
| | `:875-933` | `checkCloudAudioExists`（`:883` 查询、`:884` unconfirmed、`:916-924` 探测循环、`:926-928` 归 error） |
| `src/services/cloudAudioPaths.ts` | `:23` | `escapeLikePattern` |
| | `:66-108` | `lookupCloudAudioPaths`（`:75` found、`:79` 空守卫、`:93` PGRST116、`:105-108` catch） |
| `src/services/geminiService.ts` | `:618` `:719` `:798` | 登记查询与预算常量 |
| | `:899-901` | 存在性探测 6 秒预算 |
| | `:969-983` | `:976-977` 播放失败分支、`:980-982` blocked 分支 |
| | `:1236` `:1365` | 其余登记查询调用点 |
| `src/services/supabaseService.ts` | `:48-76` | `fetchWithTimeout` |
| | `:113` | `client: SupabaseClient \| null` |
| | `:534` | 包装器注入客户端 |
| `src/services/ttsGuardMessages.ts` | `:13` | `CLOUD_AUDIO_BLOCKED_ERROR` 定义 |
| `src/components/manage/SentenceList.tsx` | `:1` `:11` `:41-42` `:57` `:65` | 需同步改的 5 处 |
| | `:273-274` `:296-309` `:320-325` `:356-374` `:380` `:390` `:415` | 状态、定时器、点击处理、参照写法、高度 |
| `src/pages/ManagePage.tsx` | `:21-26` | `isWeakNetwork` |
| | `:270` `:274` `:280` `:287-290` `:294` `:308` `:312` `:317` `:321` | 提前 return、L2 守卫、引擎调用点 |
| `src/services/elevenLabsService.test.ts` | `:422-424` `:460-462` `:531-533` | 步骤 4 的三处计时器推进 |

### 依赖库源码

| 文件 | 行号 | 内容 |
|---|---|---|
| `node_modules/@supabase/postgrest-js/dist/index.mjs` | `:108` | signal 传入 fetch init |
| | `:185-188` | `AbortError` → `code = ''` |
| | `:670` `:1168` `:1537` | `limit`/`eq`/`ilike` 就地改 `this` |
| | `:801-804` | `abortSignal()` 设 `this.signal` |

---

## 附录：本轮修正记录

| 日期 | 内容 |
|---|---|
| 2026-11-28 | **本轮**：第七版核对——三处修正全部成立，全文行号/常量/算术/用例计数逐条属实；查出一处**文档自指错误**并修正：方案文件 `:5` 与评审文档 `:237` 互相指错对方的章节（方案说「第五版原文在 REVIEW 第四节」，实际第四节装的是第七版正文；评审说「第五版原文在方案文件里」，实际方案文件只有核对结论表）。两处均改为指向「第五版五处补充的核对结论」一节。 |
| 2026-11-28 | **更早**：第五版核对——五处补充中四项成立，己项核心判断成立、实现需修两处，已并入第六版；随后又修 2.5 三处数字与文案，升第七版。详见 `TTS_WEAK_NETWORK_TIMEOUT_V5_VERIFICATION.md`。 |
| 2026-11-28 | **更早撤回**：第一版审查中「`ttsCloudCacheService.ts:527` 是注释行、方法签名在 `:528`」经实读确认**判定错误**——`:527` 就是 `downloadViaPublicUrl` 的签名行，该条已撤回。 |

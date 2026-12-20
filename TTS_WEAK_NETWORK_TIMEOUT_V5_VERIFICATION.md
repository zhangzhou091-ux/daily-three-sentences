# 弱网超时修复方案 · 第五版核对结论

| 项 | 内容 |
|---|---|
| **核对对象** | 《弱网超时修复方案（最终版 · 第五版）》（用户提交的第五版全文） |
| **核对方式** | 只读复核。逐行实读产品代码 + 对 `node_modules` 依赖源码通读 + 时长逐段验算 |
| **核对结论** | **第五版的五处补充中，四项完全成立；己项（登记查询加预算 + 重算最坏时长）核心判断成立，实现需修两处。** 全部处置已并入现行第七版方案 |
| **本轮产出** | 第六版（修己项两处实现）→ 第七版（修 2.5 三处数字与文案） |
| **代码改动** | 本轮**未改动任何产品代码**；临时探针文件已全部删除，工作区无 `__probe` / `__audit` / `__repro` 残留 |
| **行号基准** | 2026-11-28 的代码。本文所有行号引用均已逐条实读复核 |
| **配套文件** | `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md`（第七版方案原文）、`TTS_WEAK_NETWORK_TIMEOUT_REVIEW.md`（完整评审文档，含第一版起全部判定） |

---

## 一、总体判定

第五版补齐了第四版留下的五处缺口，**方向全部正确**，其中四项经实读核对可直接执行。己项是本轮唯一需要动手修正的：它的**问题识别是对的**（登记查询确实没有预算、86 秒构成确实成立），但**实现清单漏了一处、代码缺一道守卫**，照抄会编译不过。

本轮核对同时确认了三件事：

1. **第五版为 2.4b 给出的三条技术依据全部属实**——逐条对 `postgrest-js@2.101.1` 源码核实，不是推测。
2. **第五版重算的 86 秒构成逐段成立**，包括「哈希路径下载受 10 秒总预算约束、不是每候选各 10 秒」这个容易算错的点。
3. **MiniMax 的十六进制传输量说明属实**，属不影响方案的提示。

---

## 二、五处补充逐条判定

| # | 第五版的补充 | 判定 | 依据 |
|---|---|---|---|
| 戊 | `finishOnTimeout` 带 `budgetMs` 参数 | **成立** | 实读确认方案文件 `:149` 带参数、评审文档 `:312` 不带，确实不一致。不带参数时数据段卡住 30 秒后文案显示响应头预算「20 秒」，与实际等待时间不符。**已同步修正评审文档 4.3 节** |
| 己 | 登记查询加预算（2.4b）+ 重算最坏时长（2.5） | **核心判断成立，实现需修两处** | 86 秒构成经实读逐段验证成立；调用点清单漏了预取服务 `:1365`；`queryCloudAudioPaths` 少一道空 `client` 守卫。详见第三节 |
| 庚 | 3.1 补齐另外 5 处必须同步改的位置 | **成立** | `:41-42`（`RowData` 两个字段）、`:57`（类型）、`:65`（行组件解构）、`:380`/`:390`（`rowProps` 及其依赖数组）、`:1`（`useRef` 导入）——逐处实读确认，漏任何一处确实编译不过 |
| 辛 | 3.1 的 `handleGenerateClick` 加 `catch` | **成立** | `handleGenerateClick` 由按钮 `onClick` 直接调用，处理函数抛错时 rejection 无人接。`handleOverwriteFromCloud`（`:356-374`）已有同类 `catch` + `console.error` 写法，照它写一致 |
| 壬 | 3.4 补两条写法约束 | **成立** | `:415` 确为 `style={{ height: 'calc(100dvh - 280px)', minHeight: '400px' }}`，测试环境算出来 0、一行不渲染；「连点两次」分两次 `fireEvent.click` 时弹窗已卸载、用例会空过，必须在同一 `act` 内连续调两次原生 `click()` |

---

## 三、己项的两处修正（第六版已并入）

### 3.1 修正一：2.4b 的调用点清单漏了预取服务一处

第五版列的 5 个调用点是「学习页点发音 2 次（`geminiService.ts:618`、`:798`）、默写朗读 2 次（`:1236`、`:798`）、管理页 1 次（`ttsCloudCacheService.ts:883`）」——其中 `:798` 被列了两次，实际清单是：

| # | 位置 | 链路 |
|---|---|---|
| 1 | `geminiService.ts:618` | 学习页点发音的第一段取回（`tryUnifiedCacheFirst`） |
| 2 | `geminiService.ts:798` | 播放守卫 `runCloudRecoveryBeforeApi` 内的元数据确认 |
| 3 | `geminiService.ts:1236` | 默写朗读取音频（`geminiService.fetchAudioBlob`） |
| 4 | **`geminiService.ts:1365`** | **预取服务 `fetchCachedAudioOnly` 的第三阶段（第五版漏列）** |
| 5 | `ttsCloudCacheService.ts:883` | 管理页 L2 守卫 `checkCloudAudioExists` |

`:1365` 在预取链路的第三阶段：`:1363-1369` 里 `lookup = await lookupCloudAudioPaths(trimmedText)`，查询抛异常时返回 `'download-failed'`；`lookup.status === 'unconfirmed'` 时同样返回 `'download-failed'`（`:1372`）——判定方向与其他四处一致，本步只给它加上时间上限，不改变判定。

**改法不变**（只改 `lookupCloudAudioPaths` 一个函数，5 个调用点都不用动），但清单和验证标准里要把第 4 处补上。

### 3.2 修正二：`queryCloudAudioPaths` 少一道空 `client` 守卫

第五版把查询提到模块级函数 `queryCloudAudioPaths`，写成：

```ts
const queryCloudAudioPaths = async (trimmedText: string, signal: AbortSignal) => {
  const client = supabaseService.client;
  ...
  const base = client.from('sentences')...
```

但 `supabaseService.client` 的类型是 `SupabaseClient | null`，TypeScript 会在 `client.from(...)` 处报「可能为 null」——`cloudAudioPaths.ts` 现有代码之所以没有这个问题，是因为 `:79` 有一道守卫先返回：

```ts
if (!supabaseService.client) return { status: 'none' };
```

这道守卫在 `:79`、位于 `:81` 的 `try` 之前，挡住了整个查询块。第五版把 `:81-91` 换成 `queryCloudAudioPaths(...)` 后，`:79` 的守卫依然在前，**运行期逻辑没变**；但新提出来的模块级函数本身没有这道守卫，直接用它做类型检查会报错。

**改法**：`queryCloudAudioPaths` 内部自己加一道守卫，返回 `null` 表示「没有客户端，不查」：

```ts
// 放在 lookupCloudAudioPaths 之前的模块级函数
const queryCloudAudioPaths = async (trimmedText: string, signal: AbortSignal) => {
  const client = supabaseService.client;
  if (!client) return null;
  const userName = supabaseService.userName;
  const base = client
    .from('sentences')
    .select('tts_audio_path_el, tts_audio_path_mm')
    .ilike('english', escapeLikePattern(trimmedText))
    .limit(1)
    .abortSignal(signal);
  return userName ? await base.eq('username', userName).single() : await base.single();
};
```

调用处（`:89-91` 换成）：

```ts
const r = await runWithTimeoutSignal(LOOKUP_TIMEOUT_MS, signal =>
  queryCloudAudioPaths(trimmedText, signal)
);
// r 为 null 表示没有配置云端 → 按「查到没有」处理
const { data, error } = r ?? { data: null, error: null };
```

`r` 为 `null` 时 `error` 也是 `null`，`:93` 的 `if (error && error.code !== 'PGRST116')` 不成立 → 落到 `:104` 的 `return { status: 'none' }`，与改动前 `:79` 的行为一致。

> `:79` 的守卫可以保留，也可以删掉。二选一即可，保留更保险。保留时它**依然可达、是第一道闸**——`client` 为 null 时它先于查询返回，`queryCloudAudioPaths` 根本不会被调用；真正不可达的是 `queryCloudAudioPaths` 内部新加的那道守卫（纯防御）。原文「此时它已不可达，因为 `queryCloudAudioPaths` 内部也守了」因果说反，已更正（见更正记录）。

---

## 四、2.4b 三条技术依据的源码核实（全部成立）

第五版为 2.4b 列的三条依据，逐条对 `node_modules/@supabase/postgrest-js@2.101.1` 源码核实：

| 依据 | 源码位置 | 核实结果 |
|---|---|---|
| `.abortSignal(signal)` 把信号放进请求参数 | `:801-804` 设 `this.signal = signal`；`:108` 传入 fetch init 的 `signal` | ✅ **成立。** `ilike`（`:1537`）、`limit`（`:670`）、`eq`（`:1168`）都是就地改 `this` 并返回 `this`——链上任意位置设置信号都生效，第五版把 `.abortSignal(signal)` 放在 `.limit(1)` 之后是正确的 |
| 请求被中止时 PostgREST 转成 `{ error: { code: '' }, data: null }` | `:185-188`：`fetchError.name === 'AbortError'` → `code = ''` | ✅ **成立。** `error.code` 不等于 `'PGRST116'`，`cloudAudioPaths.ts:93` 的判断原样返回 `unconfirmed` |
| 外层 `catch` 不用改 | `cloudAudioPaths.ts:105-108` 仍归 `unconfirmed` | ✅ **成立** |

**链路自洽性补充核实**：`runWithTimeoutSignal`（`geminiService.ts:757-772`）超时后**不抛异常**，而是把已中止的 signal 传给 `run()`，由 fetch 抛 `AbortError` → postgrest-js 转为 `code = ''`。这条链路与第五版的判断一致。

**另一条独立核实**：`supabase-js` 的 `fetchWithAuth` 用 `init` 展开保留 `signal`，项目自定义包装器（`supabaseService.ts:48-76`）能收到调用方信号——这是 2.1 的前提，本轮一并确认。

---

## 五、86 秒构成的逐段验算（成立）

第五版重算的最坏时长经实读逐段验证，**成立**。这是本次修复针对的「响应头也收不到」情形（学习页点发音）：

| 段 | 时长 | 依据 |
|---|---|---|
| 登记查询（第一段取回） | 30 秒 | `geminiService.ts:618`；断网时等包装器的 30 秒响应头超时 |
| 守卫里再查一次 | 30 秒 | `:798` |
| 哈希路径下载 | 10 秒 | `CLOUD_RECOVERY_BUDGET_MS`（`:719`）是**整个下载阶段的总预算**，不是每个候选各 10 秒 |
| 存在性探测 | 6 秒 | `:899-901` 的 `CLOUD_EXISTENCE_PROBE_TIMEOUT_MS`；第一个候选「无法确认」即 fail-open 放行，只算一个 |
| 引擎 `get()` | 10 秒 | 步骤 2.3 新增的预算 |
| **合计** | **86 秒** | 五段在同一次调用里顺序执行 |

**最容易被算错、且第五版算对的一点**：`CLOUD_RECOVERY_BUDGET_MS = 10000` 是下载阶段的**总预算**，不是「每个候选各 10 秒」。`attemptTimeout()` 让首个请求拿满剩余预算、其后取 `min(4000, 剩余)`，轮次退避 `[500, 1500]`——所以下载阶段最坏就是 10 秒，与候选数无关。

**做 2.4b 之后**：两次登记查询各降到 10 秒 → 取回 46 秒；加上合成（响应头 20–60 秒 + 数据最多 30 秒），合计约 96 到 136 秒。

---

## 六、第七版的三处修正（第六版之外再修）

这三条是第六版落盘后、本轮继续核对时发现的，**评审文档当时也没抓到**：

| # | 问题 | 修正 |
|---|---|---|
| 1 | **2.5 管理页「36 / 16 秒」把互斥分支相加了** | 两条失败路径互斥、不叠加：本地无登记 → 查询超时归 `unconfirmed`，探测不跑（30 秒 / 2.4b 后 10 秒）；本地有登记 → 查询即时返回 `found`，探测按候选各 6 秒（最多 2 个候选 12 秒）。最坏取两条的**较大值**：**30 秒**（做 2.4b 后 **12 秒**） |
| 2 | **「96 到 142」是笔误** | 46 + EL weak 90 = **136**，不是 142 |
| 3 | **「云端已有语音，本次无法播放」文案错位** | 「确认存在但取不回」走 `CLOUD_AUDIO_BLOCKED_ERROR`（`ttsGuardMessages.ts:13`，文案「云端已有语音，当前信号差无法取回，请稍后重试」），blocked 分支 `geminiService.ts:980-982`；「本次无法播放」是**取回成功但播放失败**分支（`:976-977`）的文案，这里用不上 |

---

## 七、另有一条不影响方案的说明（已核实）

**MiniMax 确实返回十六进制文本**，线上传输量约为音频的 2 倍：

- `minimaxTtsService.ts:714` / `:859` / `:1060` 的 `output_format: 'hex'`
- `:768` / `:1082` 的 `hexToBytes` 转换

因此 1.0 里「2 MB 约 29 秒」的算法（按 70 KB/s、按原始字节算）对 MiniMax 偏乐观——单句音频几百 KB，按 hex 算也只多几秒，**30 秒的数据预算仍然够用**。这条只影响对余量的判断，不影响方案取值。

---

## 八、核对方法与证据强度

本轮核对的每一条结论都落到具体位置，可独立复核：

| 判定类型 | 证据 | 可复核性 |
|---|---|---|
| 行号引用（`:1365`、`:41-42`、`:415` 等） | 直接实读产品文件对应行 | 打开文件跳到该行即可核对 |
| 依赖库行为（`abortSignal`、错误码 `''`） | 通读 `node_modules/@supabase/postgrest-js@2.101.1` 与 `supabase-js` 的 `dist/index.mjs` | 源码行号已在文中标出 |
| 时长构成（86 秒） | 按源码常量逐段验算，每段给出常量名与行号 | 每个常量可单独核对 |
| 类型问题（`client` 可能为 null） | `supabaseService.client` 的类型声明 `SupabaseClient \| null` | 类型定义可直接查 |
| 文案分支（blocked vs play-failed） | `geminiService.ts:976-982` 两处 `return` 的实读 + `ttsGuardMessages.ts:13` 的常量定义 | 三处行号均可查 |

**本轮未做的事**：未改动任何产品代码；未运行全量测试（本轮只核对方案文本，不涉及代码变更，存量基线沿用上一轮的实跑结果：保活 6 / ElevenLabs 7 / 随机听力 4 / 学习页 1 / 本地存储加载失败）。

---

## 九、结论与后续

**第五版的五处补充可以直接采纳，其中己项需按第三节修两处。** 修正后已落为第六版；随后又发现并修掉 2.5 的三处数字与文案问题，落到**第七版（现行）**。

当前磁盘状态：

| 文件 | 内容 |
|---|---|
| `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN.md` | **第七版方案原文**（627 行） |
| `TTS_WEAK_NETWORK_TIMEOUT_REVIEW.md` | 完整评审文档（第一版起全部判定 + 第七版方案正文 + 实施指引 + 行号索引 + 更正记录） |
| `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_REVIEW.md` | 早期审查报告（判定过程留档） |
| `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_FINAL.md` | 第二版（已被取代） |

**产品代码零改动。** 实施顺序 0 → 1 → 2 → 3 → 4，每步跑对应用例后再进下一步。边界规则全程不变：确认云端有就不对计费引擎生成；确认没有就生成；无法确认就放行——本轮所有超时改造都只把「无法确认」从「无限等待」变成「有限等待后放行」，不改变判定方向。

---

## 附录：本轮核对涉及的文件与行号

### 产品文件

| 文件 | 行号 | 内容 |
|---|---|---|
| `src/services/geminiService.ts` | `:618` | 学习页第一段取回的登记查询 |
| | `:719` | `CLOUD_RECOVERY_BUDGET_MS = 10000`（下载阶段总预算） |
| | `:757-772` | `runWithTimeoutSignal` |
| | `:798` | 守卫内元数据确认的登记查询 |
| | `:899-901` | `CLOUD_EXISTENCE_PROBE_TIMEOUT_MS = 6000` |
| | `:976-977` | 取回成功但播放失败 → `CLOUD_AUDIO_PLAY_FAILED_ERROR` |
| | `:980-982` | 确认存在但取不回 → `CLOUD_AUDIO_BLOCKED_ERROR` |
| | `:1236` | 默写朗读取音频的登记查询 |
| | `:1363-1369` | 预取服务第三阶段的登记查询 |
| | `:1372` | `unconfirmed` → `'download-failed'` |
| `src/services/cloudAudioPaths.ts` | `:23` | `escapeLikePattern` |
| | `:79` | 空 `client` 守卫 `return { status: 'none' }` |
| | `:81-91` | 查询块（`:89-91` 两行 `await`） |
| | `:93` | `error.code !== 'PGRST116'` 判断 |
| | `:104` | `return { status: 'none' }` |
| | `:105-108` | 外层 `catch` 归 `unconfirmed` |
| `src/services/supabaseService.ts` | `:48-76` | `fetchWithTimeout` 包装器 |
| | `:113` | `client: SupabaseClient \| null` 的类型声明 |
| | `:534` | 包装器注入 Supabase 客户端 |
| `src/services/ttsGuardMessages.ts` | `:13` | `CLOUD_AUDIO_BLOCKED_ERROR` 定义 |
| `src/services/minimaxTtsService.ts` | `:714` `:859` `:1060` | `output_format: 'hex'` |
| | `:768` `:1082` | `hexToBytes` |
| `src/services/ttsCloudCacheService.ts` | `:413` `:496` `:830` | 三处 `.download()` 调用 |
| | `:883` | 管理页 L2 守卫的登记查询 |
| `src/components/manage/SentenceList.tsx` | `:1` | React 导入（需加 `useRef`） |
| | `:11` | `SentenceListProps.onGenerateAudio` 类型 |
| | `:41-42` `:57` | `RowData` 的字段与类型 |
| | `:65` | 行组件的解构 |
| | `:320-325` | `handleGenerateClick` |
| | `:356-374` | `handleOverwriteFromCloud`（同类 `catch` 写法参照） |
| | `:380` `:390` | `rowProps` 及其依赖数组 |
| | `:415` | 列表高度 `calc(100dvh - 280px)` |
| `src/pages/ManagePage.tsx` | `:270` `:274` `:289` `:294` `:308` `:317` | `generateSentenceAudio` 的六个提前 return |
| | `:280` | L2 守卫调用 |
| | `:312` `:321` | 两个引擎的 `fetchAudioBlob` 调用 |

### 依赖库源码

| 文件 | 行号 | 内容 |
|---|---|---|
| `node_modules/@supabase/postgrest-js/dist/index.mjs` | `:108` | signal 传入 fetch init |
| | `:185-188` | `AbortError` → `code = ''` |
| | `:670` `:1168` `:1537` | `limit` / `eq` / `ilike` 就地改 `this` 并返回 `this` |
| | `:801-804` | `abortSignal()` 设 `this.signal` |
| `node_modules/@supabase/supabase-js/dist/index.mjs` | `:107-145` | `fetchWithAuth` 保留 `init.signal` |

---

## 附录：更正与撤回记录

| 日期 | 内容 |
|---|---|
| 2026-11-28 | **本轮**：第五版五处补充逐条核对——四项成立，己项核心判断成立、实现需修两处（调用点补 `:1365`、`queryCloudAudioPaths` 加空 `client` 守卫）。已并入第六版。 |
| 2026-11-28 | **本轮追加**：第六版核对后另发现 2.5 三处问题——管理页秒数把互斥分支相加、「96 到 142」笔误、blocked 与 play-failed 文案错位。已并入第七版。 |
| 2026-11-28 | **本轮修正**：方案文件标题行漏改（正文为第七版、标题仍写第六版），已改为「第七版」；评审文档头部「须按第四节（第六版方案）实施」同步改为第七版。 |
| 2026-11-28 | **更早撤回**：第一版审查中「`ttsCloudCacheService.ts:527` 是注释行、方法签名在 `:528`」经实读确认**判定错误**——`:527` 就是 `downloadViaPublicUrl` 的签名行，方案引用正确，该条已撤回。 |
| 2026-11-28 | **复核更正**：本文 3.2 末「`:79` 的守卫……此时它已不可达」因果说反——`:79` 保留时依然可达（`client` 为 null 时先于查询返回，`queryCloudAudioPaths` 不会被调用），不可达的是其内部新加的守卫（纯防御）。方案文件 `:98` 同句一并更正；本文与方案同节正文「运行期逻辑没变」本就正确。 |

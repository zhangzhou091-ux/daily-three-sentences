# 弱网超时修复方案（最终版 · 第八版）

状态：**已实施（2026-11-28，步骤 0 到 4 全部落盘，未部署）**。行号以实施前 2026-11-28 的代码为准，实施后已偏移。实施与方案文字的出入、最终用例计数见文末「实施记录」。

本版是第八版。第七版对第五版的五处修正经逐条对码核对全部成立，本版全部采纳；本版只把 2.4b 的写法精简为一处，该写法已实际通过类型检查。第五版的核对结论见本文「第五版五处补充的核对结论」一节；历版沿革见下表。

## 第八版：对第七版的核对结论与唯一改动

| # | 第七版的修正 | 判定 | 核对依据 |
|---|---|---|---|
| 1 | 调用点清单补 `:1365` | **成立** | `geminiService.ts:1365` 确有调用，`:1372` 把 `unconfirmed` 归为 `'download-failed'`。第五版把 `:798` 列了两次、漏了预取这一处 |
| 2 | 提出的模块级函数需要空 `client` 守卫 | **成立** | `client` 的类型是 `SupabaseClient \| null`（`supabaseService.ts:87`）。第五版的写法直接用它做类型检查会报错 |
| 3 | 管理页断网时 30 秒（做 2.4b 后 10–12 秒） | **成立** | 两条失败路径互斥：本地无登记 → 云端查询超时归 `unconfirmed`，L2 直接返回 `error`，不探测；本地有登记 → 查询即时返回，才会去探测。第五版的 36 / 16 秒把两段加在了一起 |
| 4 | 「96 到 142」改为「96 到 136」 | **成立** | 46 + 50 到 90 秒。第五版的 142 是笔误 |
| 5 | 数据卡住时的文案改为 `CLOUD_AUDIO_BLOCKED_ERROR` | **成立** | 下载失败后探测为「存在」，走 `geminiService.ts:980-982`，返回「云端已有语音，当前信号差无法取回」。「本次无法播放」属于 `:976-977`（取回成功但播放失败）。第五版写错了 |

**唯一改动：2.4b 的实现写法。** 第七版把查询提到模块级函数 `queryCloudAudioPaths`，于是要多一道生产路径上走不到的守卫和一个「返回 `null`」的约定。本版不提出函数，直接在 `lookupCloudAudioPaths` 里改：`client` 判空后存成局部常量，查询写进回调。两种写法行为相同，本版少一个函数、少一个约定。详见「己项修正二」。

写这一处时发现一个必须注意的点：回调要写成 `async`，查询链的结果要 `await` 后再返回。查询链返回的是「类 Promise」对象而不是真 `Promise`，直接返回的话类型检查不过。这一点用临时文件实际跑过类型检查：直接返回报 3 个错，加 `async` / `await` 后 0 个错。

## 背景

向合成接口或云端存储要语音分两步：先收到响应头，再收到数据本身。现有超时只管第一步，响应头一到计时器就停，数据卡住时会一直等。

规则不变：确认云端有就不对计费引擎生成；确认没有就生成；无法确认就放行。

## 本版对第三版的三处修正

| # | 第三版的写法 | 本版 | 原因 |
|---|---|---|---|
| 甲 | `createPhasedTimeout` 的 `arm()` 直接 `setTimeout`，不先清旧定时器 | `arm()` 开头先 `clearTimeout(timer)`，让「重新计时」幂等 | 旧定时器句柄会被覆盖而无法再清：一旦某处漏了 `disarm()`，旧定时器仍会在到期时触发 `controller.abort()`，把请求提前打断。工具的语义应当是「重新计时」，不是「再挂一个」 |
| 乙 | 用例断言「30 秒内结束」 | 按各方法的真实上限写（50 / 60 / 38 / 45 秒不等） | 两阶段预算是「响应头预算 + 数据预算」之和，数据卡住时请求已经过了响应头阶段。EL speak 是 20+30=50 秒、MM speak 30+30=60 秒、fetchVoices 8+30=38 秒，与「30 秒内结束」矛盾 |
| 丙 | `finishOnTimeout` 定义在外层 `try` 之前，直接复用 `:838-847` 的片段 | 整个函数体包一层 `try / catch`，失败一律落到超时文案 | 它会被外层 `catch` 调用，而 `catch` 块里抛出的异常不会被同一个 `catch` 接住：内部 `getStale()` 一旦抛错，函数会以 rejected 结束，调用方拿不到 `SpeakResult` |

## 第五版五处补充的核对结论

| # | 第五版的写法 | 判定 | 依据 |
|---|---|---|---|
| 戊 | `finishOnTimeout` 带 `budgetMs` 参数 | **成立** | 实读确认方案文件 `:149` 带参数、评审文档 `:312` 不带，确实不一致。不带参数时数据段卡住 30 秒后文案显示响应头预算「20 秒」，与实际等待不符 |
| 己 | 登记查询加预算（2.4b）+ 重算最坏时长（2.5） | **核心判断成立，实现需修两处** | 见下方两处修正。86 秒构成经实读逐段验证成立；调用点清单漏了预取服务一处；`queryCloudAudioPaths` 少一道空 `client` 守卫 |
| 庚 | 3.1 补齐另外 5 处必须同步改的位置 | **成立** | `:41-42`（RowData 两字段）、`:57`（类型）、`:65`（行组件解构）、`:380`/`:390`（rowProps 及依赖数组）、`:1`（`useRef` 导入）——逐处实读确认，漏任何一处确实编译不过 |
| 辛 | 3.1 的 `handleGenerateClick` 加 `catch` | **成立** | `handleGenerateClick` 由按钮 `onClick` 直接调用，处理函数抛错时 rejection 无人接。`handleOverwriteFromCloud`（`:356-374`）已有同类 `catch` + `console.error` 写法，照它写一致 |
| 壬 | 3.4 补两条写法约束 | **成立** | `:415` 确为 `style={{ height: 'calc(100dvh - 280px)', minHeight: '400px' }}`，测试环境算出来 0，一行不渲染；「连点两次」分两次 `fireEvent.click` 时弹窗已卸载，用例会空过，必须在同一 `act` 内连续调两次原生 `click()` |

## 本版对第五版的两处修正

### 己项修正一：2.4b 的调用点清单漏了预取服务一处

第五版列的 5 个调用点是「学习页点发音 2 次（`geminiService.ts:618`、`:798`）、默写朗读 2 次（`:1236`、`:798`）、管理页 1 次（`ttsCloudCacheService.ts:883`）」——其中 `:798` 被列了两次，实际清单是：

| # | 位置 | 链路 |
|---|---|---|
| 1 | `geminiService.ts:618` | 学习页点发音的第一段取回（`tryUnifiedCacheFirst`） |
| 2 | `geminiService.ts:798` | 播放守卫 `runCloudRecoveryBeforeApi` 内的元数据确认 |
| 3 | `geminiService.ts:1236` | 默写朗读取音频（`geminiService.fetchAudioBlob`） |
| 4 | **`geminiService.ts:1365`** | **预取服务 `fetchCachedAudioOnly` 的第三阶段（第五版漏列）** |
| 5 | `ttsCloudCacheService.ts:883` | 管理页 L2 守卫 `checkCloudAudioExists` |

`:1365` 在预取链路的第三阶段：`:1363-1369` 里 `lookup = await lookupCloudAudioPaths(trimmedText)`，查询抛异常时返回 `'download-failed'`；`lookup.status === 'unconfirmed'` 时同样返回 `'download-failed'`（`:1372`）——判定方向与其他四处一致，本步只给它加上时间上限，不改变判定。

改法不变（只改 `lookupCloudAudioPaths` 一个函数，5 个调用点都不用动），但清单和验证标准里要把第 4 处补上。

### 己项修正二：`queryCloudAudioPaths` 少一道空 `client` 守卫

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

改法（第八版定稿，已实际通过类型检查）：不提出模块级函数，直接在 `lookupCloudAudioPaths` 里改。`client` 判空后存成局部常量，查询写进回调：

```ts
// lookupCloudAudioPaths 内部，:79-91 整段换成：
if (!supabaseService.client) return { status: 'none' };
const client = supabaseService.client;

try {
  const { data, error } = await runWithTimeoutSignal(LOOKUP_TIMEOUT_MS, async signal => {
    const base = client
      .from('sentences')
      .select('tts_audio_path_el, tts_audio_path_mm')
      .ilike('english', escapeLikePattern(trimmedText))
      .limit(1)
      .abortSignal(signal);
    return supabaseService.userName
      ? await base.eq('username', supabaseService.userName).single()
      : await base.single();
  });
```

两个写法要点：

1. `client` 判空后存成局部常量，回调里用到它时类型已是非空。不需要额外的守卫，也不需要「返回 `null`」的约定。`:79` 的守卫保持原位，`client` 为空时照旧返回 `{ status: 'none' }`，与改动前一致。
2. 回调必须写成 `async`，查询链的结果要 `await` 后再返回。查询链返回的是「类 Promise」对象而不是真 `Promise`，直接返回的话 `runWithTimeoutSignal` 的类型检查不过。第七版写法里的两处 `await` 起的就是这个作用，不能省。

`:92-108` 不用动：`error.code` 不等于 `PGRST116` 时返回 `unconfirmed`，查到数据返回 `found`，都没查到返回 `none`，`catch` 仍归 `unconfirmed`。

### 第五版 2.4b 依据的核实结论（已成立，保留）

第五版给 2.4b 列的三条依据，逐条对 `node_modules/@supabase/postgrest-js@2.101.1` 源码核实，全部成立：

| 依据 | 源码位置 | 核实结果 |
|---|---|---|
| `.abortSignal(signal)` 把信号放进请求参数 | `:801-804` 设 `this.signal = signal`；`:108` 传入 fetch init 的 `signal` | ✅ 成立。`ilike`（`:1537`）、`limit`（`:670`）、`eq`（`:1168`）都是就地改 `this` 并返回 `this`，链上任意位置设置信号都生效 |
| 请求被中止时 PostgREST 转成 `{ error: { code: '' }, data: null }` | `:185-188`：`fetchError.name === 'AbortError'` → `code = ''` | ✅ 成立。`error.code` 不等于 `'PGRST116'`，`:93` 的判断原样返回 `unconfirmed` |
| `.catch` 不用改 | `:105-108` 外层 `catch` 仍归 `unconfirmed` | ✅ 成立 |

另有一条不影响方案的说明：MiniMax 返回的是十六进制文本，线上传输量约为音频的 2 倍。单句音频几百 KB，30 秒仍然够用；1.0 里「2 MB 约 29 秒」的算法是按原始字节算的，对 MiniMax 偏乐观。

## 版本沿革

| 版本 | 状态 | 要点 |
|---|---|---|
| 第一版 | 已被取代 | 四处照着写会出错：`catch` 里引用 `controller`（TS2304）、`try/finally` 盖到播放、三态下载结果当真值、去重位置与用例错配 |
| 第二版 | 已被取代 | 上面四处改对；另有一份 `TTS_WEAK_NETWORK_TIMEOUT_FIX_PLAN_FINAL.md` 是同期的并行版本，已被本版取代 |
| 第三版 | 已被取代 | 引入公共分段计时器与 `headerBudgetMs`；纠正 `.download()` 是 3 处；最坏时长改约 90 秒 |
| 第四版 | 已被取代 | 修第三版三处；补齐各方法真实时限表与工具单测 |
| 第五版 | 已被取代 | 补齐第四版五处：带参 `finishOnTimeout`、登记查询预算 2.4b、最坏时长重算 2.5、3.1 补齐 5 处、3.1 加 `catch`、3.4 补两条写法约束 |
| 第六版 | 已被取代 | 保留第五版全部取舍；修 2.4b 的调用点清单（补 `:1365`）与 `queryCloudAudioPaths` 的空 client 守卫 |
| 第七版 | 已被取代 | 修 2.5 三处：管理页秒数按互斥分支取最大（30 / 10–12 秒，不是 36 / 16）、「96 到 142」笔误改「96 到 136」、数据卡住文案改 `CLOUD_AUDIO_BLOCKED_ERROR`（「当前信号差无法取回」） |
| **第八版（本文件）** | **现行** | 采纳第七版全部修正；只精简 2.4b 的写法（不提出模块级函数，已通过类型检查），并记下「回调须 `async` / `await`」这个要点 |

---

## 步骤总览

| 步骤 | 内容 | 必要性 | 涉及文件 |
|---|---|---|---|
| 0 | 新建计时器工具文件 | 必做 | 新文件 `src/services/ttsTimeout.ts` |
| 1 | 合成接口六个方法：分段计时 + 超时文案 | 必做 | `elevenLabsService.ts`、`minimaxTtsService.ts` |
| 2 | 包装器接上调用方的中止信号；10 处下载各加 10 秒预算；存在性探测 6 秒；登记查询 10 秒 | 必做 | `supabaseService.ts`、`ttsCloudCacheService.ts`、`geminiService.ts`、`cloudAudioPaths.ts`、两个引擎服务 |
| 3 | 管理页「生成中」跟随请求，按句子记录，两层去重 | 建议做 | `SentenceList.tsx`、`ManagePage.tsx` |
| 4 | 修正 1 处测试的计时器推进量 | 可选 | `elevenLabsService.test.ts` |

实施顺序：0 → 1 → 2 → 3 → 4。每步做完先跑对应用例，再进下一步。

---

## 步骤 0：新建 `src/services/ttsTimeout.ts`

纯工具文件，不引用任何其他模块，不会有循环引用。放四样东西。

### 0.1 分段计时器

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

### 0.2 常量

```ts
export const BODY_READ_TIMEOUT_MS = 30000;
```

读数据一段的预算，所有方法共用。实测嫌短改这一个常量即可。

### 0.3 搬入 `runWithTimeoutSignal`

从 `geminiService.ts:757-772` 原样搬到这个文件并导出，`geminiService.ts` 改为引用。守卫的行为不变。

### 0.4 工具的单测（新文件 `src/services/ttsTimeout.test.ts`）

| 用例 | 断言 |
|---|---|
| `arm(1000)` 后推进 1000 毫秒 | `isTimedOut()` 为真，`signal.aborted` 为真 |
| `arm(1000)` 后 `disarm()` 再推进 2000 毫秒 | `isTimedOut()` 仍为假，`signal.aborted` 仍为假 |
| 连续 `arm(1000)`、`arm(1000)`，只推进 1000 毫秒 | 只触发一次（验证 `arm` 幂等，不存在两个定时器并存） |
| `arm(1000)` 后 `disarm()`，再 `arm(5000)`，推进 1000 毫秒 | 不触发（验证旧定时器已被清掉） |

---

## 步骤 1：合成接口六个方法

### 1.0 预算口径

| 阶段 | 修复前 | 修复后 |
|---|---|---|
| 等响应头 | 按网络质量 20 / 40 / 60 秒（ElevenLabs speak）、20 秒（ElevenLabs 取音频）、30 秒（MiniMax 两个方法）、8 秒（取语音列表）、15 秒（MiniMax 校验密钥） | 不变 |
| 读数据 | 不限时 | 统一 30 秒，从响应头到达起算 |

读数据给 30 秒的原因：一句话的音频在几百 KB 到 2 MB 之间，按 70 KB/s 算 2 MB 约 29 秒。现在能成功的请求改完后不会变成超时；只有数据段卡住超过 30 秒才会被切断。

**各方法的真实上限**（用例写时限时按这张表）：

| 方法 | 响应头预算 | 数据预算 | 数据卡住时的总时限 |
|---|---|---|---|
| ElevenLabs `speak`（good / medium / weak） | 20 / 40 / 60 秒 | 30 秒 | **50 / 70 / 90 秒** |
| MiniMax `speak` | 30 秒 | 30 秒 | **60 秒** |
| ElevenLabs `fetchAudioBlob` | 20 秒 | 30 秒 | **50 秒** |
| MiniMax `fetchAudioBlob` | 30 秒 | 30 秒 | **60 秒** |
| ElevenLabs `fetchVoices` | 8 秒 | 30 秒 | **38 秒** |
| MiniMax `validateApiKey` | 15 秒 | 30 秒 | **45 秒** |

### 1.1 ElevenLabs `speak`（`elevenLabsService.ts:678-914`）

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

### 1.2 MiniMax `speak`（`minimaxTtsService.ts:637-798`）

1. 在 `:637` 之后、外层 `try`（`:639`）之前加 `const t = createPhasedTimeout();`。
2. 删除 `:686-687` 的 `controller` 和 `setTimeout`；fetch 之前 `t.arm(SPEAK_TIMEOUT)`；`:716` 改为 `signal: t.signal`。
3. 删除 `:719` 的 `clearTimeout`；`:728-730` 的 `finally` 改为 `finally { t.disarm(); }`。`:718-727` 的 `catch` 不动（其中 `:720-722` 已把 `AbortError` 归为「请求超时，请检查网络连接后重试」）。
4. `:735` 读错误体前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`；之后加一句：`t.isTimedOut()` 为真时返回「请求超时，请检查网络连接后重试」。
5. `:757` 读数据前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
6. 外层 `catch`（`:793`）开头：`t.isTimedOut()` 为真时返回同一句超时文案。
7. 给外层 `try` 加 `finally { t.disarm(); }`。
8. 缓存写入和 `:791` 的播放留在计时器之外。

### 1.3 ElevenLabs `fetchAudioBlob`（`elevenLabsService.ts:1150-1199`）

1. `options` 参数加可选项 `onTimeout?: () => void`。
2. `:1150` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:1151-1152` 两行。
3. fetch 之前 `t.arm(BASE_SPEAK_TIMEOUT)`；`:1166` 改为 `signal: t.signal`；`:1169` 改为 `t.disarm()`。
4. `:1177` 读数据前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
5. `finally { t.disarm(); }`。
6. `catch`（`:1195`）里：`t.isTimedOut()` 为真时调用 `options?.onTimeout?.()`，然后照旧返回 `null`。
7. 净化和缓存写入留在计时器之外。

### 1.4 MiniMax `fetchAudioBlob`（`minimaxTtsService.ts:1033-1107`）

与 1.3 相同：
1. `options` 加 `onTimeout`。
2. `:1033` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:1034-1035`。
3. fetch 之前 `t.arm(SPEAK_TIMEOUT)`；`:1062` 改为 `signal: t.signal`；`:1065` 改为 `t.disarm()`。
4. `:1072` 读数据前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
5. `finally`；`catch`（`:1103`）里识别超时后调用 `onTimeout`。

### 1.5 ElevenLabs `fetchVoices`（`elevenLabsService.ts:925-961`）

现状：`:927` 起 8 秒计时，`:937` 关，`:944` 才读数据。数据卡住时语音列表一直刷不出来。

1. `:925` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:926-927`。
2. fetch 之前 `t.arm(8000)`；`:934` 改为 `signal: t.signal`；`:937` 改为 `t.disarm()`。
3. `:944` 前后 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。
4. `finally { t.disarm(); }`。
5. 被中止时 `response.json()` 抛错，现有 `catch` 已经返回预设列表，不用改。

### 1.6 MiniMax `validateApiKey`（`minimaxTtsService.ts:831-907`）

现状：`:864` 关计时后，`:867`、`:878` 才读数据。现有 `:899` 的超时分支因为没人中止，走不到。

1. `:831` 的 `try {` 之前加 `const t = createPhasedTimeout();`。删除 `:833-834`。
2. fetch 之前 `t.arm(VALIDATE_TIMEOUT)`；`:861` 改为 `signal: t.signal`；`:864` 改为 `t.disarm()`。
3. `:867`、`:878` 两处读数据前后各 `t.arm(BODY_READ_TIMEOUT_MS)` / `t.disarm()`。`:878` 在内层 `try` 里，照加。
4. `:878` 读完后加 `if (t.isTimedOut()) return { valid: false, error: '验证请求超时，请检查网络连接' };`。原因：`:878` 的中止异常会被 `:884` 的 `catch { /* ignore */ }` 吞掉，不加这句用户看到的是「API 错误（状态码）」而不是「验证请求超时」——这与 1.1 第 6 步、1.2 第 4 步是同一类问题。
5. `:867` 不用加这句：它被中止会抛到 `:898`，现有 `:899-900` 已返回「验证请求超时，请检查网络连接」。
6. 外层加 `finally { t.disarm(); }`。

### 1.7 不用改的

- ElevenLabs `validateApiKey`（`:964` 起）：只看状态码，不读数据。
- ElevenLabs `:129-139` 的连通性检测：不读数据。

### 1.8 新增用例（新文件 `src/services/ttsSynthesisTimeout.test.ts`）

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

## 步骤 2：云端下载

### 2.1 包装器接上调用方的中止信号（`supabaseService.ts:48-76`）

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
3. 不给包装器自己的 30 秒加读数据期覆盖。它挂在整个 Supabase 客户端上（`:534`），数据库查询也走它；各下载点的 10 秒预算更短，会先生效。语音链路上唯一不受各点预算保护的数据库查询是登记查询，由 2.4b 单独补上；其余数据库查询（同步、登录等）不在本轮。

### 2.2 `get()` 加中止信号（`ttsCloudCacheService.ts:396-434`）

签名末尾加可选参数 `signal?: AbortSignal`；`:413` 改为 `.download(path, {}, signal ? { signal } : undefined)`，与 `:496` 的写法一致。不传时行为不变。

### 2.3 下载加预算：5 个单点 + 1 组 5 个调用点，共 10 处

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

### 2.4 可选：跳过守卫刚试过的哈希路径

查询无法确认时，守卫会试当前音色的哈希路径（最多 10 秒），放行后引擎内部的 `get()` 试的是同一条路径，又等 10 秒。

改法：`ttsCloudCacheService` 内记一张「最近失败」表（路径 → 时间），下载因超时或出错失败时写入；`get()` 开头查到同一路径 10 秒内失败过就直接返回 `null`。返回 `null` 等于「无法确认」，按规则放行。

收益：最坏时长少 10 秒。不做也不影响正确性。

### 2.4b 登记查询加预算（`cloudAudioPaths.ts:81-108`）· 必做

现状：`lookupCloudAudioPaths` 查云端 sentences 表时没有任何预算。网络断掉时每次要等包装器的 30 秒响应头超时；响应头到了、数据卡住时没有上限（包装器在响应头到达时就关计时，见 2.1）。这个查询在语音链路上共 5 个调用点：`geminiService.ts:618`（学习页点发音的第一段取回）、`:798`（播放守卫内的元数据确认）、`:1236`（默写朗读取音频）、`:1365`（**预取服务 `fetchCachedAudioOnly` 的第三阶段**）、`ttsCloudCacheService.ts:883`（管理页 L2 守卫）。

改法（只改这一个函数，5 个调用点都不用动）：

```ts
import { runWithTimeoutSignal } from './ttsTimeout';

/** 登记查询的预算，与下载同口径；超时按「无法确认」处理 */
const LOOKUP_TIMEOUT_MS = 10000;

// lookupCloudAudioPaths 内部，:79-91 整段换成：
if (!supabaseService.client) return { status: 'none' };
const client = supabaseService.client;

try {
  const { data, error } = await runWithTimeoutSignal(LOOKUP_TIMEOUT_MS, async signal => {
    const base = client
      .from('sentences')
      .select('tts_audio_path_el, tts_audio_path_mm')
      .ilike('english', escapeLikePattern(trimmedText))
      .limit(1)
      .abortSignal(signal);
    return supabaseService.userName
      ? await base.eq('username', supabaseService.userName).single()
      : await base.single();
  });
```

`:92-108` 不用动。两个写法要点（`client` 存成局部常量；回调写成 `async` 并 `await`）见前文「己项修正二」。

依据（已对 `node_modules/@supabase/postgrest-js` 2.101.1 的源码核实）：
- `.abortSignal(signal)` 把信号放进请求参数，经 2.1 的包装器转发到底层 fetch，响应头阶段和数据阶段都能被中止。
- 请求被中止时，PostgREST 把异常转成 `{ error: { code: '' }, data: null }`，`error.code` 不等于 `PGRST116`，现有判断原样返回 `unconfirmed`。后面的 `catch` 不用改。

语义说明：`unconfirmed` 是已有的状态，三处调用方早就有处理——学习页守卫改试哈希路径；管理页提示「网络不佳，无法确认云端是否已有语音」并阻止生成。本步只是把「最多 30 秒或无限等」变成「最多 10 秒」，判定方向不变。

不做 2.4b 的后果：正确性不受影响，但网络断掉时学习页点发音要 86 秒后才进合成（见 2.5），而不是第四版说的 40 秒。

### 2.5 最坏时长（网络断掉、响应头也收不到时）

| 入口 | 修复前 | 步骤 0–3 后（不做 2.4b） | 做 2.4b 后 | 再做 2.4 后 |
|---|---|---|---|---|
| 学习页点发音（`geminiService.speak`） | 一直等 | 取回约 **86 秒**；之后进合成再等「响应头 20 到 60 秒 + 数据最多 30 秒」，合计约 **136 到 176 秒** | 取回约 **46 秒**，合计约 **96 到 136 秒**（46 + 50/90，EL good/weak） | 取回约 36 秒，合计约 86 到 126 秒 |
| 默写朗读的取音频（`geminiService.fetchAudioBlob`，外层有 15 秒竞速） | 界面 15 秒放弃，后台链路一直挂着 | 界面不变；后台取回约 86 秒 + 合成「响应头 20（EL）/ 30（MM）+ 数据 30」秒，约 **136（EL）/ 146（MM）秒**内结束 | 约 **96 / 106 秒** | 约 86 / 96 秒 |
| 管理页点生成（`ManagePage.tsx:280` 的 L2 守卫） | 登记查询与探测都可一直等 | 约 **30 秒**后提示「网络不佳，无法确认云端是否已有语音」并结束，**不进合成**（本地有登记时 6–12 秒，见说明） | 约 **10–12 秒** | 不变 |

说明：
- 86 秒的构成：登记查询 30 秒（`geminiService.ts:618`）→ 守卫里再查一次 30 秒（`:798`）→ 哈希路径下载 10 秒 → 存在性探测 6 秒（`:899-901`；第一个候选「无法确认」即放行，所以只算一个）→ 引擎 `get()` 10 秒。五段在同一次调用里顺序执行。做 2.4b 后两次查询各降到 10 秒，合计 46 秒。
- 管理页那一行：登记查询查到登记才会去探测；探测结果是「无法确认」，L2 返回 `error`，管理页提示后直接返回。只有探测「确认不存在」（孤儿登记）时才会往下走到 `get()` 和合成，网络断掉时不会出现这种结果。两条失败路径**互斥、不叠加**：本地无登记 → 云端查询 30 秒（2.4b 后 10 秒）超时归 `unconfirmed`，探测不跑；本地有登记 → 查询即时返回 `found`，探测按候选各 6 秒（最多 2 个候选 12 秒）归 unknown。最坏取两条的较大值：**30 秒**（做 2.4b 后 **12 秒**）。
- 以上是「响应头也收不到」的情形。另一种情形「响应头能到、数据卡住」（本次修复针对的情形）下登记查询正常返回：学习页下载两个登记路径各 10 秒、守卫再试 10 秒后，探测的 HEAD 能拿到响应头，确认为「存在」，约 30 秒返回「云端已有语音，当前信号差无法取回」（`CLOUD_AUDIO_BLOCKED_ERROR`，blocked 分支 `geminiService.ts:980-982`——确认存在但取不回正是这一支；「本次无法播放」是取回成功但播放失败分支（`:976-977`）的文案，这里用不上），同样不进合成。合成接口自身的上限见 1.0 的表。
- 网络质量检测（`measureNetworkQuality`）的耗时未计入。
- 默写朗读的外层竞速（`useDictationReading.ts:199-209`）只是不等结果，不会中止后台链路。

### 2.6 新增用例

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

## 步骤 3：管理页

### 3.1 列表组件：按句子记录 + 同步去重（`SentenceList.tsx`）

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
7. 随状态改名必须同步改的 5 处（漏任何一处都编译不过）：
   - `:1` 的导入加上 `useRef`。
   - `RowData` 的 `:41-42` 两个字段合并为 `generating: Map<string, TTSEngine>`。
   - `RowData` 的 `:57` 改为 `handleGenerateClick: (engine: TTSEngine, s: Sentence) => void | Promise<void>;`。
   - 行组件的解构（`:65`）：`generatingAudioId, generatingEngine` 换成 `generating`。
   - `rowProps`（`:380`）及其依赖数组（`:390`）：同样换成 `generating`。

同步去重用 `ref` 而不用状态的原因：状态更新是异步的，同一瞬间连点两次，第二次读到的还是旧值。

### 3.2 管理页：第二层去重（`ManagePage.tsx:263-338`）

1. 加 `useRef(new Set<string>())`，记录正在生成的句子 id。
2. `generateSentenceAudio` 开头：id 已在集合里就直接返回；否则加入。
3. `finally` 里删除。**整个函数体**要包进 `try / finally`——现有代码有多个提前 `return`（`:270`、`:274`、`:289`、`:294`、`:308`、`:317`），必须全部纳入，否则集合项永远删不掉、该句再也不能生成。
4. `onGenerateAudio` 总是返回 Promise（现在已经是 `async`），供 3.1 等待。

### 3.3 超时提示

调用两个引擎的 `fetchAudioBlob`（`:312`、`:321`）时传入 `onTimeout`，回调里记一个标记；`blob` 为空且标记为真时提示「网络慢，生成超时，请稍后重试」，否则保持原文案「语音生成失败，请检查 API Key 和网络连接」。

### 3.4 新增用例（新文件 `src/components/manage/SentenceList.test.tsx`）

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

## 步骤 4（可选）：修正测试的计时器推进量

只改一处：`elevenLabsService.test.ts:462` 的 `advanceTimersByTimeAsync(100)` 改为 `(600)`。

原因：这条用例三次重试全部失败，重试间隔是 200、400、600 毫秒递增，测试只推进到 700 毫秒，第三次没被触发。

`:424` 和 `:533` 两处不用改：那两条用例第三次尝试就成功，200 + 400 已经够。逐处单独验证的结果：只改 `:462` 失败数从 7 降到 5；只改另外任一处仍是 7。

影响：ElevenLabs 存量失败从 7 条降到 5 条。剩下 5 条是缺「数据为空换读法」的实现，要单独判断。

---

## 不在本轮

- 5 条缺「数据为空换读法」的用例：补实现还是删用例，单独决定。
- `supabase/functions/minimax-tts/index.ts`：前端没有调用，是否还部署着本地看不出。
- 存在性探测的判定边界（无法确认即放行/阻止）：已定边界，维持。但注意「探测有超时」只对 geminiService 路径成立（`:899-901` 的 6 秒预算）；管理页路径原本没有，已由 2.3 末尾的第 11 个包裹点补上。
- 语音链路以外的数据库查询（同步、登录等）读数据仍无上限：包装器挂在整个 Supabase 客户端上，本轮只给语音链路上的登记查询加了预算（2.4b）。
- 上传（`ttsCloudCacheService.put` 的上传队列）读响应数据无上限：后台任务，不影响用户等待，本轮不动。

## 验证标准

- 步骤 0 到 3 的新增用例全部通过：计时器工具 4 条、合成超时 11 条、包装器 4 条、登记查询 2 条、列表组件 5 条；外加 `ttsCloudCacheService.test.ts` 2 条、`geminiService.guard.test.ts` 3 条。
- 现有用例计数不变：守卫 38、云缓存 31（加新用例前）、播放失败 5、占位符存储 5、占位符合并 6、管理页 1。
- 类型检查仍只有两类已知错误（`useRandomListening.test.ts` 缺导出、`elevenLabsService.test.ts` 访问私有成员）。
- 存量失败不变：保活 6 条、ElevenLabs 7 条、随机听力 4 条、学习页 1 条、本地存储测试加载失败。做了步骤 4 则 ElevenLabs 变为 5 条。
- 实施期间临时文件用完即删，工作区不留 `__audit`、`__repro`、`__probe` 前缀的文件。

## 实施记录（2026-11-28）

步骤 0 到 4 全部实施。与方案文字的出入只有一处，另有几条用例比方案多写。

**一处出入：2.3「五个单点」的写法。** 方案写的是让四个登记路径调用点改调 `downloadByPathDetailed` 并在调用点显式映射。实际实施为：给 `downloadByPath` 加可选参数 `signal?: AbortSignal`，调用点写成

```ts
const cloudBlob = await runWithTimeoutSignal(CLOUD_DOWNLOAD_TIMEOUT_MS, signal =>
  ttsCloudCacheService.downloadByPath(path, signal)
);
```

原因：守卫用例靠方法名区分「守卫耐心下载」（`downloadByPath`）和「快速取回」，改调 Detailed 后 14 条守卫用例失败。效果与方案相同：三态结果到 `Blob | null` 的映射仍在 `downloadByPath` 内部完成，失败结果不会被当成音频。

**核实到的两个事实（方案里的假设成立）。** 用真实 Supabase 客户端跑过：storage-js 的 `.download()` 被中止时直接以 AbortError 拒绝；postgrest 的 `.single()` 只设置请求头、不改写错误码，中止后 `error.code` 是空串而不是 PGRST116，不会被误判为「没有数据」。

**用例计数（比方案的验证标准多 15 条）。**

| 文件 | 方案 | 实际 | 说明 |
|---|---|---|---|
| `ttsTimeout.test.ts` | 4 | 8 | 多写 `runWithTimeoutSignal` 4 条 |
| `ttsSynthesisTimeout.test.ts` | 11 | 11 | |
| `supabaseFetchWrapper.test.ts` | 4 | 6 | 多写真实 Supabase 客户端 2 条 |
| `cloudAudioPaths.test.ts` | 2 | 4 | 多写「查询成功」对照和「响应头不到」各 1 条 |
| `ttsCloudCacheService.test.ts` | 31 + 2 | 35 | 新增 4 条 |
| `geminiService.guard.test.ts` | 38 + 3 | 41 | |
| `SentenceList.test.tsx` | 5 | 5 | |

全量：232 条，216 通过，16 失败。16 条失败全部是改动前就有的存量：保活 6、ElevenLabs 5、随机听力 4、学习页 1，本地存储套件加载失败。类型检查仍只有两类已知错误。

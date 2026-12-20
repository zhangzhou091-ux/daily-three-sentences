# ElevenLabs v4 引擎选项 · 方案文件

| 项 | 内容 |
|---|---|
| 文档版本 | **v2.2**（2026-11-28） |
| 状态 | **已实施并通过验证** |
| 需求原文 | 「增加一个 `eleven_v4` 选项，不要删除之前的，给出方案。没有明确指令禁止修改」 |
| 核心约束 | **只增不删**——保留 `elevenlabs`（v3）与 `eleven_multilingual_v2` 两个既有选项及其全部行为，新增 `eleven_v4` 作为第三个选项 |
| 事实依据 | ElevenLabs 官方文档（models overview / Text to Speech 能力页 / Text to Dialogue 能力页 / 两个端点的 API 参考 / changelog 2026-09-28 与 2026-11-23 / API 定价页），核对日期 2026-11-28 |
| 关联文档 | `ELEVEN_V4_OPTION_PLAN.md`（第一版方案稿，已被本文取代，保留作过程留档） |

> v2.2 相对 v2.1 的变化：**更正 10.2 节的一处事实错误**——v2.1 称「清除云端语音不会自动清掉本地 IndexedDB 里的 v3 条目」，实际 `sentenceAudioService.deleteSentenceAudio` 的第一步即调用 `elevenLabsCacheService.deleteByText`，按 `textPreview` 删除该文本的全部本地缓存条目（不含 modelId 判断），本地 v3 条目会与云端文件一并清除。详见 10.2 节的 v2.2 更正段。
>
> v2.1 相对 v2.0 的变化：把第 2.2 节的端点判定从「二手结论」升级为**一手原文引用**（changelog 2026-11-23 原文、Text to Speech 能力页收录情况、两个端点 API 参考的 `model_id` 判定口径），并记录一项已评估并否决的替代设计（v4 走 text-to-dialogue 端点分流）；新增 8.5 节（仍需人工执行的账号核验与真机播放验证）、10.1 节（守卫语义 S1/S2 的显式裁决与取舍表）、10.2 节（存量句子升级 v4 的完整操作链与孤儿残留核实）。
>
> v2.0 相对 v1.1 的变化：把 v1.1 第 9 节的实施记录展开为独立的第 8～13 节，补充总体设计说明、实施中修复的两个真实问题、证伪验证过程、账号侧核验步骤与回滚方案，使本文成为**一份可独立交付的完整方案文件**。
>
> 与第一版方案稿的关系：第一版的全部有效内容已被本文吸收——其中第 7 节「D（管理页）」项是唯一的独占贡献（已并入本文第 5.5 与 9.2 节），第 8 节关于「v3 尾部毛刺在 v4 上可能减轻」的观察已并入本文第 7 节。第一版第 5 节的密钥校验决策与第 6 节的额度影响描述**已被证伪**，不要照此实施（详见第一版顶部警示段）。至此第一版不再有任何本文未覆盖的有效内容。
>
> 与「v4 走 text-to-dialogue 端点」方案的关系：另一份并行会话产出的方案主张 v4 必须走 `POST /v1/text-to-dialogue`，并把守卫语义列为 S1/S2 待裁决。经一手查证（见 2.2 节），**该端点主张不成立**，其 S1 选择与本文已实施行为一致、其「清缓存→生成」升级路径表述比本文 v2.0 更具体——两者均已并入本文（10.1、10.2 节）。故本文是三份方案中唯一的事实正确且已落地的版本。

---

## 1. 背景与目标

本项目的 TTS（语音合成）引擎下拉中，ElevenLabs 目前只有两个选项：`elevenlabs`（对应 `eleven_v3`）与 `eleven_multilingual_v2`。ElevenLabs 官方已于 2026-09-28 发布旗舰模型 `eleven_v4`，官方明确建议切换。

本次目标：在引擎下拉中新增 `eleven_v4` 选项，让用户可自行选择使用最新旗舰模型，同时**不改动**既有两个选项的模型映射、缓存数据与账号行为。

**本次不做的事**：不迁移、不下线、不替换任何既有模型；不引入 Flash 系列（`eleven_flash_v2_5`）；不做数据库或云端音频的数据迁移。

---

## 2. 官方事实基线

### 2.1 模型对照

| 项 | `eleven_v4`（新增） | `eleven_v3`（现默认） | `eleven_multilingual_v2`（现选项） |
|---|---|---|---|
| 模型 ID | `eleven_v4` | `eleven_v3` | `eleven_multilingual_v2` |
| 状态 | 当前旗舰，官方建议切换 | **仍受支持，无移除日期** | 仍受支持 |
| 语言 | 90+ | 70+ | 29 |
| 单请求字符上限 | 100,000（2026-11-23 由 10,000 上调） | 5,000 | 10,000 |
| 单价 | $0.08 / 1K 字符 | $0.08 / 1K 字符 | $0.08 / 1K 字符 |
| voice_settings | 仅 stability + similarity | stability / similarity / style / speed | 同 v3 |
| SSML | 不支持 | 支持 | 支持 |
| audio tags | 支持 | 支持 | 不支持 |
| 端点 | `POST /v1/text-to-speech/{voice_id}` | 同 | 同 |

### 2.2 端点与请求体兼容性判定

**结论：`eleven_v4` 可直接用现有端点与现有请求体，本次改动不涉及任何接口协议变更。**

#### 一手依据（2026-11-28 逐条查证原文）

1. **changelog 2026-11-23 原文**：
   > "**Text to Speech** requests to Eleven v4 (`eleven_v4`) and Eleven v4 Turbo (`eleven_v4_turbo`) accept up to 100,000 characters, up from 10,000, so about 100 minutes of audio can come from one request. **The limit applies to every Text to Speech endpoint that accepts these models.**"

   —— 原文写的是「**Text to Speech** requests to Eleven v4」，且该限制「适用于**每一个**接受这些模型的 Text to Speech 端点」。

2. **Text to Speech 能力页**：Eleven v4 被收录在该页「Voice quality」清单的**第一位**，标注 90+ 语言、100,000 字符上限、支持自然多说话人对话。

3. **两个端点的 API 参考页，`model_id` 的判定口径完全一致**——都不是枚举限制，而是同一句自由文本约束：
   > "Identifier of the model that will be used, you can query them using GET /v1/models. **The model needs to have support for text to speech, you can check this using the `can_do_text_to_speech` property.**"

   - Text to Speech（`POST /v1/text-to-speech/{voice_id}`）：`model_id` 默认 `eleven_multilingual_v2`
   - Text to Dialogue（`POST /v1/text-to-dialogue`）：`model_id` 默认 `eleven_v3`

   即**端点不按模型分流，模型按 `can_do_text_to_speech` 能力标记准入**，两个端点对同一模型适用同一条规则。

#### 消歧：为什么「v4 available via the Text to Dialogue API」不等于「v4 只能走对话端点」

models overview 页在 v4 条目下写了「Eleven v4 is available via the Text to Dialogue API」，在 v3 条目下则额外补了一句「Eleven v3 **can also be used with the Text to Speech API**」。**v4 条目下没有这句补充，容易被读成排他端点。**但这句话缺失只是文档措辞不严谨，不能推出能力排他：

- changelog 原文直接写「Text to Speech requests to `eleven_v4` ... accept up to 100,000 characters」，且是「every Text to Speech endpoint」；
- Text to Speech 能力页把 v4 列为 TTS 模型并给出 100,000 字符上限——而 Text to Dialogue 端点的单次上限是 **2,000 字符**（TTD API 参考原文："keep the total character count across all `inputs[].text` values at or below 2,000 characters per request"）。100,000 这个上限只可能属于 TTS 端点；
- 第三方实测（voicesmiths.com）用标准端点 `POST /v1/text-to-speech/?output_format=mp3_44100_128` 配 `"model_id": "eleven_v4"` 成功生成，含音频标签。

**因此：v4 在两个端点都可用，本项目继续用 `POST /v1/text-to-speech/{voice_id}`，不为 v4 引入第二套请求体与端点分支。**

> **已评估并否决的替代方案**：「v4 走 `POST /v1/text-to-dialogue`」的端点分流设计。否决理由：① 上述一手依据表明标准端点本就支持 v4，分流属无收益的复杂度；② 分流需要第二套请求体（`inputs: [{text, voice_id}]` + `output_format` 走 query + `settings` 取代 `voice_settings`），要改两处 fetch 构造；③ 引入 2,000 字符/请求的新约束（v4 的 100,000 上限用不上）；④ 将来官方对齐两端点行为时反而成为分叉点。

由此推出三条兼容性事实：

| 事实 | 依据 | 对本项目的影响 |
|---|---|---|
| 本项目请求体不含 `voice_settings`（只有 `text` / `model_id` / `output_format`） | `src/services/elevenLabsService.ts` 请求体构造 | v4 收窄参数集**不产生任何请求结构影响** |
| 本项目语速是客户端行为（`audio.playbackRate`） | 播放器层 | v4 无 `speed` 滑块**不影响语速功能** |
| 句子级长度远低于任何上限 | 本项目按句合成 | 字符上限差异**无实际影响** |

### 2.3 弃用与遗留清单（本次不涉及，仅作背景）

| 模型 | 处置 | 时间 |
|---|---|---|
| `eleven_turbo_v2` / `eleven_turbo_v2_5` | 已被 Flash 系列取代 | 已生效 |
| `scribe_v1` | 已被 `scribe_v2` 取代 | 已生效 |
| `music_v1` | 将移除 | 2027-01-31 |
| `eleven_text_to_sound_v2` | 将移除 | 2027-03-01 |
| `eleven_v3` | **仍受支持，无移除日期** | — |

`eleven_v3` 未进入弃用清单，是本方案定性为「增选项」而非「迁移」的直接依据。

---

## 3. 决策清单

| # | 决策 | 理由 |
|---|---|---|
| D1 | 新增 `TTSEngine` 成员 `'eleven_v4'`，沿用 `eleven_multilingual_v2` 的既有模式（模型作为引擎选项呈现） | 与现有代码结构一致；无需新增设置字段、无需数据迁移 |
| D2 | `elevenlabs` 继续映射 `eleven_v3`，**不改** | 用户明确要求不删除旧的；且保持既有用户已缓存的 v3 音频继续命中 |
| D3 | 云端存储引擎仍为 `'elevenlabs'`，靠 `modelId` 区分模型 | `generateCloudCacheKey` 在 `engine==='elevenlabs'` 时把 `modelId` 拼进哈希，v3 / v4 缓存天然隔离，无需改路径算法 |
| D4 | `validateApiKey` 增加 `modelId` 参数并按所选引擎的模型校验 | 否则「用 v4 合成、却用 v3 校验」会让 v4 的账号权限问题被 v3 的成功结果掩盖 |
| D5 | 切换引擎时把密钥徽标重置为「未验证」 | 避免上一模型的 ✓ 徽标对新模型造成错误的安全感 |
| D6 | 不新增 `apply_text_normalization` 字段 | v4 默认 `auto`，与既有 v3 引擎的文本标准化语义一致；保持请求体形状不变 = 最小风险。注：`eleven_flash_v2_5` 默认关闭标准化，故本次**不引入** Flash 模型 |
| D7 | `isElevenLabsEngine()` 收敛「是否 EL 系引擎」判断 | 三个引擎后，8 处 `a === 'x' \|\| a === 'y'` 链式判断易漏改且难读；集中到一处，由编译器兜底 |
| D8 | 新增引擎选项一律走既有守卫链路（`isBilledTtsEngine` / 云端恢复守卫） | 计费引擎判定必须包含 v4，否则会绕过「云端已有就不再生成」的边界规则 |

---

## 4. 总体设计

### 4.1 三个「引擎」概念必须分清

项目里存在两个同名不同层的概念，外加一个用户可见层，混用会导致错误改动：

| 层 | 位置 | 取值 | 作用 |
|---|---|---|---|
| 用户可见引擎层 | `src/types/index.ts` 的 `TTSEngine` | `elevenlabs` / `eleven_multilingual_v2` / `eleven_v4` / `minimax` / `edgeTts` / `webSpeech` | 设置页下拉的选项 |
| 存储通道层 | `src/services/ttsCloudCacheService.ts` 的 `TTSEngineType` | 仅 `'elevenlabs'` / `'minimax'` | 云端音频的**存储前缀**，与模型变体无关 |
| 模型层 | `src/services/elevenLabsService.ts` 的 `modelId` | `eleven_v3` / `eleven_multilingual_v2` / `eleven_v4` | 实际发往 ElevenLabs 的 `model_id` |

本次新增的是**用户可见引擎层**的一个成员；存储通道层不动，模型层新增一个取值。

### 4.2 引擎 → 模型映射（唯一真源）

新增一张查表 + 一个取表函数，把原先散落在 8 处的判断收敛为单一数据源：

```ts
const ENGINE_MODEL_MAP: Record<string, string | undefined> = {
  eleven_multilingual_v2: ELEVEN_MULTILINGUAL_V2_MODEL,
  eleven_v4: ELEVEN_V4_MODEL,
};

/** 根据设置中的 TTS 引擎返回 ElevenLabs model_id */
export const getModelIdForEngine = (engine: string): string => ENGINE_MODEL_MAP[engine] ?? DEFAULT_MODEL;
```

**回退策略说明**：`ENGINE_MODEL_MAP` 中不登记 `elevenlabs`，因此它落到 `?? DEFAULT_MODEL`（即 `eleven_v3`）——这正是「既有的 `elevenlabs` → `eleven_v3` 行为不变」的实现方式。同理，任何未知取值（含旧存档里的脏值、其它引擎）也回退 v3，**绝不静默切到新模型**：换模型等于换缓存文件，必须由用户显式选择。

配套两个 helper：

```ts
/** 是否为 ElevenLabs 系引擎（v3 / multilingual_v2 / v4 共用密钥、音色列表与云端缓存前缀） */
export const isElevenLabsEngine = (engine: string): boolean =>
  engine === 'elevenlabs' || engine === 'eleven_multilingual_v2' || engine === 'eleven_v4';

/** ElevenLabs 系引擎的显示名 */
export const getElevenLabsEngineLabel = (engine: string): string => { /* v4 → 'ElevenLabs v4' */ };
```

### 4.3 缓存隔离机制（零改动）

缓存键的生成逻辑本身已经支持按模型隔离：

```
generateHashAudioPath(trimmedText, elVoice, 'elevenlabs', getModelIdForEngine(ttsEngine))
                                     └──────────┬──────────┘  └──────────┬──────────┘
                                          存储前缀不变              modelId 进哈希
```

因此 v3 / v4 / multilingual_v2 三者的缓存键两两不同、存储文件路径不同，`cloudAudioPaths.ts` 与 `ttsCloudCacheService.ts` **一行未改**。已用单测锁定该性质（见 8.4）。

### 4.4 密钥校验模型感知化

原 `validateApiKey` 固定用 `DEFAULT_MODEL`（`eleven_v3`）发起校验请求，会让 v4 的账号权限问题被 v3 的成功结果掩盖。本次改为按实际模型校验，且**请求体 `model_id`、校验缓存键、日志三处统一使用同一个传入值**（漏改任何一处都会复现原问题）：

```ts
async validateApiKey(apiKey: string, modelId: string = DEFAULT_MODEL): Promise<{ valid: boolean; error?: string }>
```

---

## 5. 改动清单

### 5.1 类型与模型映射

| 文件 | 位置 | 改动 |
|---|---|---|
| `src/types/index.ts` | 54 | `TTSEngine` 联合类型增加 `'eleven_v4'` |
| `src/services/elevenLabsService.ts` | 61 | 新增 `export const ELEVEN_V4_MODEL = 'eleven_v4'` |
| `src/services/elevenLabsService.ts` | 68-74 | `getModelIdForEngine` 改为查表实现，未知取值回退 `eleven_v3` |
| `src/services/elevenLabsService.ts` | 76-78 | 新增 `export const isElevenLabsEngine(engine: string): boolean` |
| `src/services/elevenLabsService.ts` | 80-85 | 新增 `export const getElevenLabsEngineLabel(engine: string): string` |
| `src/services/elevenLabsService.ts` | 998 / 1011 / 1014 / 1048 | `validateApiKey(apiKey, modelId = DEFAULT_MODEL)`：请求体 `model_id`、校验缓存键、日志统一用传入模型 |

### 5.2 `src/services/geminiService.ts`（合成与取流主链）

| 行 | 现状 | 改后 |
|---|---|---|
| 11 | `import { elevenLabsService, getModelIdForEngine }` | 增加 `isElevenLabsEngine`、`getElevenLabsEngineLabel` |
| 753-754 | `isBilledTtsEngine` 显式枚举 EL 两个引擎 | `isElevenLabsEngine(engine) \|\| engine === 'minimax'` |
| 1034 | speak 分派显式枚举 | `isElevenLabsEngine(ttsEngine)` |
| 1127 | 引擎信息显式枚举 | `isElevenLabsEngine(ttsEngine)` |
| 1133 / 1136 | 引擎显示名三元表达式 | `getElevenLabsEngineLabel(ttsEngine)` |
| 1276 | fetchBlob 分派显式枚举 | `isElevenLabsEngine(ttsEngine)` |

### 5.3 `src/components/DiagnosticsPanel.tsx`（诊断面板）

| 行 | 改动 |
|---|---|
| 4 | 引入 `isElevenLabsEngine`、`getModelIdForEngine` |
| 117 | `engineNames` 记录增加 `eleven_v4: 'ElevenLabs v4'`（`Record<TTSEngine, string>` 会在漏加时编译报错，是编译器兜底点） |
| 120 | 改用 `isElevenLabsEngine(engine)` |
| 148 | 改用 `isElevenLabsEngine(engine)` |
| 151 | `validateApiKey` 传入该引擎对应的 `model_id` |

### 5.4 `src/pages/SettingsPage.tsx`（设置页）

| 行 | 改动 |
|---|---|
| 7 / 13 | 引入 `getModelIdForEngine`、`isElevenLabsEngine`、`TTSEngine` 类型 |
| 523 | 下拉 `onChange` 改为具名处理函数：更新引擎 + 重置密钥徽标 |
| 536 | 新增 `<option value="eleven_v4">ElevenLabs v4 (最新旗舰模型，90+ 语言)</option>` |
| 527 / 543 / 807 | EL 配置面板与云端缓存面板的可见性改用 `isElevenLabsEngine` |
| 583 | 「验证」按钮按当前引擎的模型校验 |

### 5.5 `src/pages/ManagePage.tsx`（管理页生成语音）

```ts
// 模型必须跟随设置里选的 EL 引擎（v3 / multilingual_v2 / v4），否则选了 v4 也仍用 v3 合成。
// 设置为非 EL 引擎时 getModelIdForEngine 回退 eleven_v3，与改动前行为一致。
const modelId = getModelIdForEngine(settings.ttsEngine || 'elevenlabs');
blob = await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId, modelId, { checkCloudFirst: true, onTimeout });
```

改动前该调用第 4 个参数 `modelId` 传的是 `undefined`，详见第 9.2 节。

---

## 6. 明确不改的地方及理由

| 位置 | 不改的理由 |
|---|---|
| `src/services/ttsCloudCacheService.ts:12` 的 `TTSEngineType = 'elevenlabs' \| 'minimax'` | 这是**云端存储**的引擎，不是 TTS 引擎。EL 系三个模型共用 `'elevenlabs'` 存储前缀，靠 `modelId` 分文件（决策 D3） |
| `src/services/cloudAudioPaths.ts` | 缓存键与路径算法已支持按 `modelId` 隔离，无需改动（决策 D3） |
| `src/components/manage/SentenceList.tsx:6` 局部 `TTSEngine` | 管理页只区分「ElevenLabs 云端」与「MiniMax 云端」两条生成通道，与模型变体无关 |
| `src/services/elevenLabsService.ts` 的 `speak` / `fetchAudioBlob` / `fetchVoices` | 端点、请求体、预算、缓存键策略全部与模型无关，`modelId` 已是参数 |
| 既有 `elevenlabs` → `eleven_v3` 映射 | 用户要求不删除旧选项（决策 D2） |
| `elevenLabsService.guard.test.ts` 等既有测试的断言 | 断言的是既有行为，本次不得改变 |

---

## 7. 风险与边界

| 风险 | 说明 | 处置 |
|---|---|---|
| v4 跨语言不再携带原口音 | 官方明确的行为变更，且当前强制、暂无开关 | 对英语学习场景是**改善**（英语音色生成英语时口音保留；跨语言时更自然）。已在设置项文案标注「90+ 语言」 |
| 账号未必有 v4 权限 | 权限随订阅档位而定 | 密钥校验按所选模型发起（D4）；合成失败时沿用既有错误提示，不自动回退 |
| Voice Design 音色在 v4 下表现可能变差 | 官方原文提示 | 属音色侧选择，不影响模型切换本身；用户可继续选 v3 音色 |
| v3 偶发的尾部毛刺在 v4 上可能减轻 | 项目对 EL 音频有专门的尾部净化链路（`elevenLabsService.ts:295-299` 记录其处理「eleven_v3 偶发坏生成导致的尾部毛刺/失真」与 MP3 尾部 click） | 尾部净化与模型无关、切换后照常生效；v4 的坏生成率未知，仅作听感观察，不构成选型依据 |
| 切换模型产生独立缓存 | v3 与 v4 音频分文件存储，旧 v3 音频成为孤儿文件 | 不冲突、不报错；项目已有孤儿元数据清理机制可处理 |
| `eleven_v3` 未弃用 | 官方无移除日期 | 无紧急性；本方案为可选增强，不强制迁移 |

---

## 8. 验收标准与实测结果

### 8.1 验收标准

| # | 标准 | 结论 |
|---|---|---|
| 1 | `npx tsc --noEmit` —— 新增代码零类型错误，错误总数不超过基线（13 项存量） | ✅ 通过（实测 13） |
| 2 | `npx vitest run` —— 失败数不超过基线，无新增失败 | ✅ 通过（实测 17 项失败产物，与基线同分布） |
| 3 | 设置页下拉出现三个 EL 相关选项，前两者行为与改动前完全一致 | ✅ 通过（`SettingsPage.tsx:536`） |
| 4 | 选中 `eleven_v4` 时走 EL 分支、请求体 `model_id` 为 `eleven_v4`、本地与云端缓存键包含 `eleven_v4` | ✅ 通过（`elevenLabsModelMap.test.ts` 端到端断言） |
| 5 | 切换引擎后密钥徽标回到「未验证」，点击「验证」时按新引擎的模型发起校验 | ✅ 通过（`SettingsPage.tsx:523 / 583`） |
| 6 | 真机播放确认：v4 生成的音频在 iPhone 上可正常播放 | ⬜ 待人工执行（见 8.5） |

### 8.2 实测数据

| 项 | 改动前基线 | 改动后 | 判定 |
|---|---|---|---|
| `tsc --noEmit` 错误数 | 13（1×TS2305 + 12×TS2341，全为存量） | **13**（同两类，同数量） | 通过：新增代码零类型错误 |
| 用例总数 | 232 | **251**（+19 新增单测） | 通过 |
| 失败项数 | 17（全为存量） | **17**（全为存量，同分布） | 通过：零新增失败 |

关于「17 项失败」的精确构成（vitest 汇总行与逐文件统计的口径差异）：

- vitest 汇总行：`Tests 16 failed | 235 passed (251)`；
- 另有 **1 个文件级收集错误**——`src/services/storage/localStorageService.test.ts` 在套件加载阶段即失败，**不计入 Tests 计数**；
- 两者合计 **17 项失败产物**，与改动前基线一致。

存量错误的类别（全部与本次改动无关）：

| 类别 | 数量 | 位置 | 成因 |
|---|---|---|---|
| TS2305 | 1 | `src/pages/StudyPage/hooks/useRandomListening.test.ts` | 测试引用 `__randomListeningTestUtils`，但源文件未导出该对象 |
| TS2341 | 12 | `src/services/elevenLabsService.test.ts` | 访问 `MockAudio` 的私有属性 `_src` |

### 8.3 失败分布对照

| 文件 | 改动前 | 改动后 |
|---|---|---|
| `src/services/elevenLabsService.test.ts` | 36 用例 / 5 失败 | 36 用例 / **5 失败**（同上） |
| `src/services/audioKeepAlive.test.ts` | 39 用例 / 6 失败 | 39 用例 / **6 失败**（同上） |
| `src/pages/StudyPage/hooks/useRandomListening.test.ts` | 4 失败 | **4 失败**（同上） |
| `src/pages/StudyPage.test.tsx` | 1 失败 | **1 失败**（同上） |
| `src/services/storage/localStorageService.test.ts` | 文件级失败 | **文件级失败**（同上） |
| `src/services/geminiService.guard.test.ts` | 41 用例全绿 | **41 用例全绿** |

> **并行跑偶发整文件缺席（非本次引入）**：`elevenLabsService.test.ts`（36 例）或 `geminiService.guard.test.ts`（41 例）会整块不执行，用例数 248→212 或 248→207。根因是 vitest 自身写 `%TEMP%\<随机>\web\<hash>` 报 `EPERM` 致 worker 池中止，属**改动前即存在的 Windows 环境问题**；两个文件单独跑均 100% 稳定（分别 5 失败 / 41 全绿）。附带观察：**同时跑 `tsc --noEmit` 会明显提高缺席概率**，串行执行（`--no-file-parallelism`）可稳定得到 251 / 17。

### 8.4 新增测试清单（19 条，全绿）

| 文件 | 条数 | 覆盖内容 |
|---|---|---|
| `src/services/elevenLabsModelMap.test.ts`（新建） | 16 | **映射表**：`elevenlabs`→`eleven_v3`、`eleven_multilingual_v2`→`eleven_multilingual_v2`、`eleven_v4`→`eleven_v4`；`minimax` / `edgeTts` / `webSpeech` / 空串 / `eleven_v5` 一律回退 `eleven_v3`。**EL 判定**：三个 EL 引擎为 true，其余为 false。**显示名**：三者可区分，未知值回退。**缓存隔离**：v3 / v4 / multilingual_v2 的缓存键两两不同、存储路径不同且落在 `elevenlabs/v2/`、同模型键可复现。**请求体端到端**：mock 全局 `fetch` 调 `fetchAudioBlob`，断言请求体 `model_id` 依次为 `eleven_v4` / `eleven_v3`（不传模型时）/ `eleven_multilingual_v2`，`output_format` 恒为 `mp3_44100_128` |
| `src/pages/ManagePage.test.tsx`（重写，新增 3 条；文件共 4 条，含 1 条原有重复守卫用例） | 3 | 管理页生成语音时按设置里的 EL 引擎推导模型：选 v4 → 第 4 参数为 `eleven_v4`；选 `elevenlabs` → `eleven_v3`（既有行为不变）；选 `eleven_multilingual_v2` → `eleven_multilingual_v2` |

### 8.5 仍需人工执行的验证（代码侧已全部就绪）

| 项 | 操作 | 判定标准 |
|---|---|---|
| 账号权限 | 按第 11 节发两条请求（`GET /v1/models` + 单发一次合成） | `eleven_v4` 存在且 `can_do_text_to_speech` 为 `true`；合成返回 HTTP 200 |
| 真机播放 | iPhone 上选 v4，对一句新句子生成语音并朗读 | 音频正常出声（v4 与 v3 同为 MP3，格式无差异，风险极低） |
| 听感对比 | 同一句分别在 v3 与 v4 下生成，对比 | v4 表现力更强；跨语言时不再携带原口音（官方行为变更，属预期） |

---

## 9. 实施记录

### 9.1 实施中发现并修复的问题一：枚举式 `vi.mock` 导致的整片崩溃

**现象**：首次全量跑出现 **40 失败（基线 17，新增 23 条）**。

**根因**：不是业务逻辑错误，而是测试替身（mock）未同步。`src/services/geminiService.guard.test.ts:42` 用枚举式 `vi.mock('./elevenLabsService', () => ({...}))` 声明了该模块的全部导出。本次给 `geminiService` 新增了两个具名导入（`isElevenLabsEngine` / `getElevenLabsEngineLabel`），mock 未提供 → 模块内调用 `isElevenLabsEngine(...)` 抛 `TypeError` → 守卫链路的 23 条用例全部崩溃。

**修复**：mock 补齐两个导出，语义与真实实现保持一致；`getModelIdForEngine: () => 'eleven_multilingual_v2'` **保持不变**——该文件按 `eleven_multilingual_v2` 计算哈希路径期望值，改动它会让既有用例的路径断言失效。

**由此暴露的既有隐患（本次未扩大范围，建议后续单独立项）**：该仓库的测试普遍用「枚举式 `vi.mock`」隔离服务模块，凡是后续给被 mock 的模块新增具名导出、并被被测文件导入，都会引发同类整片崩溃，且报错信息（`is not a function`）与真实原因（mock 缺导出）相距甚远。可选处置：

1. 把纯函数（如本次的模型映射）拆到无副作用的独立模块，被 mock 的服务文件不再承载纯逻辑；
2. mock 工厂改为基于 `importOriginal` 的部分覆盖（`vi.importActual`），只替换需要替换的方法；
3. 保持现状，但新增导出时同步检查所有 `vi.mock` 该模块的测试。

### 9.2 实施中发现并修复的问题二：管理页漏传模型

第一次通读调用链时只核对了 `geminiService` 的两处 EL 调用，**漏掉了 `src/pages/ManagePage.tsx:320`**：

```ts
// 改前：第 4 个参数 modelId 传 undefined
blob = await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId, undefined, { checkCloudFirst: true, onTimeout });
```

`fetchAudioBlob` 内部 `const model = modelId || DEFAULT_MODEL` → **回退 `eleven_v3`**。后果：用户在设置里选「ElevenLabs v4」，到管理页手动生成语音时，实际仍用 v3 合成，v4 选项在这条链路上形同虚设。

改后见第 5.5 节。`getModelIdForEngine` 对非 EL 设置（用户仍点 EL 按钮）回退 `eleven_v3`，与改动前行为完全一致。

> 该漏项由第一版方案稿 `ELEVEN_V4_OPTION_PLAN.md` 第 7 节的「D（管理页）」项指出后核对发现。两份方案在管理页这一项上结论一致，现以本文为准。

### 9.3 证伪验证

管理页新增的 3 条用例**做过证伪验证**，以确认它们真能守住这个漏项、不是恒真断言：

1. 临时把 `ManagePage.tsx` 的修复回退成 `undefined`；
2. 3 条用例**立即精确失败**（`expected undefined to be 'eleven_v4'` 等）；
3. 还原修复 → 3 条全绿。

### 9.4 实施过程中的其他工程约束（记录备查）

| 约束 | 说明 |
|---|---|
| mock 工厂会被提升 | `vi.mock` 工厂在模块顶部求值，不能引用 `describe` 作用域里的常量；需用 `vi.hoisted()` 提前声明 |
| mock 必须带 rest 参数 | `vi.fn(async () => ...)` 无 rest 参数时，`mock.calls[0][3]` 与展开调用会报 TS2493 / TS2556；正确写法 `vi.fn(async (..._args: unknown[]) => ...)` |
| jsdom 下不用真 `Response` | jsdom 的 `Response.blob()` 报 `object.stream is not a function`；改用普通对象 mock 响应（`{ok, status, headers, blob: () => Promise.resolve(...)}`） |

---

## 10. 切到 v4 后的行为边界（设计如此，非缺陷）

云端存在性探测 `ttsCloudCacheService.checkCloudAudioExists` **在 EL 通道内不区分模型**——其代码注释明确写着「只要有录音（不论 v1/v2 新旧版本、不论引擎），一律视为已存在，禁止再次生成」。这与项目核心边界规则一致（确认云端有就不对计费引擎生成，防止重复扣费）。

因此切到 v4 后的实际表现：

| 场景 | 行为 |
|---|---|
| 云端**没有**该句音频 | 用 v4 合成、登记、缓存 —— 新句子完全走 v4 |
| 云端**已有** v3 录音 | 管理页点生成会被守卫拦下（提示「云端已有 ElevenLabs 语音，禁止重新生成」）；学习页朗读则直接播放既有的 v3 音频，**不会**重新扣额度 |
| 想把已有句子换成 v4 | 需先走既有的「清理陈旧元数据 / 孤儿清理」路径把该句的 EL 登记清掉，再生成 |

这是**有意为之**的边界，不是 v4 选项的缺陷；若改成「按模型分别判定存在」，会让同一句在 EL 通道内被反复合成、重复扣费，与项目既定边界规则冲突。故本次不改，只在此处写明。

### 10.1 守卫语义的显式裁决（S1 / S2）

守卫是否应当感知 `modelId`，是一个需要明确取舍的设计决策。两种方案的对比与裁决：

| | **S1：守卫不感知模型（已实施，采纳）** | S2：守卫比对「当前引擎+模型的期望路径」 |
|---|---|---|
| 语义 | 云端已有**任何** EL 录音即视为已存在，禁止重新生成 | 登记路径 ≠ 当前模型期望路径即视为未生成，可重新生成 |
| 切到 v4 后存量句子 | 播既有 v3 音频；管理页生成被拦 | 直接按 v4 重新生成 |
| 守卫改动量 | **零**（三层守卫刚完成弱网超时修复，不动） | 需改刚修完的三层守卫 |
| 来回切引擎 | 绝不触发重生成，零额度误耗 | 反复触发重生成，**反复扣额度** |
| 文件残留 | 无孤儿 | v4 覆盖登记后，原 v3 文件变成「无登记孤儿」永久残留在 Storage |
| 与项目边界规则 | 一致（确认云端有就不对计费引擎生成） | 冲突（同一句在 EL 通道内被反复合成、重复扣费） |

**裁决：采纳 S1。** 理由：守卫是计费闸门，语义应当保守——「不确定是否存在」时宁可少生成也不能重复扣费；且守卫零改动意味着刚完成的弱网超时修复不受任何牵连。

### 10.2 存量句子升级到 v4 的完整路径（已核实，无孤儿残留）

S1 语义下，存量句子换模型走手动路径，操作链如下：

1. 管理页对该句执行「清除语音缓存」→ `sentenceAudioService.deleteSentenceAudio(sentence)`（`src/services/sentenceAudioService.ts:17`）一次调用完成三处清理：
   - `elevenLabsCacheService.deleteByText(sentence.english)`（`:28`）—— **按 textPreview 匹配，删除该句在本地 IndexedDB 里的全部模型条目**（v3 / v4 / multilingual_v2 一并清掉），不按 modelId 分删；
   - `minimaxTtsService.deleteCacheByText(sentence.english)`（`:34`）；
   - `ttsCloudCacheService.deleteBySentence(sentence)`（`:40`）→ 读取句子的 `ttsAudioPathEl` 登记路径 → `deleteByPath(path)` **按登记路径删除云端文件**，随后清空登记；
2. 回到管理页点「生成语音」→ 此时云端已无该句 EL 登记，本地缓存也已清空，守卫放行 → 用当前引擎（v4）合成 → v4 音频入库并登记。

因为第 1 步的云端侧是**按登记路径删文件**而不是「按目录扫删」，旧的 v3 文件会被一并删除，**不会留下无登记孤儿**。用户也可以保留 v3 音频、只对部分句子升级。

> **v2.2 更正（此前 v2.1 表述有误）**：v2.1 在此处写「清除云端语音**不会**自动清掉本地 IndexedDB 里的 v3 条目」，这是错的。实际 `deleteSentenceAudio` 的第一步就调了 `deleteByText`，它按 `textPreview` 过滤并删除该文本的**全部**本地缓存记录（`elevenLabsCacheService.ts:411-435`，过滤条件只有 `r.textPreview === textPreview`，不含 modelId 判断），因此本地 v3 条目会与云端文件一起被清掉。本地条目是缓存不是登记，删掉不影响守卫判定；此处更正后，升级路径的残留判断更保守——不存在本地残留。

### 10.3 本地缓存的「洗键」行为（非缺陷，但需知晓）

本地缓存按 `modelId` 分键（`generateCacheKey`：`text|voiceId|modelId`，`elevenLabsCacheService.ts:67-68`）。云端取回旧 v3 音频后，`syncToLocalCache`（`geminiService.ts:544-562`）会把它写进**当前引擎对应的键**下——选 v4 时即写进 `eleven_v4` 的键。

后果与判定：

| 观察 | 说明 | 判定 |
|---|---|---|
| 此后本地**精确命中**直接播旧 v3 音频 | 精确命中的键含 modelId，但该键下存的就是刚洗进去的旧音频 | 符合「有语音播旧的」约定，非缺陷 |
| 旧 v3 音频在 v4 键下，与真正的 v4 音频同键 | 两者不可区分 | 与「有语音就不再生成」的项目边界规则一致，有意为之 |
| 重新生成会覆盖该键 | `elevenLabsCacheService.put` 按 `text+voiceId+modelId` 写入同名记录 | 升级路径闭环，无残留 |
| 「清除语音缓存」会清掉该键 | `deleteByText` 按文本删除全部模型条目（见 10.2 节） | 升级路径闭环，无残留 |

一句话：这个「洗键」使本地缓存不再严格反映「该键对应哪个模型生成的音频」，但它与守卫的模型无关语义同向（只要有录音就不重新生成），因此不构成额度浪费或听感错误。

---

## 11. 账号侧核验步骤

本次改动只改 `model_id` 字符串，端点与请求体形状均未变。但**模型是否可用取决于账号的订阅档位与模型权限**，这部分无法由代码保证，需在账号侧核验（本次未代跑，需要用户自己的 API key）。

### 11.1 查模型权限

```bash
curl -s https://api.elevenlabs.io/v1/models \
  -H "xi-api-key: $ELEVEN_API_KEY" \
  -H "accept: application/json"
```

在返回的 `models` 数组中查找 `model_id` 为 `eleven_v4` 的条目，确认存在，且其 `capabilities.can_do_text_to_speech` 为 `true`。

### 11.2 单发一次合成验证

```bash
curl -s -o v4-probe.mp3 -w "HTTP %{http_code}\n" \
  https://api.elevenlabs.io/v1/text-to-speech/TX3LPaxmHKxFdv7VOQHJ \
  -H "xi-api-key: $ELEVEN_API_KEY" \
  -H "content-type: application/json" \
  -d '{"text":"The quick brown fox jumps over the lazy dog.","model_id":"eleven_v4","output_format":"mp3_44100_128"}'
```

- 音色 ID `TX3LPaxmHKxFdv7VOQHJ` 是项目默认推荐音色（`src/services/elevenLabsVoices.ts:19`，`RECOMMENDED_VOICE_IDS[0]`）。
- `output_format` 与项目默认值 `mp3_44100_128`（`src/services/elevenLabsService.ts:86`）保持一致。
- 返回 `HTTP 200` 且 `v4-probe.mp3` 可正常播放，即表示账号可用 v4。

### 11.3 应用内核验

在设置页选「ElevenLabs v4」→ 点「验证」按钮（会按 `eleven_v4` 发起校验，命中 401/403 即账号无该模型权限），随后在管理页对一句新句子生成语音，确认请求实际使用 v4。

---

## 12. 回滚方案

本次改动全部为**增量**（新增联合成员 + 新增常量 + 新增分支），回滚有两种粒度：

| 粒度 | 操作 | 影响 |
|---|---|---|
| 快速下线（推荐） | 仅从设置页下拉移除 `<option value="eleven_v4">` | 功能即刻下线，类型与其它代码不变，无残留行为 |
| 彻底移除 | 移除 `TTSEngine` 的 `'eleven_v4'`，其余改动成为不可达代码 | 不影响既有行为 |

两种回滚方式都**不需要回滚数据库或云端音频**：v4 缓存与 v3 缓存路径天然隔离，已生成的 v4 音频成为孤儿文件，由既有清理机制处理即可。

---

## 13. 未纳入本次范围的事项

| 事项 | 状态 | 说明 |
|---|---|---|
| 账号侧 v4 权限实际验证 | 待执行 | 见第 11 节（需要用户自己的 API key） |
| Flash 系列（`eleven_flash_v2_5`） | 未引入 | 其文本标准化默认关闭，与既有语义不一致，需单独评估 |
| `eleven_v4` 的音频标签（audio tags）能力 | 未启用 | 官方新能力，本次不在需求范围内 |
| 既有 5 条 `arrayBuffer` 存量失败、iOS 兜底缺口 | 未处理 | 与本方案无关，按此前评审结论单独立项 |
| 枚举式 `vi.mock` 的仓库级整改 | 未处理 | 见 9.1，建议单独立项 |
| `CLOUD_EXISTENCE_PROBE_TIMEOUT_MS` 重复定义 | 未处理 | 与本方案无关，属此前评审记录的存量项 |

---

## 14. 附录：用户可见变化

1. **设置 → 语音引擎** 下拉新增一项：`ElevenLabs v4 (最新旗舰模型，90+ 语言)`。
2. 切换到 v4 后，密钥旁的徽标会重置为「未验证」（避免沿用 v3 的验证结果），点「验证」即按 v4 发起。
3. 切换引擎后，新生成的句子使用对应模型；已有录音不自动重生成（详见第 10 节）。
4. `elevenlabs` 与 `ElevenLabs Multilingual V2` 两个选项的界面、行为、缓存与计费表现与改动前完全一致。

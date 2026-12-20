# ElevenLabs eleven_v4 选项 · 实施方案（第一版，2026-11-28）

> **本文已被 `TTS_ELEVEN_V4_OPTION_PLAN.md` 取代。** 本文是「只出方案、不改代码」的第一版稿；方案随后已获授权并**完成实施**，权威文档为 `TTS_ELEVEN_V4_OPTION_PLAN.md`（含完整改动清单、实施记录与验证结果）。
>
> 本文唯一被后续验证采纳、且在实现中确实成立的一条是第 7 节「D（管理页）」项 —— `ManagePage.tsx` 的 `fetchAudioBlob` 未传 `modelId`、会静默回退 `eleven_v3`，该漏项已按 `TTS_ELEVEN_V4_OPTION_PLAN.md` 第 9.2 节补修。其余内容以权威文档为准。
>
> ⚠️ **本文第 5 节有一条决策已被推翻，不要照此实施**：「`validateApiKey` 仍用 v3 探测密钥有效性（密钥校验与模型无关）」是错的 —— v4 的账号权限独立于 v3，用 v3 探测成功不能证明 v4 可用，会把权限问题推迟到合成时才暴露。实际实现已改为模型感知校验（`validateApiKey(apiKey, modelId = DEFAULT_MODEL)`，见权威文档决策 D4 与第 4.4 节）。本文第 6 节关于「切 v4 后每句首次会重新合成、消耗额度」的描述同样不成立 —— 云端存在性判定在 EL 通道内不区分模型，已有 v3 录音的句子会被守卫拦下、不重新扣费，详见权威文档第 10 节。

> 本轮只出方案，不改任何产品代码。改动清单中的行号以当前代码为准，实施时以语义锚点（函数名/判断条件）复核。

## 1. 目标与约束

- 在设置的「TTS 引擎」中**新增** `eleven_v4`（Eleven v4，官方 2026-09-28 发布的旗舰模型）选项。
- **不删除、不改动**现有五个选项（elevenlabs / eleven_multilingual_v2 / minimax / edgeTts / webSpeech）的文案、顺序与行为；默认引擎保持 `elevenlabs`（eleven_v3）不变。
- 新选项全链路可用：合成（speak/fetchAudioBlob）、管理页生成、云端登记、诊断面板显示。

## 2. 现状梳理（改动依据）

项目存在**两层引擎命名空间**，本次只动设置层：

| 层 | 定义 | 取值 | 本次是否改动 |
|---|---|---|---|
| 设置层 `TTSEngine` | `types/index.ts:54` | `'elevenlabs' \| 'eleven_multilingual_v2' \| 'minimax' \| 'edgeTts' \| 'webSpeech'` | **加 `'eleven_v4'`** |
| 存储层 `TTSEngineType` | `ttsCloudCacheService.ts:12` | `'elevenlabs' \| 'minimax'` | 不改（v4 归属 elevenlabs 存储家族） |

modelId（模型 ID）流向：所有 ElevenLabs 调用统一经 `getModelIdForEngine(engine)`（`elevenLabsService.ts:62-64`，8 处调用）把设置层引擎映射为 model_id：

- `'eleven_multilingual_v2'` → `'eleven_multilingual_v2'`
- 其余 → `DEFAULT_MODEL = 'eleven_v3'`（`:58`）

缓存隔离已天然具备：本地/云端缓存键含 modelId（`ttsCloudCacheService.ts:171/412/608`、`cloudAudioPaths.ts:41`），云端路径哈希含 modelId（`geminiService.ts:699`）。**v4 与 v3 的音频不会互相串**。

## 3. 设计决策（每条一句理由）

1. **设置层新增联合值 `'eleven_v4'`**（而非加独立"模型"下拉）：与既有 `'eleven_multilingual_v2'` 同构（选项值 = model_id），一行映射即可全链路生效。
2. **modelId 映射收敛在 `getModelIdForEngine` 单点**：8 处调用全部走它，只改一处映射函数，其余自动生效。
3. **存储层 `TTSEngineType` 不动**：v4 音频写入同一 `tts_audio_path_el` 列，靠缓存键/路径哈希中的 modelId 与 v3 隔离，不动表结构、不迁移数据。
4. **默认引擎不变**：只加选项，老用户设置无感知。
5. **管理页生成补传 modelId（见 D 项）**：否则 v4 在管理页无效（现状传 `undefined` → 恒用 v3），此改动同时修正 v2 引擎在管理页被静默降为 v3 的既有不一致。

## 4. 改动清单

### A. `src/types/index.ts:54` — 联合类型加值
```ts
export type TTSEngine = 'elevenlabs' | 'eleven_v4' | 'eleven_multilingual_v2' | 'minimax' | 'edgeTts' | 'webSpeech';
```

### B. `src/services/elevenLabsService.ts:58-64` — 常量 + 映射函数
```ts
const DEFAULT_MODEL = 'eleven_v3';
export const ELEVEN_V4_MODEL = 'eleven_v4';                 // 新增
export const ELEVEN_MULTILINGUAL_V2_MODEL = 'eleven_multilingual_v2';

/** 根据设置中的 TTS 引擎返回 ElevenLabs model_id：v4/v2 引擎用对应模型，其余用默认模型 */
export const getModelIdForEngine = (engine: string): string => {
  if (engine === 'eleven_v4') return ELEVEN_V4_MODEL;        // 新增分支
  return engine === 'eleven_multilingual_v2' ? ELEVEN_MULTILINGUAL_V2_MODEL : DEFAULT_MODEL;
};
```

### C. `src/services/geminiService.ts` — 4 处成员判断 + 2 处显示名

成员判断（均加 `|| x === 'eleven_v4'`）：
- `:754` `isBilledTtsEngine`（计费引擎重复生成拦截——v4 计费，**必须**纳入）
- `:1034` speak 路由分支（`tryElevenLabs`）
- `:1127` `getCurrentEngineInfo` 分支
- `:1276` fetchBlob 路由分支

显示名（`:1133`/`:1136` 现为二值三元，改为小映射表，避免第三分支再嵌套）：
```ts
const EL_ENGINE_LABELS: Record<string, string> = {
  elevenlabs: 'ElevenLabs',
  eleven_v4: 'ElevenLabs v4',
  eleven_multilingual_v2: 'ElevenLabs Multilingual V2',
};
// 用法：(EL_ENGINE_LABELS[ttsEngine] || 'ElevenLabs') + （未配置时后缀 ' (未配置)'）
```

说明：modelId 传递全部经 `getModelIdForEngine`（`:553/:575/:699/:976/:1194/:1282/:1329`），本文件无需新增传参。

### D. `src/pages/ManagePage.tsx:320` — 生成时传入真实 modelId（必改）
```ts
// 现状（modelId 恒为 undefined → fetchAudioBlob 内部回落 DEFAULT_MODEL = eleven_v3）：
blob = await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId, undefined, { checkCloudFirst: true, onTimeout });
// 改为：
blob = await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId,
  getModelIdForEngine(settings.ttsEngine || 'elevenlabs'),
  { checkCloudFirst: true, onTimeout });
```
顶部 import 由 `elevenLabsService` 增加 `getModelIdForEngine`。
**副作用（有意为之）**：v2 引擎选中时管理页生成从「实际 v3」纠正为「v2」，与设置一致；v2/v3 缓存键不同，不会覆盖对方音频。MiniMax 分支（`:329`）不动。

### E. `src/pages/SettingsPage.tsx` — 下拉 + 两处面板条件
- `:523` `as` 断言联合类型加 `'eleven_v4'`（建议直接改用 `TTSEngine` 类型导入，消除手写联合不同步）。
- `:527` 之后**新增一行 option**（现有五行不删、相对顺序不变）：
```tsx
<option value="eleven_v4">ElevenLabs v4 (最新旗舰，表现力最强)</option>
```
  位置拍板：插在 `elevenlabs` 与 `eleven_multilingual_v2` 之间（同属旗舰线，从上到下先见新旗舰）。
- `:535` ElevenLabs 配置面板条件加 `settings.ttsEngine === 'eleven_v4' ||`（否则选 v4 看不到 API Key/音色配置）。
- `:799` 云端缓存面板条件加同上（v4 音频同样上传 Supabase）。

### F. `src/components/DiagnosticsPanel.tsx` — 引擎名映射 + 判断
- `:116-117` `Record<TTSEngine, string>` **必须**补 `eleven_v4: 'ElevenLabs v4'`，否则 TS2741 编译直接报错（这是一处会现形的遗漏点）。
- `:120`、`:148` 成员判断加 `|| engine === 'eleven_v4'`。

### G. 测试（只增不删）
- 新增 `src/services/elevenLabsModelMapping.test.ts`（纯函数单测，不引 Audio mock）：
  - `getModelIdForEngine('eleven_v4') === 'eleven_v4'`
  - `getModelIdForEngine('elevenlabs') === 'eleven_v3'`（回归）
  - `getModelIdForEngine('eleven_multilingual_v2') === 'eleven_multilingual_v2'`（回归）
  - 未知值回落 `'eleven_v3'`（回归）
- 存量测试不动：`geminiService.guard.test.ts:43` 已 mock `getModelIdForEngine`，不受影响；`ttsCloudCacheService.test.ts` 用显式 modelId 参数，与引擎映射无关。

## 5. 明确不改的部分

- `DEFAULT_MODEL = 'eleven_v3'` 与默认引擎 `'elevenlabs'`（`constants/index.ts:144`）。
- `validateApiKey` 仍用 v3 探测密钥有效性（密钥校验与模型无关，`:1042`）。
- 存储层 `TTSEngineType`、SentenceList/ManagePage 的本地 `'elevenlabs' | 'minimax'` 类型（都是存储家族维度）。
- 现有五个选项的文案、相对顺序、行为。
- 弱网超时体系（`createPhasedTimeout` 等）与模型无关，v4 自动继承，零改动。

## 6. 缓存与额度影响

- 切换到 v4 后缓存键含 `eleven_v4`：v3 旧缓存不命中，每句首次会**重新合成一次**（消耗一次额度）；之后 v4 结果自缓存。
- 云端以含 modelId 的新路径登记，**不覆盖** v3 录音；同一句可并存 v3/v4 两份音频。
- v4 与 v3 同价档（约 $0.085/千字符），无成本跃迁。

## 7. 实施顺序与验证

顺序：A（类型）→ B（映射）→ C/F（成员判断+显示名）→ E（设置页）→ D（管理页）→ G（测试）。

验证（对既有基线，改动只允许让数字变好）：
1. `npx tsc --noEmit`：仅剩两类已知旧错误（useRandomListening 缺导出、elevenLabsService.test 私有 `_src`），**无新增**（F 项漏改会在此现形）。
2. `npx vitest run`：基线 232 条 / 216 通过 / 16 存量失败不变，新增映射单测全绿（总数 232+N）。
3. 手动冒烟：设置选「ElevenLabs v4」→ 管理页生成一句 → 听感确认 → 诊断面板显示「ElevenLabs v4」→ 云端/本地出现新音频且 v3 旧音频仍在。

## 8. 风险与遗留

- **账号无 v4 权限**：API 返回错误走现有失败路径（生成失败/播放失败提示），本期不加专门文案；如需友好提示属后续增量。
- **行号漂移**：本文行号基于 2026-11-28 代码，实施时以函数名/条件语义锚点复核。
- **听感差异**：v4 音色表现与 v3 不同（且 `:277` 注释记录的 v3 尾部毛刺在 v4 上可能减轻），默认值是否迁移到 v4 属产品听感决策，本方案不动默认值。

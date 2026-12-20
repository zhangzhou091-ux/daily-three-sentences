# 仓库页手动入库：必填与日期限制 — 实施方案（v4.0 终稿，未实施）

> **版本裁决**：v4.0 = v3.0 维持顺序 A 判定 + 吸收本轮报告 5 处实施级补强 + 3 处修正。
> 本轮报告与 v3.0 的唯一实质分歧是**校验顺序**（它改口主张全量校验→再查重、改写 :105 用例），**裁决驳回**，理由见 §0.2；其防重入、日期 API、定位器、禁复用等实施级发现属实，全部吸收。与 v2.0/v3.0 的冲突以本文为准。
> 约束回顾：本方案未实施；实施需另行下达指令。

---

## 0. 本轮裁决记录（v3.0 + 本轮报告 → v4.0）

### 0.1 本轮报告属实、已吸收的发现（逐条实证）

| # | 报告声明 | 实证 | 处置 |
|---|---|---|---|
| 1 | `:189` 是 `if (!english \|\| !chinese \|\| isAddingSentenceRef.current) return;` 三合一——整行替换会吞掉防重入并发闸（`:191` 置 true、`:242` finally 复位） | ✅ 属实 | **升格为实施红线**（§3.3）。注意：v3.0 §3.3 代码草图已把 `if (isAddingSentenceRef.current) return;` 拆为独立首行，此项对 v3.0 是申明而非新增 |
| 2 | `getTomorrowDateString()` 覆盖不了「后天」快捷键（`:1170-1172` 有 +2 天内联计算） | ✅ 属实 | **吸收**：`getRelativeDateString(days, base?)` 泛化 + 薄封装，共 5 处同源（§3.2） |
| 3 | **禁止复用** `validateSentenceEnglish/Chinese`——它们含 500/200 字长度与危险字符判定（`validators.ts:57-67/:79-85`，常量 `:11-13`） | ✅ 属实 | **吸收**：R1/R2 只做 trim 非空；显式钉死不 import 这两个函数（否则需求从「四项必填」膨胀成「必填+长度+内容安全」） |
| 4 | 测试定位器约束：标签输入 `placeholder="标签 (用逗号分隔)"`（`:1160` 精确串）；日期输入**无 placeholder、无 htmlFor**，只能 `container.querySelector('input[type="date"]')`（全文件唯一，已核 count=1）；`:1149/:1156/:1160` 三个 placeholder 一字不得改 | ✅ 属实 | **吸收**（§3.6 定位器表） |
| 5 | toast 渲染 `:1300` 为裸 `{toast.message}` | ✅ 属实 | 吸收为同串约束（§3.6）；但「不得带 emoji」表述过强——现有成功/失败 toast 自带 ✅/❌（`:233/:240`），本质约束是**实现串与断言串必须逐字一致**，新校验文案沿裸文案风格即可 |
| 6 | 行号勘误：校验行 `:189`、`showToast :179-183`、`getLocalDateString date.ts:11-17`、`getSafeTags format.ts:1-12`、日期字段赋值 `:217`/入库调用 `:221` | ✅ 全对（format.ts 实测 1-12，v3.0 误写 1-13） | **吸收修正** |
| 7 | `ManagePage.test.tsx` 现 4/4 通过、`:105` 用例只填英文+中文 | ✅ 实跑证实（4 passed） | 事实收录 |

### 0.2 校验顺序之争：**维持 v3.0 的顺序 A，驳回本轮报告的改口（顺序 B）**

报告主张：R1→R5 全量校验 → 再查重 → 入库，并改写 :105 用例（补一行标签输入）。
v3.0 主张：`英文/翻译 → 重复检查(:195 原位) → 标签/日期`，用例零改动。

**裁决 A 胜，四条理由：**

1. **重复是终局阻断，应先于可修复项报出**。实证 `:196-198`：`checkDuplicate` 命中 → `setDuplicateWarning({show:true, existing})` + **return，该句永远无法入库**。此时「缺标签」是无效信息（补齐也存不了）；「已存在」才是主导事实。顺序 B 会让「重复句+缺标签」用户先被引导填标签、白填一轮后才撞上「已存在」——报告自己也把这列为代价⑤「重复冲突提示延后一次点击」。采用 A 则该代价不存在。
2. **行为保全**：现有 `:105` 用例（「检测到重复英文时仅提示冲突」）锁定「仅填英文+中文即触发重复检测」的可观察行为。需求（四项必填+日期限制）**没有要求**改变重复检测的触发时机；A 零改写、对该场景零行为变化；B 改变报错优先级并改写用例——断言虽一字不动，**被锁的产品行为已经变了**（「重复检测在表单不完整时也触发」这条覆盖被放弃）。
3. **「单一真源」论据不成立**。A 的规则同样收敛在唯一纯函数 `validateManualEntryDraft` 里，只是**一次调用、两段消费**（段 1 取 english/chinese 错误、段 2 取 tags/scheduledDate 错误）；规则不复制、不漂移。「单点消费」只是 ~3 行的简洁性收益，推不动上面两条。
4. **成本不对称**：A 的代价仅是「标签/日期报错晚于一次本地只读查询」（`storageSentenceService.ts:150-153` → `dbService.findByEnglish`，毫秒级、无副作用，实证为本地查询）；B 的代价是可观察行为变化 + 用例改写。A 严格占优。

> 已知不对称（接受）：英文/翻译缺失时报错早于重复检测（现状即如此），标签/日期缺失时报错晚于重复检测——因重复是终局阻断，这个不对称正是优先级正确的表现。

### 0.3 v3.0 保留不变的部分

规则集 R1–R5、范围纪律（不动存储层/行内编辑/Excel 导入/存量数据）、按钮「保持可点 + toast 拦截」拍板、日期函数落 `utils/date.ts`（工具层、可脱离 React 单测）、验收基线（tsc 13、281/11+1）——全部维持。

---

## 1. 现状事实（全部实读核验，2026-11-29）

| # | 事实 | 锚点 |
|---|---|---|
| 1 | 保存唯一入口：`addSentence` useCallback **:185-245**；全文件无 `<form>`/onSubmit；Excel 导入走 `saveSentences`、行内编辑走 `updateSentence`，均不经它 | ManagePage.tsx |
| 2 | 现唯一校验：**:189** `if (!english \|\| !chinese \|\| isAddingSentenceRef.current) return;`——空值拦截与**防重入闸**同一行；**静默**（无提示） | :189 |
| 3 | 防重入生命周期：`:191` 置 true → `:241-244` finally 复位（校验早退零状态泄漏） | :191/:242 |
| 4 | 重复检测：**:195** `checkDuplicate`（**本地查询**）→ 命中 `:196-198` setDuplicateWarning + **return 不入库**（常驻内联面板） | :195-198 |
| 5 | 标签经 `getSafeTags` 归一照常入库（空/纯分隔符/纯空格 → `[]`） | :201 + format.ts:1-12 |
| 6 | 日期不校验：字段赋值 **:217**、入库调用 **:221**；date 输入框可清空，空值以 `''` 入库 | :217/:221 |
| 7 | 日期控件：`:1191-1197` 唯一 `type="date"`（全文件 count=1），无 placeholder、无 htmlFor；`min={getLocalDateString()}` = **今天**（:1195） | :1191-1197 |
| 8 | 快捷按钮 IIFE **:1165-1190**：「次日」+1 天（:1167-1169）、「后天」**+2 天内联**（:1170-1172）；**:1166 `const today` 声明后零引用**（死变量） | :1165-1190 |
| 9 | 「明天」散落 4 处各自计算：默认值 :114-118、次日按钮、保存后重置 :227-231、min（改后） | — |
| 10 | `showToast` **:179-183**（2.5s 自动消失）；toast 渲染 :1300 裸 `{toast.message}`；现有文案风格 `✅ 保存成功`/`❌ 保存失败，请重试`（:233/:240） | :179-183/:1300 |
| 11 | placeholder 锁定串：`:1149`「录入精彩英文句子...」、`:1156`「中文翻译...」、`:1160`「标签 (用逗号分隔)」——现有测试 `getByPlaceholderText` 精确匹配 | test:110/:113 |
| 12 | `validateSentenceEnglish/Chinese`（validators.ts:50/:72）含 MIN/MAX 长度（1/500、200）+ `containsDangerousContent` 判定——**不是**纯非空校验 | :57-67/:79-85 |
| 13 | 存储层约束：`useLearnLogic:69-72`、`useReviewLogic:321-326` 复用 `storageService.addSentence` 且传 `scheduledDate: undefined`——存储层不可加日期必填 | — |
| 14 | `getSafeTags`（format.ts:1-12）：trim + `/[，,;；]/` 分隔 + 滤空 → `'   '`/`',,,'` 均归 `[]` | — |
| 15 | 测试现状：`ManagePage.test.tsx` **4/4 通过**（实跑）；`:105` 重复守卫用例只填英文+中文 | 实跑 2026-11-29 |

---

## 2. 目标口径（规则集）

| 规则 | 判定 | 文案（定稿串，实现与断言必须逐字一致） |
|---|---|---|
| R1 | 英文非空：`english.trim() !== ''` | 请填写英文句子 |
| R2 | 中文非空：`chinese.trim() !== ''` | 请填写中文翻译 |
| R3 | 标签非空：`getSafeTags(tags).length > 0` | 请至少填写一个标签 |
| R4 | 日期非空 | 请选择预约日期 |
| R5 | 日期**晚于今天**：`scheduledDate > today` | 预约日期必须晚于今天 |

- R5 用 `YYYY-MM-DD` 字符串比较（字典序 == 时间序，纯比较、无时区问题）。
- **多缺失只提示第一条**，优先序 R1→R2→(重复检测)→R3→R4/R5。
- R1/R2 **只做非空**——**禁止复用** `validateSentenceEnglish/Chinese`（会带入 500/200 长度与危险字符规则，把需求扩成另一件事；见 §0.1#3）。

---

## 3. 改动清单（2 工具 + 1 产品文件 + 测试）

### 3.1 `src/utils/validators.ts` — 唯一真源（纯函数）

```ts
export function validateManualEntryDraft(
  draft: { english: string; chinese: string; tags: string; scheduledDate: string },
  opts?: { today?: string }                       // 测试注入，生产不传
): Partial<Record<'english' | 'chinese' | 'tags' | 'scheduledDate', string>>
```

- 内部 `const today = opts?.today ?? getLocalDateString()`；返回**字段→错误消息**映射（无错字段不出现）。
- R3 复用 `getSafeTags`（format.ts:1-12，零依赖）；R5 字符串比较。
- **不 import** `validateSentenceEnglish/Chinese`（红线，§0.1#3）。

### 3.2 `src/utils/date.ts` — 日期偏移统一实现

```ts
export function getRelativeDateString(days: number, base?: Date): string   // +N 天 → YYYY-MM-DD
export function getTomorrowDateString(base?: Date): string                 // = getRelativeDateString(1, base) 薄封装
```

**5 处同源调用**（消灭散落的 `setDate(getDate()+N)` 内联计算）：

| 处 | 现状 | 改为 |
|---|---|---|
| 默认值 `:114-118` | 内联 +1 | `getTomorrowDateString()` |
| 快捷按钮「次日」`:1167-1169` | 内联 +1 | `getTomorrowDateString()` |
| 快捷按钮「后天」`:1170-1172` | 内联 **+2** | `getRelativeDateString(2)` |
| 保存后重置 `:227-231` | 内联 +1 | `getTomorrowDateString()` |
| `min` `:1195` | `getLocalDateString()`（今天） | `getTomorrowDateString()` |

**删除**：`:1166` 死变量 `const today = getLocalDateString();`。

### 3.3 `src/pages/ManagePage.tsx` — 顺序 A + 两段插桩（含防重入红线）

**校验顺序（核心，v3.0 判定维持）**：`英文/翻译 → 重复检查(:195 原位不动) → 标签/日期`。校验器**一次调用、两段消费**：

```ts
// —— :189 三合一拆分。红线：防重入守卫必须独立成行、排在最前 ——
if (isAddingSentenceRef.current) return;          // 并发闸（:191/:242 生命周期不动）
const errs = validateManualEntryDraft(
  { english, chinese, tags: newTags, scheduledDate }
);
// 段 1（同步早退）：只消费 english/chinese
if (errs.english) { showToast(errs.english, 'error'); return; }   // R1：静默改明示
if (errs.chinese) { showToast(errs.chinese, 'error'); return; }   // R2
// —— 进入 try，:195 checkDuplicate 原位不动（本地查询）——
//     命中 → setDuplicateWarning + return（现状行为零变化）
// 段 2（:199 dup-return 之后、:201 getSafeTags 之前插桩）：只消费 tags/scheduledDate
if (errs.tags)          { showToast(errs.tags, 'error'); return; }           // R3
if (errs.scheduledDate) { showToast(errs.scheduledDate, 'error'); return; }  // R4/R5
```

- 段 2 早退由 `:241-244` finally 兜底重置保存中状态（零泄漏）。
- **红线三条**：① `isAddingSentenceRef.current` 检查独立成行、不得被校验块替换/吞并（:189 三合一拆分）；② 五个 toast 文案用 §2 定稿串，不加装饰前缀，与测试断言逐字一致；③ placeholder（:1149/:1156/:1160）一字不动。
- **不改**：`:221` 继续 `storageService.addSentence`（不新增 `addManualSentence`）；`checkDuplicate` 位置与行为不动；`:217` 字段赋值不动。

### 3.4 必填视觉提示（不碰 placeholder）

- 四字段的必填星号/`aria-required` 放 **label 或输入框上方小字**（`:1163` 「预约日期」label 可加星号；句/译/标签无 label，用输入框上方小字或 `aria-required` 属性）。
- `:1149`/`:1156`/`:1160` 三个 placeholder **一个字不动**（test `getByPlaceholderText` 精确锁定）。

### 3.5 保存按钮（拍板维持）

- 保持可点 + 点击后 toast 拦截；**不做**「未填齐就禁用」（「字段非空但日期=今天」这类值非法无法用禁用表达，无解释的禁用反而困惑）。

### 3.6 测试（改 0 + 新增 11-13 + 证伪）

**现有 4 条用例零改动**（顺序 A 的直接收益）：`:105` 重复守卫用例只填英文+中文 → 重复检查在标签/日期之前 → 照常通过（实跑 4/4 基线）。

**定位器约束（新增用例必须遵守）**：

| 目标 | 定位方式 |
|---|---|
| 英文/中文输入 | `getByPlaceholderText('录入精彩英文句子...')` / `('中文翻译...')`（精确串，勿改） |
| 标签输入 | `getByPlaceholderText('标签 (用逗号分隔)')`（:1160 精确串） |
| 日期输入 | `container.querySelector('input[type="date"]')`（无 placeholder、无 htmlFor，全文件唯一） |
| toast | 与 §2 定稿串逐字匹配（渲染是裸 `{toast.message}`，:1300） |

**新增用例**：

1. 缺英文 → toast「请填写英文句子」，`mockAddSentence` 与 `mockCheckDuplicate` **均未调用**（顺序断言）
2. 缺中文 → toast「请填写中文翻译」，`mockCheckDuplicate` 未调用
3. 缺标签 → toast「请至少填写一个标签」，`mockAddSentence` 未调用（且 `mockCheckDuplicate` **已被调用**——顺序断言）
4. 标签仅逗号 `",,,"` → 判空被拦
5. 标签仅空格 `'   '` → 判空被拦（getSafeTags 归一语义锁定）
6. 日期清空 → toast「请选择预约日期」
7. 日期=今天 → toast「预约日期必须晚于今天」（R5 核心）
8. 日期=昨天 → 被拦
9. 日期=明天 → 放行，`mockAddSentence` 收到 `objectContaining({ tags: ['标签A'], scheduledDate: <明天串> })`（精确值断言）
10. **多缺失只提示第一条**（如英文+标签同缺 → 只出「请填写英文句子」）
11. 重复句+缺标签 → 先出「该英文句子已存在」面板（顺序 A 的直接回归，本条锁定 §0.2 判定）
12. 日期控件 `min` 属性 = 明天串（断言 attribute）
13. `validateManualEntryDraft` 纯函数单测：注入 `today` 覆盖**今天被拦/昨天被拦/明天放行/日期空/纯逗号标签** 五种判定（确定性、跨天不 flaky）

**证伪式验证**：临时短路段 2 校验 → 确认用例 3-8 精确变红 → 还原；去掉 R5 → 仅日期用例红。

---

## 4. 明确不改（附理由）

| 不改项 | 理由 |
|---|---|
| `storageSentenceService.addSentence` | 学习/复习写回共用且传 `scheduledDate: undefined`（§1.13）；UI 闸门已覆盖表单唯一入口。**拦截只加在 ManagePage 本地 addSentence**，存储层本次一行不动 |
| 存储层新增 `addManualSentence` | 纵深防御可选非需求 |
| SentenceList 行内编辑 | 独立缺口列后续项（§5）；捆绑会引入存量空翻译行再编辑被拦。**已知不对称**：手动入库四项必填、编辑路径仍可产出空标签/空翻译——有意取舍 |
| Excel 批量导入链路 | 导入句不写 `scheduledDate` → 走 `importedNotScheduled` 今日学习（`useDailySelection.ts:152`），语义不同 |
| 存量数据 | 只收紧新录入 |
| 长度上限/危险内容校验 | 本次不启用（§0.1#3 红线）；独立缺口 |

---

## 5. 后续项（本次不做，记录防丢失）

1. **行内编辑对齐**：`src/components/manage/SentenceList.tsx:351-357` 仅校验英文、按钮 :115 只看英文；`ManagePage.tsx:387` 编辑落库 `tags: tags.length>0?tags:undefined`——同一页面两套规则。若做，需处理存量空翻译行再编辑体验。
2. **手动入库长度上限**：表单层无长度限制（仅 Excel 导入有 `MAX_ENGLISH_LENGTH=1000`）。
3. **存储层纵深校验**（`addManualSentence` 形态）：若未来出现表单外手动录入旁路再议。

---

## 6. 验收规程

- `npx tsc --noEmit`：基线 **13 条**（12×`elevenLabsService.test.ts` TS2341 + 1×`useRandomListening.test.ts` TS2305），不得增加。
- `npx vitest run --no-file-parallelism`：基线 **281 条 / 11 失败 + 1 文件级**，按**文件名+用例名**逐条比对，不看总数：
  - `audioKeepAlive` 6 条 = **确定性存量红**（非 flaky；不得以「偶发」放过新增失败）
  - `useRandomListening.test.ts` 4 条 = TS2305 文件级坏（存量）
  - `StudyPage.test.tsx` 跨天切换 1 条 = 唯一 flaky
  - `localStorageService.test.ts` = 文件级失败（存量）
  - `elevenLabsService.test.ts` **36/36 全绿**（iOS 修复后销红）
  - `ManagePage.test.tsx` 4/4（现基线）→ 改后须 4+N 全绿
- 新增用例必须全绿；证伪验证按 §3.6 执行。

---

## 7. 代价与副作用

1. **「选今天 → 今日立即学」能力被移除**（min=明天 + R5 拦截）——需求要求的收紧，非缺陷。
2. 标签变必填 → 录入成本上升；placeholder 已注明「用逗号分隔」（不改）。
3. 必填缺失由静默失败改 toast 明示 → 体验正向。
4. 标签/日期非法的报错晚于重复检测一次本地只读查询（毫秒级）——换取「重复句先报已存在」的正确优先级（§0.2）。
5. 行内编辑/复习写回/Excel 导入/存量数据不受影响（§4）。

**规模**：产品代码约 45–70 行（validators.ts + date.ts + ManagePage 两段插桩），测试约 110–150 行；不涉及数据库、不涉及 TTS/守卫链路。

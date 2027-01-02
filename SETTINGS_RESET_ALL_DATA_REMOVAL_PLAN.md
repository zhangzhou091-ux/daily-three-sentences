# 设置页「重置所有数据」删除方案（v1.1）

> 状态：**未修改任何产品代码**。本文档仅为修改建议、涉及位置与兼容影响，供确认后实施。
> 核实日期：2027-01-01。行号以当前工作区代码为准。
>
> **v1.1 变更记录**（对照一份外部复核意见逐条裁决后的定稿）：
> 1. `:243-250` 的处理**唯一化为「整块删除」**，撤掉 v1.0 里「保守备选：只删三行」的退路表述（该表述易被误读成主建议；主建议从始至终就是整块删）。
> 2. `sentencesCount` prop 清理**定案：删**（连带 `MainLayout.tsx:336` 一行）。
> 3. `clearVocabulary` 死代码**定案：本次不动**（与本功能无关，不扩大范围）。
> 4. 复核称本方案「漏了」的三项（`localStorage.clear()` 破坏面、`MainLayout` 重置本地数据库、`clearVocabulary`）经逐条核对**均已在本方案内**：分别见 §二、§五、§五，非遗漏。

## 一、删除目标与边界

**目标**：删除设置页面「危险区域 → 重置所有数据」功能（含入口按钮、二次确认、等待同步、强制清空全套交互）。

**边界**：只删这一个功能及其专属代码。同名/相邻功能（「重置账户配置」、音频缓存清理、崩溃恢复页的清空、数据库故障恢复入口）一律不动，见第五节。

## 二、功能现状（已核实）

| 项 | 事实 |
|---|---|
| UI 入口 | `SettingsPage.tsx:1234-1261`「危险区域」整块（h3「危险区域」+ **唯一**一张卡片「重置所有数据」，标题在 `:1239`） |
| 处理函数 | `handleClearAllData`（`:263-374`，约 112 行）：3 秒内点两次确认 → 等待同步完成（最多 10 秒、每 100ms 轮询）→ 超时/有待同步时 `window.confirm` 强制确认 → 清同步队列 → `storageService.clearAllData()` → `supabaseService.clearConfig()` → 再清一次队列 |
| 专属 state/ref | `showClearConfirm`（`:38`）、`isResettingRef`（`:60`）、`clearConfirmTimerRef`（`:62`）、`clearDataAbortRef`（`:63`）——除本功能外无其他引用 |
| 复用注意① | `clearDataAbortRef` 在**卸载清理 effect**（`:162-170`）里被 abort，删函数时该分支要一并处理 |
| 复用注意② | `clearConfirmTimerRef` 在另一 effect（`:243-250`）被清理；该 effect 剩余部分（`debouncedSyncUserName.cancel()`）与 `:226-230` 的 effect 完全重复 |
| 被删行为的实质 | `clearAllData`（`storageSentenceService.ts:310-314`）= 清空 IndexedDB `D3S_Database` sentences store + **`localStorage.clear()` 全部键**（不只 `d3s_*`，30+ 个设置/成就/日程键一并消失）+ 清云同步配置。**不删云端数据**（无任何云端删除调用） |
| 测试引用 | 无。`SettingsPage` / `handleClearAllData` / 「危险区域」在测试文件中零匹配 |

## 三、修改清单（必做，2 个文件）

### 1. `src/pages/SettingsPage.tsx`

| 位置 | 改动 |
|---|---|
| `:1234-1261` | 删除「危险区域」整块 JSX（含 h3 与唯一卡片；删卡片后 h3 成空节标题，故整块删） |
| `:263-374` | 删除 `handleClearAllData`（含 `:263` 注释） |
| `:38` | 删除 `showClearConfirm` state |
| `:60`、`:62`、`:63` | 删除 `isResettingRef`、`clearConfirmTimerRef`、`clearDataAbortRef` 三个 ref |
| `:162-170` | 卸载 effect 中删除 `clearDataAbortRef` 的 abort 分支（`:165-168`），**保留** `isMountedRef.current = false` |
| `:243-250` | **整块 effect 删除（无备选）**——该 effect 清理 `clearConfirmTimerRef` + `debouncedSyncUserName.cancel()`；删掉 timer 分支后与 `:226-230` 的 effect（依赖数组同为 `[debouncedSyncUserName]`，函数体只有 `cancel()`）完全等效，留任何一半都是死代码。实测两 effect 并存，`:226-230` 覆盖卸载时的 cancel 需求 |
| `:28`、`:32` | **定案：删**。`SettingsPageProps` 删 `sentencesCount` 字段；组件解构删 `sentencesCount`（其唯一用途是 `:1241` 被删文案「共 {sentencesCount} 条」） |

### 2. `src/components/MainLayout.tsx`

| 位置 | 改动 |
|---|---|
| `:336` | `<SettingsPage ... />` 删除 `sentencesCount={sentences.length}` 传参（prop 已删，不删会 TS 报多余属性；该值原本只喂被删文案，删之行为零变化） |

**零跨文件备选已撤销**（v1.1 定案删干净）：曾考虑保留 `sentencesCount` 字段与传参仅不使用，代价是留一个无人读的 prop，不采用。

## 四、连带清理（推荐一并做）

| 位置 | 改动 | 理由 |
|---|---|---|
| `storageSentenceService.ts:307-314` | 删除 `clearAllData` 方法（含注释） | 全库唯一调用点就是被删的 `SettingsPage:349`；删功能后成死代码。且其内含 `localStorage.clear()` 全清行为，留着是误用隐患 |
| `storage/index.ts:54` | 删除 `clearAllData` 导出行 | 同上，导出项随之失效 |

若你要求「只动设置页」，此节两行可略——运行时零影响，仅留死代码。

## 五、明确不动（同名/相邻功能）

| 功能 | 位置 | 为何保留 |
|---|---|---|
| 崩溃恢复页的清空数据 | `ErrorBoundary.tsx`（自带 `showClearConfirm`、`:127` `localStorage.clear()`） | 独立组件、独立状态，是应用崩溃后的自愈手段 |
| 「重置账户配置」 | `SettingsPage.tsx:418`、`:1219-1230`（`handleLogout`） | 只清云同步配置、保留本地句子，另一功能 |
| 音频缓存清理 | `SettingsPage.tsx:156-160`、`:926`（`ttsCloudCacheService.clearAll()`） | 缓存管理，与数据清空无关 |
| 「重置本地数据库」 | `MainLayout.tsx:184`（`resetDatabase`） | 仅数据库初始化失败（`dbError`）时显示的故障恢复入口 |
| `clearVocabulary` | `storageSentenceService.ts:295-304` | 另一功能名下的无调用死代码（`dbService.clear()` + 删 4 个 `d3s_*` 键 + 空数组同步，全库无业务调用点，仅 `storage/index.ts:53` 导出）。**定案：本次不动**——与本功能无关，不扩大范围 |

## 六、兼容与影响

- **数据安全**：本方案只删代码与 UI，不执行任何删除。已有句子、学习统计、设置、音频缓存、云端数据全部原样保留。
- **能力变化**：删除后应用内**没有任何**「清空全部本地数据」入口（原有行为也只清本地、不清云端）。如日后需要，可走浏览器清站点数据，或届时再加回。
- **设置同步/多设备**：`showClearConfirm` 等均为纯组件状态、不进设置同步，删除不影响其他设备。
- **顺带消除的风险**：原 `localStorage.clear()` 会连带清掉非 `d3s_*` 的全部键；功能删除后该全清路径消失（除非第四节不做、且有人手动调用）。
- **测试**：无测试引用本功能。基线（2027-01-01 实测）：`tsc --noEmit` **13 个既有错误**（`elevenLabsService.test.ts` 12 + `useRandomListening.test.ts` 1）；`vitest run` **11 失败 / 396 通过**（4/31 文件）。全部为既有无关失败，删除后不得新增。

## 七、实施顺序与验证

1. 删 `SettingsPage.tsx` UI 块（`:1234-1261`）与 `handleClearAllData`（`:263-374`）。
2. 删 4 个专属 state/ref，处理两个 effect（`:162-170` 分支、`:243-250` 整块）。
3. 删 `sentencesCount`（props + 解构 + `MainLayout.tsx:336` 传参）。
4. （推荐）删 `storage` 层 `clearAllData` 两处。
5. 验证：
   - `npx tsc --noEmit` → 错误数 ≤ 13（不新增）；
   - `npx vitest run` → 失败数 ≤ 11（不新增）；
   - 启动应用打开设置页：无「危险区域」、其余小节（外观/诊断/每日目标/同步/账户/缓存清理）正常渲染、无未使用导入告警。

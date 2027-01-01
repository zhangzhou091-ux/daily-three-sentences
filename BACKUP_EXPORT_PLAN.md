# Supabase 全量备份导出方案（只读，不含恢复写入）

状态：**方案待确认，未修改任何代码或数据库配置**
日期：2027-01-01

## 0. 目标与定位

**目标**：为「Supabase 免费版无自动备份」提供一条手动、只读的灾备导出路径，防「数据被清空 / 表被 drop」。

**已确认的约束**（用户 2027-01-01 确认）：

| 项 | 决定 |
|---|---|
| 格式 | JSON（权威备份）+ Excel（可读副本）双格式 |
| 入口 | 设置页新增「数据备份」小节 |
| 范围 | 仅 `sentences` + `user_stats`；排除音频 |
| 写入 | **不做**。纯只读，不新增任何恢复/回灌功能 |
| 数据量 | 约 2000 条句子；Max Rows 已调至 5000 |

**背景**：免费版 Free 计划官方明确 `Automatic backups = Not included`、`Point in time recovery = Not included`（Pro $25/月起才有 7 天备份）。手动导出是唯一防线。

---

## 1. 导出范围

### 1.1 纳入

| 表 | 字段 | 说明 |
|---|---|---|
| `sentences` | `select('*')` 全部列 | 核心资产。含 `id`、`updatedat`、FSRS 全套（`stability`/`difficulty`/`reps`/`lapses`/`state`/`scheduleddays`）、`tts_audio_path_el/mm`、`scheduleddate` 等 |
| `user_stats` | `select('*')` 全部列 | 积分、连续天数、各项计数。丢了要重算 |

**刻意用 `select('*')` 而不是硬编码 25 个字段名**：`CloudSentenceData`（`supabaseService.ts:20-46`）是手写的 TS 接口，可能与数据库实际列漂移（例如 `pullStats` 读了 `completion_days`、`last_completion_date`，但 `pushStats` 从不写它们——说明库里存在接口未覆盖的列）。`select('*')` 保证「备份 = 数据库实际内容」，不依赖接口是否同步。

### 1.2 排除（附理由）

| 排除项 | 理由 |
|---|---|
| 音频（`tts-audio-cache` 桶） | 用户明确排除。Excel 不是合适载体；丢失可重新生成（消耗 TTS 额度）。注意 `sentences.tts_audio_path_el/mm` 仍会导出，可作为重建时的映射依据 |
| `sync_signals` | 临时覆盖信号，30 天自动清理（`cleanupExpiredSyncSignals`）。恢复它反而可能触发错误覆盖 |
| `performance_metrics` | 性能日志，持续追加，无恢复价值；含 `custom_metrics` JSON 串 |
| `daily_selections` | 每日选句，可由句子状态重新生成 |
| `dictation_records` | 默写历史，体积大，可从句子状态部分重建 |
| 本地独有数据（localStorage 30+ 个 `d3s_*` 键、成就、日程、设置、黑名单） | **不在 Supabase**，云端备份覆盖不到。清空云端不会丢它们，但也意味着需要单独的本地备份——本方案不含 |

---

## 2. 架构：新增独立只读服务

### 2.1 文件清单

| 文件 | 动作 | 说明 |
|---|---|---|
| `src/services/backupExportService.ts` | **新增** | 只读导出服务。分页拉取 + 完整性校验 + JSON/Excel 生成 |
| `src/services/backupExportService.test.ts` | **新增** | vitest 单测（分页拼接、条数校验、失败语义） |
| `src/pages/SettingsPage.tsx` | **修改** | 新增「数据备份」小节与交互 |

**不修改** `supabaseService.ts`、`storageSyncService.ts`、`SyncContext.tsx`、`SentenceContext.tsx`、`ManagePage.tsx`、`dbService.ts`。

### 2.2 为什么必须新建独立服务，不复用 `fetchCloudSentences`

`fetchCloudSentences`（`supabaseService.ts:659`）是 `private`，且存在三个不适合备份的问题：

1. **无分页**：`select('*')` + `order('updatedat')`，完全依赖服务端 Max Rows。备份不能建立在「上限刚好够」之上。
2. **有副作用语义**：它服务于 `syncSentencesWithFreshData`（`:876`），该函数的返回值包含 `deletedLocalIds`，会被 `SyncContext.tsx:73` / `storageSyncService.ts:137` 拿去执行 `dbService.delete`（真删 IndexedDB）。复用即继承这条删除链路。
3. **去重会丢行**：`:682-688` 按 `english.trim().toLowerCase()` 建 Map，同名句子只保留一条。备份必须逐行原样导出，不能去重。

因此新服务通过 `supabaseService.client`（公开 getter，`:124`）和 `supabaseService.userName`（`:128`）直接查询，**零改动现有同步逻辑**。

---

## 3. 核心实现要点

### 3.1 分页拉取

```
PAGE_SIZE = 1000        // 远小于 Max Rows 5000，留足余量
MAX_PAGES = 50          // 硬上限，防止死循环（对应 5 万条）
```

- 每页：`select('*', { count: 'exact' }).eq('username', userName).order('updatedat', { ascending: true }).order('id', { ascending: true }).range(from, from + PAGE_SIZE - 1)`
- 循环直到某页返回行数 < `PAGE_SIZE`
- **排序必须带唯一键兜底**：`updatedat` 不唯一，仅按它排序时 `range` 分页可能漏行或重复。加 `id` 作为第二排序键保证稳定。

### 3.2 完整性校验（关键，不允许静默产出残缺文件）

拉取过程中维护三项校验，**任何一项不通过即整体失败、不生成任何文件**：

| 校验 | 判据 | 失败原因 |
|---|---|---|
| 条数一致 | 首页 `count`（`count: 'exact'`）=== 实际累计行数 | 分页漂移 / 服务端截断 |
| 无重复 id | 累计行中 `id` 集合无重复 | 分页期间数据变动导致重复 |
| 无缺页 | 每页行数 === `PAGE_SIZE`（末页除外），且页序号连续 | 请求被静默截断 |

> 残缺的备份比没有备份更危险——它会让人误以为有退路。所以采取「全有或全无」语义。

**关于分页漂移的残余风险**：`range` 分页期间若云端数据被修改，理论上可能漏行/重复行。上述条数与 id 去重校验能**检出**这种情况并报错，但无法自动修正。届时重跑一次导出即可。导出是手动低频操作，可接受。

### 3.3 失败语义

- **任一页请求失败（含超时）→ 整体失败，不产出文件**，UI 显示具体失败页与错误原因。
- 不做「部分导出 + 失败清单」。理由见 3.2。
- 每页允许**有限重试**（最多 2 次，间隔 2s）。重试是幂等的——只是重发同一 `range` 请求，不会产生重复数据。
- **超时**：复用现有客户端配置。客户端在 `supabaseService.ts:543` 创建时已注入 `fetchWithTimeout`（`getSupabaseConfig().TIMEOUT` = 30000ms）。分页后单次请求仅 1000 行，比原来一次拉 2000 行更轻，30s 充足。
- **项目被暂停**（免费版闲置 1 周自动暂停）→ 请求失败。错误提示需明确指引：「项目可能已暂停，请前往 Supabase 控制台 Resume 后重试」。

### 3.4 只读保证

- 仅使用 `select`，**不出现** `insert` / `upsert` / `update` / `delete`。
- 不触碰 `dbService`（本地 IndexedDB）、不触碰 `syncQueueService`、不触发 `deviceService.canUploadSync()` 判断（该判断只管上传，桌面端为 false 不影响只读导出）。
- **不产生 WAL**（PostgREST 只读查询不写预写日志），对免费版 2 GB 固定磁盘最友好。
- 桌面端可正常执行（纯读，不受 `downloadOnly` 限制）。

---

## 4. 输出格式

### 4.1 JSON（权威备份）

保留原始字段名、原始类型、`null` 语义，不做任何转换。

```json
{
  "meta": {
    "schemaVersion": 1,
    "app": "daily-three-sentences",
    "exportedAt": "2027-01-01T12:00:00.000Z",
    "exportedAtLocal": "2027-01-01 20:00:00",
    "userName": "xxx",
    "source": "supabase",
    "counts": { "sentences": 2000, "user_stats": 1 },
    "maxRowsAtExport": 5000,
    "note": "只读备份，不含音频与本地独有数据"
  },
  "sentences": [ /* 数据库原始行，字段名与类型原样 */ ],
  "user_stats": [ /* 数据库原始行 */ ]
}
```

- `user_stats` 用**数组**而非单对象：即使当前每个用户只有一行，也不假设 `maybeSingle()` 一定成功（若存在多行会报错），同时保留未来多行可能性。
- `meta.counts` 让文件自述完整性，肉眼即可核对。
- **JSON 是唯一权威备份**。Excel 不保证可逆。

### 4.2 Excel（可读副本）

单工作簿，三个工作表：

| 工作表 | 内容 |
|---|---|
| `备份信息` | meta 全部字段（导出时间、用户名、各表条数、schemaVersion） |
| `Sentences` | 每行一句，列 = 数据库实际列 |
| `UserStats` | 每行一条统计记录 |

**已知的 Excel 保真度损失**（`xlsx` 0.18.5 社区版）：

- 数值精度：超过 2^53 的整数可能丢精度（时间戳为毫秒级，约 1.7e12，在安全范围内，但 `stability`/`difficulty` 等浮点可能截断）
- `null` 与空字符串在 Excel 中不可区分
- 无单元格样式

**缓解**：Excel 中把时间戳类字段（`addedat`/`updatedat`/`nextreviewdate`/`lastreviewedat`/`learnedat`）**额外渲染为可读日期字符串列**（如 `updatedat_可读`），原始数值列保留。**明确标注 Excel 不可用于恢复，JSON 才是权威备份。**

### 4.3 文件命名

```
D3S_Backup_2027-01-01_2000条.json
D3S_Backup_2027-01-01_2000条.xlsx
```

条数入文件名，便于一眼确认备份是否完整。

### 4.4 落地方式

复用 `ManagePage.tsx:1016-1034` 的既有模式：优先 `navigator.share`（移动端），降级 `<a download>` + `URL.revokeObjectURL`。

---

## 5. 设置页 UI

### 5.1 位置

`SettingsPage.tsx` 在 grid 之后、「账户」小节之前，新增全宽小节「数据备份」。理由：属于数据安全功能，应在未连接云同步时也可见（展示禁用态与原因），而不是塞进只在 `isSyncReady` 时渲染的右栏。

现有小节结构参考：`:485` 本地外观、`:985` 一键诊断、`:1003` 每日目标、`:1035` 同步状态、`:1094` 账户、`:1114` 危险区域。

### 5.2 状态机

`idle` → `loading`（展示进度「第 2/3 页…」）→ `success`（展示条数、文件大小、时间）/ `error`（展示具体原因）

### 5.3 交互要点

- 两个按钮：「导出 JSON 备份」「导出 Excel 备份」（也可做成一个按钮同时产出两份——待确认，见 §8）
- 导出中禁用按钮，防重复点击。沿用页面既有 `isSyncingRef` 式的 ref 守卫（`:47`）
- 沿用 `isMountedRef`（`:52`）避免卸载后 setState
- 复用页面既有 `message` 内联提示（`:30`、`:414`）
- **未连接云同步时**：按钮禁用 + 说明「需先配置云同步」
- **成功提示必须含条数**，并提示「JSON 为权威备份，Excel 仅供查看」
- 失败提示区分：网络/超时、权限（RLS 拒绝）、项目暂停、条数校验不通过

---

## 6. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 分页漂移（导出期间数据变动） | 漏行/重复行 | 稳定排序（`updatedat` + `id`）+ 条数校验 + id 去重校验；不通过即报错，重跑即可 |
| 服务端静默截断 | 备份残缺 | `PAGE_SIZE=1000` 远低于 Max Rows 5000；页行数校验 + `count:'exact'` 对比 |
| 弱网超时 | 导出失败 | 分页降低单次负载；每页有限重试（2 次）；失败不产出文件 |
| 项目被暂停（免费版闲置 1 周） | 无法导出 | 错误提示明确指引去控制台 Resume |
| Egress 消耗 | 免费额度 | 2000 条 ≈ 2 MB，占 5 GB/月额度的 0.04%。即使每天导出也仅约 1.2%/月 |
| 内存占用 | 前端 OOM | 2000 行 × 25 字段在内存中约数 MB，可接受。若未来增长到数万条需改为流式/分片——当前不做 |
| anon key 权限不足 | 查询被拒 | 6 张表均已对 anon 暴露（控制台截图确认），只读拉取无障碍。若 RLS 拒绝则明确报错 |
| Excel 精度损失 | 误用 Excel 恢复 | 文件名与 UI 均标注；JSON 为权威 |
| 导出即数据出口 | 泄露面扩大 | 导出内容含学习记录与统计。属用户主动操作，文件落到用户设备，不上传任何第三方 |

---

## 7. 验证方式

```
npx tsc --noEmit        # 类型检查
npx vitest run          # 单测（含新增 backupExportService.test.ts）
npm run lint
```

单测覆盖点（mock `supabaseService.client`）：

1. 多页拼接顺序正确、条数正确
2. `count` 与实际行数不一致 → 抛错，不产出
3. 出现重复 id → 抛错
4. 某页请求失败（含超时）→ 整体失败，重试后仍失败则抛错
5. 末页行数 < `PAGE_SIZE` 时正常结束
6. JSON 结构含 `meta.counts` 且与实际一致
7. **确认全程只出现 `select`**，无写操作

手动验证：设置页点击导出 → 核对文件名条数、JSON 可解析、`meta.counts` 与仓库页显示条数一致、Excel 可打开且三工作表齐全。

---

## 8. 待确认项

1. **一个按钮同时产出两份文件，还是两个独立按钮？** 浏览器对一次点击触发多个下载有限制（部分浏览器会拦截第二个）。建议：两个独立按钮，各自产出一种格式；或主按钮产 JSON，次按钮产 Excel。
2. **是否需要把 `dictation_records` 纳入？** 当前按前述理由排除。若你希望默写历史也能恢复，可加为可选项（体积会明显增大）。
3. **是否需要同时导出本地独有数据**（localStorage 的 30+ 个 `d3s_*` 键）？它们不在 Supabase，本方案不含。这是与「Supabase 备份」并列的另一个缺口。
4. **DDL 结构备份**是否需要我协助（`supabase db dump --schema-only` 产 `supabase/schema.sql`）？见 §9。

---

## 9. 配套建议：DDL 结构备份（不含在本次实现内）

免费版无自动备份，且**仓库内没有任何 `.sql` / 迁移文件**（`supabase/` 下只有 `functions/minimax-tts`）。若灾难是「表被 drop」而非「数据被清空」，仅有 JSON 数据备份无法重建表。

重建时必须一并还原的结构性事实（从代码反推）：

| 位置 | 代码 | 隐含结构要求 |
|---|---|---|
| `supabaseService.ts:1038` | `upsert(..., { onConflict: 'id' })` | `sentences.id` 主键或唯一 |
| `:1196` | `upsert(..., { onConflict: 'user_name' })` | `user_stats.user_name` 唯一 |
| `:1388` | `upsert(..., { onConflict: 'user_name,date' })` | `daily_selections (user_name, date)` 复合唯一 |
| `:1347` | 捕获 `error.code === '23505'` | `dictation_records` 有唯一约束 |
| `:1639` | `.not('consumed_by', 'cs', ...)` | `sync_signals.consumed_by` 为数组类型 |
| `:1584` | `payload: { ... }` | `sync_signals.payload` 为 jsonb |
| `:1383` | `sentence_ids: sentenceIds` | `daily_selections.sentence_ids` 为数组类型 |
| Storage | `getPublicUrl` | `tts-audio-cache` 桶公开读 |

另需 RLS 策略与 `GRANT`（项目无 Supabase Auth，6 张表对 anon 暴露；重建时漏掉 `ENABLE ROW LEVEL SECURITY` 或 `GRANT` 会导致前端读不到数据）。

获取方式：`supabase db dump --schema-only > supabase/schema.sql`（需 Supabase CLI 并 link 项目）。文件仅 KB 级，不消耗免费额度。**注意：不要把数据库连接串提交进仓库。**

---

## 10. 明确不做的事

- 不新增任何写入/恢复/回灌功能
- 不修改现有同步逻辑、删除逻辑、存储层
- 不修改数据库配置、RLS、表结构
- 不导出音频
- 不做定时/后台自动备份（手动按钮即可）
- 不改动仓库页现有「📤 导出 Excel 备份」（它是本地副本的 5 列可读存档，用途不同，保留）

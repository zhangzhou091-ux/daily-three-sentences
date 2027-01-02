# 导出失败 `unrecognized configuration parameter "app.current_user_name"` 根因诊断（v1.1）

> 状态：**只做诊断与修复预案，未修改任何代码/数据库**（修复 SQL 已定稿但未执行）。
> 核实日期：2027-01-02。探针目标：项目实际连接的 Supabase（`enaovozvdpivbhjoetkp.supabase.co`，anon 公钥）。
> v1.1 变更：确认 SQL 已在 Supabase SQL Editor 执行，策略原文取证完成（§六），受影响面修正为 4 张表 7 条策略，修复 SQL 定稿（§七）。

## 一、结论（已由 `pg_policies` 取证坐实）

**根因在云端数据库，不在应用代码。** `user_stats`、`stats`、`settings`、`dictation_records` 四张表上共 **6 条 RLS 策略**（行级安全策略），其 `USING`/`WITH CHECK` 表达式引用了 `current_setting('app.current_user_name'::text)`（**单参数、无 missing_ok**）；而 `app.current_user_name` 这个自定义配置参数（GUC）**从未在任何连接里被定义或赋值**——应用侧全仓库零引用、Supabase/PostgREST 也不会替客户端设置它。PostgreSQL 对未定义 GUC 调用单参数 `current_setting()` 直接抛 42704，PostgREST 原样透传，即用户看到的导出失败。

第 7 条同族策略在 `sentences` 表上，但它是 **missing_ok 变体**且该表 **RLS 未启用**（策略休眠）——这正是句子同步与导出「句子阶段」正常的原因（§四）。

应用侧导出链路（`backupExportService.ts`，纯只读 select）本身无缺陷，只是第一个撞上该策略的读路径。

## 二、复现证据（2027-01-02 实测，anon 公钥只读探针）

| 请求（anon 公钥，只读） | 表 | 结果 |
|---|---|---|
| `SELECT id LIMIT 1` | `sentences` | **200 正常**（且 `Prefer: count=exact` 返回 `Content-Range: 0-876/877`，877 行可见 → 该表 RLS 未启用） |
| `SELECT id LIMIT 1` | `daily_selections` | **200 正常** |
| `SELECT id LIMIT 1` | `user_stats` | **400 / 42704** `unrecognized configuration parameter "app.current_user_name"` |
| `SELECT id LIMIT 1` | `dictation_records` | **400 / 42704** 同上 |
| `SELECT id LIMIT 1` | `stats` | **400 / 42704** 同上（v1.1 新增） |
| `SELECT id LIMIT 1` | `settings` | **400 / 42704** 同上（v1.1 新增） |
| `SELECT` | `sync_signals` | 404 PGRST205（表不在 PostgREST 缓存，见 §五） |
| `SELECT` | `performance_metrics` | 404 PGRST205 同上 |
| `SELECT user_name` | `user_stats` | 400 / 42704 |
| `SELECT id` + `Prefer: count=exact` | `user_stats` | 400 / 42704（count 查询同样触发） |
| `SELECT id WHERE user_name=不存在的值`（零行结果） | `user_stats` | 400 / 42704 |
| `SELECT id LIMIT 0`（零行求值） | `user_stats` | 400 / 42704 |
| `SELECT id LIMIT 0` | `sentences` | 200 正常 |
| `POST {}`（空对象） | `user_stats` | 400 / 42704（**先于** NOT NULL 校验报错，无行写入） |
| `POST {}`（空对象，对照） | `sentences` | 400 / 23502 `english` 列 NOT NULL（正常走到约束校验，无行写入） |

**零行也报错**（`LIMIT 0`、不存在值过滤）是关键判据：说明报错发生在**查询计划期**而非逐行过滤期。`current_setting(text)` 是 STABLE 函数、参数是常量，PostgreSQL 在计划阶段就会把它常量折叠求值——参数未定义，直接抛 42704，跟表里有没有数据无关。这排除了「数据内容问题」，也与「DEFAULT 表达式」假说不符（DEFAULT 不参与 SELECT），单一 RLS 策略（USING + WITH CHECK）即可同时解释 SELECT 与 INSERT 的报错时序。

## 三、机制说明

1. `app.current_user_name` 是带点前缀的**自定义 GUC**（占位型配置参数），合法形态是先 `SET app.current_user_name = '...'` 或 `SELECT set_config('app.current_user_name', '...', true)` 赋值，再用 `current_setting('app.current_user_name')` 读取——这是多租户按用户名隔离的常见模式（由请求方先设参、策略按参过滤行）。
2. 但本应用**从未设置过该参数**：全仓库（src/、supabase/、dist/）对 `current_user_name`/`set_config` 零引用（仅 node_modules 文档示例里出现过 `current_setting` 字样）；连接用的是标准 supabase-js 客户端，无 `db-pre-request`、无预置 `SET`。全仓库也**无 Supabase Auth 调用**（无 `signInWithPassword`/`getSession`/`onAuthStateChange`），连接身份就是 anon。
3. 未定义的 GUC 走单参数 `current_setting()` 读取 → 抛 `unrecognized configuration parameter "app.current_user_name"`（SQLSTATE 42704）。
4. 双参数 `current_setting('app.current_user_name', true)`（missing_ok）不报错但返回 NULL，表达式退化为 `username = NULL`（永假）——**该写法在本应用的连接模型下永远无法正确工作**。真实样本就是 `sentences.allow_own_sentences`（§六），靠「RLS 未启用」才没出事。

## 四、影响面（不止导出）

导出链路（`SettingsPage` → `backupExportService.collectBackupData`）只读 `sentences` + `user_stats` 两张表：`sentences` 阶段正常拉完（877 行可见），进入 `user_stats` 首页即抛错 → `classifyError` 落入 UNKNOWN 分支 → 拼出的文案正是用户看到的 `导出失败：unrecognized configuration parameter "app.current_user_name"`（`backupExportService.ts:134`）。JSON/Excel 两个按钮共用此链路，均失败。

同族报错表的其他读写路径：

| 路径 | 位置 | 现状 |
|---|---|---|
| 云端统计拉取 `pullStats`（select user_stats） | `supabaseService.ts:1226` | 同样 42704；错误被捕获后仅返回 `获取云端统计失败：...`，不阻塞句子同步 |
| 云端统计推送 `pushStats`（upsert user_stats） | `supabaseService.ts:1195` | 同样 42704（桌面端为 downloadOnly，本就不触发写） |
| 听写记录插入/删除（dictation_records） | `supabaseService.ts:1344/1459` | 同样 42704 |

**`stats`、`settings` 两张表应用代码并未使用**（全仓库仅 `user_stats`/`dictation_records` 有 `from(...)` 调用）——它们是遗留表，但策略同样 42704，任何外部访问即报错，修复时应一并处理。

`sentences`、`daily_selections` 两张表正常，句子同步不受影响（`sentences` 的同族策略因 RLS 未启用而休眠，见 §六）。

## 五、顺带发现（与本错误无关）

`sync_signals`、`performance_metrics` 两张表不在 PostgREST 的 schema 缓存中（PGRST205「Could not find the table」）——要么已不存在，要么未对 anon 角色 GRANT。应用侧仍有对其 insert 的调用（`supabaseService.ts:1591`、`:615`），这些调用会以 PGRST205 失败（属另一待查项，本次未展开）。

另：42704 在 `classifyError` 中无专属分支，落入 UNKNOWN 且 `isRetryable(UNKNOWN)=true`，导出会先空等重试 2 次 × 2 秒才报错（`BACKUP_MAX_RETRIES`/`BACKUP_RETRY_DELAY`）——观察项，本次不改。

## 六、确认结果：`pg_policies` 取证（SQL Editor 截图，2027-01-02）

§六原「剩余一步」已完成。确认 SQL 在 Supabase SQL Editor 执行，① `pg_policies` 命中 **7 行**（下表）；② `pg_attrdef`（列 DEFAULT）与 ③ `pg_views`（视图）截图未见结果行，与此前行为证据（SELECT 期即报错、目标为表非视图）一致，备选假说正式排除。

| 表 | 策略名 | cmd | roles | 表达式（qual / with_check） | 后果 |
|---|---|---|---|---|---|
| `user_stats` | `Allow read own stats` | SELECT | {public} | qual: `user_name = current_setting('app.current_user_name'::text)` | **报 42704** |
| `user_stats` | `Allow upsert own stats` | INSERT | {public} | with_check: 同上 | **报 42704** |
| `user_stats` | `Allow update own stats` | UPDATE | {public} | qual: 同上 | **报 42704** |
| `stats` | `Allow access to own stats` | ALL | {anon} | `username = current_setting('app.current_user_name'::text)` | **报 42704** |
| `settings` | `Allow access to own settings` | ALL | {anon} | 同上 | **报 42704** |
| `dictation_records` | `Allow access to own dictation records` | ALL | {anon} | 同上 | **报 42704** |
| `sentences` | `allow_own_sentences` | ALL | {authenticated} | `username = current_setting('app.current_user_name'::text, **true**)` | **missing_ok 变体**；该表 RLS 未启用 → 策略休眠，不报错也不过滤（877 行实测可见） |

关键读法：

1. **6 条报错策略全是单参数 `current_setting`** → 必抛 42704，与探针逐表对上（`user_stats`×3 + `stats`/`settings`/`dictation_records` 各 1）。
2. **`sentences` 是 missing_ok 变体**——真实库里已存在的「方案 B 样本」：不报错，但表达式恒为 `username = NULL`（永假）。它没出事的唯一原因是该表 **RLS 未启用**（策略从未被求值；实测 anon 可见 877 行）。将来若有人启用 RLS，句子会**全表隐形**——建议顺手删掉（§七 第 3 步）。
3. **角色分布**：`user_stats` 挂 {public}（所有角色，含 anon，所以必命中）；`stats`/`settings`/`dictation_records` 挂 {anon}；`sentences` 挂 {authenticated}。本应用无 Supabase Auth、连接即 anon，前三组必然撞上。
4. 列名有两代：`user_stats` 用 `user_name`，其余用 `username`——说明这些策略分两次/两批加上，且都没验证过（GUC 从未赋值）。

## 七、修复方案（SQL 已定稿，未执行）

**关键前提：只 DROP 策略不够。** RLS 启用且一条策略都不剩 = 拒绝一切（SELECT 返 0 行、INSERT/UPDATE 报 RLS 拒绝）——那样导出会「成功但 user_stats 为空」，比现在更隐蔽。必须**同时关掉这 4 张表的 RLS**。本应用的用户隔离本就靠查询自带 `.eq('user_name'/'username', ...)` 过滤（无 Supabase Auth），与 RLS 无关；关 RLS 即恢复出错前的行为。

```sql
-- 1) 删除 6 条引用未赋值 GUC 的报错策略
DROP POLICY IF EXISTS "Allow read own stats" ON public.user_stats;
DROP POLICY IF EXISTS "Allow upsert own stats" ON public.user_stats;
DROP POLICY IF EXISTS "Allow update own stats" ON public.user_stats;
DROP POLICY IF EXISTS "Allow access to own stats" ON public.stats;
DROP POLICY IF EXISTS "Allow access to own settings" ON public.settings;
DROP POLICY IF EXISTS "Allow access to own dictation records" ON public.dictation_records;

-- 2) 关闭 4 张表的 RLS（关键，缺一不可）
ALTER TABLE public.user_stats DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.stats DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.settings DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.dictation_records DISABLE ROW LEVEL SECURITY;

-- 3)（推荐顺手）删除 sentences 上的休眠同族策略，防止将来启用 RLS 时全表隐形
DROP POLICY IF EXISTS "allow_own_sentences" ON public.sentences;
```

执行后验证（同在 SQL Editor 跑）：

```sql
SELECT count(*) FROM pg_policies
WHERE qual ILIKE '%current_user_name%' OR with_check ILIKE '%current_user_name%';
-- 预期：0
```

然后在应用里点一次「导出 JSON」应成功，`pullStats`/听写记录也应恢复。以上 SQL 需以表属主（postgres）身份在 SQL Editor 执行——anon 公钥无 DDL 权限。

备选方案维持不推荐：

| 选项 | 做法 | 评估 |
|---|---|---|
| B. 策略改 missing_ok | `current_setting('app.current_user_name', true)` | 真实样本就是 `sentences` 那条：不报错但恒假，RLS 一旦启用全表隐形。**已被库里现成反例证伪** |
| C. 应用端补设参 | 每请求前 `set_config(...)`（RPC 或 `db-pre-request`） | 改动最大（数据库函数 + 前端调用链），且与现有「查询自带过滤」重复；只有真想启用 GUC 隔离时才值得 |

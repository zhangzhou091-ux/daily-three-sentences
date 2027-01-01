-- ============================================================================
-- Supabase 用量查询（纯只读）
--
-- 用法：Supabase 控制台 → SQL Editor → 逐段粘贴运行
--
-- 说明：以下全部是估算值或当前快照，不是计费数据。计费口径以控制台
--      Dashboard → Usage 为准。Egress（出站流量）无法用 SQL 查到。
-- ============================================================================


-- ----------------------------------------------------------------------------
-- ① 数据库总体积（免费版计费配额 500 MB）
-- ----------------------------------------------------------------------------
SELECT pg_size_pretty(pg_database_size(current_database())) AS database_size,
       round(pg_database_size(current_database()) / 1048576.0, 2) AS database_mb,
       round(pg_database_size(current_database()) / 1048576.0 / 500 * 100, 1) AS pct_of_free_500mb;


-- ----------------------------------------------------------------------------
-- ② public 模式下各表体积（表本体 + 索引），按体积降序
--    n_live_tup 是统计估计值，不是精确行数；精确行数用 count(*)
-- ----------------------------------------------------------------------------
SELECT relname                                                   AS table_name,
       n_live_tup                                                AS approx_rows,
       pg_size_pretty(pg_relation_size(relid))                   AS table_only,
       pg_size_pretty(pg_indexes_size(relid))                    AS indexes,
       pg_size_pretty(pg_total_relation_size(relid))             AS total,
       round(pg_total_relation_size(relid) / 1048576.0, 2)       AS total_mb
FROM pg_stat_user_tables
WHERE schemaname = 'public'
ORDER BY pg_total_relation_size(relid) DESC;


-- ----------------------------------------------------------------------------
-- ③ 精确行数（对 2000 条规模很快；表很大时改用 ② 的估计值）
-- ----------------------------------------------------------------------------
SELECT 'sentences' AS table_name, count(*) AS exact_rows FROM public.sentences
UNION ALL SELECT 'user_stats',        count(*) FROM public.user_stats
UNION ALL SELECT 'dictation_records', count(*) FROM public.dictation_records
UNION ALL SELECT 'daily_selections',  count(*) FROM public.daily_selections
UNION ALL SELECT 'sync_signals',      count(*) FROM public.sync_signals
UNION ALL SELECT 'performance_metrics', count(*) FROM public.performance_metrics;


-- ----------------------------------------------------------------------------
-- ④ Storage 用量（免费版配额 1 GB）
--    重点看 tts-audio-cache —— TTS 音频是最可能吃满 1 GB 的部分
-- ----------------------------------------------------------------------------
SELECT bucket_id,
       count(*)                                                        AS files,
       pg_size_pretty(sum(coalesce((metadata ->> 'size')::bigint, 0))) AS total_size,
       round(sum(coalesce((metadata ->> 'size')::bigint, 0)) / 1048576.0, 2) AS total_mb,
       round(sum(coalesce((metadata ->> 'size')::bigint, 0)) / 1048576.0 / 1024 * 100, 2) AS pct_of_free_1gb
FROM storage.objects
GROUP BY bucket_id
ORDER BY sum(coalesce((metadata ->> 'size')::bigint, 0)) DESC;


-- ----------------------------------------------------------------------------
-- ⑤ Storage 按前缀拆分（看 elevenlabs/ elevenlabs/v2/ minimax/ 各占多少）
-- ----------------------------------------------------------------------------
SELECT bucket_id,
       split_part(name, '/', 1)                                        AS top_prefix,
       count(*)                                                        AS files,
       pg_size_pretty(sum(coalesce((metadata ->> 'size')::bigint, 0))) AS total_size,
       round(sum(coalesce((metadata ->> 'size')::bigint, 0)) / 1048576.0, 2) AS total_mb
FROM storage.objects
GROUP BY bucket_id, split_part(name, '/', 1)
ORDER BY sum(coalesce((metadata ->> 'size')::bigint, 0)) DESC;


-- ----------------------------------------------------------------------------
-- ⑥ 最老的 20 个音频文件（清理时优先看这些）
-- ----------------------------------------------------------------------------
SELECT bucket_id,
       name,
       pg_size_pretty(coalesce((metadata ->> 'size')::bigint, 0)) AS size,
       created_at
FROM storage.objects
ORDER BY created_at ASC
LIMIT 20;


-- ----------------------------------------------------------------------------
-- ⑦ 活跃连接（免费版有连接数上限；同步并发过高时值得关注）
-- ----------------------------------------------------------------------------
SELECT state,
       count(*) AS connections
FROM pg_stat_activity
WHERE datname = current_database()
GROUP BY state
ORDER BY count(*) DESC;


-- ----------------------------------------------------------------------------
-- ⑧ 数据库年龄与上次统计更新（判断统计值是否可信）
-- ----------------------------------------------------------------------------
SELECT datname,
       pg_size_pretty(pg_database_size(datname)) AS size,
       (SELECT max(last_analyze) FROM pg_stat_user_tables) AS last_analyze
FROM pg_database
WHERE datname = current_database();

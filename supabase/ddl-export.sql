-- ============================================================================
-- DDL 结构导出脚本（零依赖，无需 pg_dump / Supabase CLI）
--
-- 用法：Supabase 控制台 → SQL Editor → 粘贴全文 → Run
--      → 复制结果单元格的全部文本 → 交给助手整理为 supabase/schema.sql
--
-- 原理：从 pg_catalog 读取真实元数据，拼接成可重放的 CREATE/ALTER 语句。
--      输出 = 数据库里实际存在的结构，不依赖 TS 接口是否同步。
--
-- 注意：纯只读查询，不修改任何数据或结构。
-- ============================================================================

WITH
-- 目标表：public 下的普通表与分区表
tbl AS (
  SELECT c.oid, c.relname, c.relrowsecurity
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
),

-- ⓪ 序列（serial 列的 DEFAULT nextval() 依赖它，必须先于表创建）
--    排除 identity 列自带的序列——那些由 GENERATED ... AS IDENTITY 自动创建。
seqs AS (
  SELECT format(
           'CREATE SEQUENCE public.%I AS %s START WITH %s INCREMENT BY %s MINVALUE %s MAXVALUE %s CACHE %s%s;%s',
           c.relname,
           pg_catalog.format_type(s.seqtypid, NULL),
           s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache,
           CASE WHEN s.seqcycle THEN ' CYCLE' ELSE ' NO CYCLE' END,
           CASE WHEN dep.refobjid IS NOT NULL
                THEN format(' ALTER SEQUENCE public.%I OWNED BY %I.%I;',
                            c.relname, dep.refschema, dep.refcol)
                ELSE '' END
         ) AS ddl,
         c.relname
  FROM pg_sequence s
  JOIN pg_class c ON c.oid = s.seqrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN LATERAL (
    SELECT refobjid,
           (SELECT n2.nspname FROM pg_class c2
            JOIN pg_namespace n2 ON n2.oid = c2.relnamespace
            WHERE c2.oid = d.refobjid) AS refschema,
           (SELECT attname FROM pg_attribute
            WHERE attrelid = d.refobjid AND attnum = d.refobjsubid) AS refcol
    FROM pg_depend d
    WHERE d.objid = c.oid AND d.deptype = 'a' AND d.refobjsubid > 0
    LIMIT 1
  ) dep ON true
  WHERE n.nspname = 'public'
    AND NOT EXISTS (
      SELECT 1 FROM pg_depend d2
      WHERE d2.objid = c.oid AND d2.deptype = 'i'
    )
),

-- ① 列定义（含真实类型、NOT NULL、默认值、identity / 生成列）
coldefs AS (
  SELECT t.relname,
         string_agg(
           format('%I %s%s%s',
             a.attname,
             pg_catalog.format_type(a.atttypid, a.atttypmod),
             CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END,
             CASE
               WHEN a.attgenerated = 's'
                 THEN ' GENERATED ALWAYS AS (' || pg_get_expr(ad.adbin, ad.adrelid) || ') STORED'
               WHEN a.attidentity IN ('a', 'd')
                 THEN ' GENERATED ' || CASE a.attidentity WHEN 'a' THEN 'ALWAYS' ELSE 'BY DEFAULT' END || ' AS IDENTITY'
               WHEN a.atthasdef AND ad.adbin IS NOT NULL
                 THEN ' DEFAULT ' || pg_get_expr(ad.adbin, ad.adrelid)
               ELSE ''
             END
           ),
           E',\n  ' ORDER BY a.attnum
         ) AS body
  FROM tbl t
  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
  GROUP BY t.relname
),

-- ② 主键 / 唯一 / 检查 / 外键 / 排他约束
--    onConflict 依赖的正是这里：sentences.id、user_stats.user_name、
--    daily_selections(user_name, date)。缺任何一个，upsert 会直接报错。
constraints AS (
  SELECT format('ALTER TABLE public.%I ADD CONSTRAINT %I %s;',
           t.relname, con.conname, pg_get_constraintdef(con.oid)) AS ddl,
         t.relname,
         con.conname
  FROM pg_constraint con
  JOIN tbl t ON t.oid = con.conrelid
  WHERE con.contype IN ('p', 'u', 'c', 'f', 'x')
),

-- ③ 独立索引（排除约束自带的同名索引，避免重复创建）
indexes AS (
  SELECT i.indexdef || ';' AS ddl, i.tablename, i.indexname
  FROM pg_indexes i
  WHERE i.schemaname = 'public'
    AND NOT EXISTS (
      SELECT 1 FROM pg_constraint con
      JOIN tbl t ON t.oid = con.conrelid
      WHERE con.conname = i.indexname
    )
),

-- ④ RLS 开关状态
rls AS (
  SELECT format('ALTER TABLE public.%I %s ROW LEVEL SECURITY;',
           relname, CASE WHEN relrowsecurity THEN 'ENABLE' ELSE 'DISABLE' END) AS ddl,
         relname
  FROM tbl
),

-- ⑤ RLS 策略（public + storage）
policies AS (
  SELECT format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s USING (%s)%s;',
           p.policyname, p.schemaname, p.tablename,
           p.permissive, p.cmd, array_to_string(p.roles, ', '),
           COALESCE(p.qual, 'true'),
           CASE WHEN p.with_check IS NOT NULL
                THEN ' WITH CHECK (' || p.with_check || ')'
                ELSE '' END) AS ddl,
         p.schemaname, p.tablename, p.policyname
  FROM pg_policies p
  WHERE p.schemaname IN ('public', 'storage')
),

-- ⑥ 角色授权（anon / authenticated / service_role）
--    前端只用 anon key，漏掉 GRANT 会直接读不到数据。
grants AS (
  SELECT format('GRANT %s ON TABLE %I.%I TO %I;',
           string_agg(g.privilege_type, ', ' ORDER BY g.privilege_type),
           g.table_schema, g.table_name, g.grantee) AS ddl,
         g.table_schema, g.table_name, g.grantee
  FROM information_schema.role_table_grants g
  WHERE g.table_schema IN ('public', 'storage')
    AND g.grantee IN ('anon', 'authenticated', 'service_role')
  GROUP BY g.table_schema, g.table_name, g.grantee
),

-- ⑦ 函数 / RPC（项目用到 array_append_consumed_by）
funcs AS (
  SELECT pg_get_functiondef(p.oid) || ';' AS ddl, p.proname
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prokind = 'f'
),

-- ⑧ Storage 桶配置（tts-audio-cache 的公开读属性是桶级设置，DDL 里没有）
buckets AS (
  SELECT format('INSERT INTO storage.buckets (id, name, public) VALUES (%L, %L, %L) ON CONFLICT (id) DO NOTHING;',
           id, name, public) AS ddl,
         id
  FROM storage.buckets
),

all_ddl AS (
  SELECT 0 AS section, relname AS k1, '' AS k2, ddl FROM seqs
  UNION ALL
  SELECT 1, relname, '', format('CREATE TABLE public.%I (\n  %s\n);', relname, body) FROM coldefs
  UNION ALL
  SELECT 2, relname, conname, ddl FROM constraints
  UNION ALL
  SELECT 3, tablename, indexname, ddl FROM indexes
  UNION ALL
  SELECT 4, relname, '', ddl FROM rls
  UNION ALL
  SELECT 5, schemaname || '.' || tablename, policyname, ddl FROM policies
  UNION ALL
  SELECT 6, table_schema || '.' || table_name, grantee, ddl FROM grants
  UNION ALL
  SELECT 7, proname, '', ddl FROM funcs
  UNION ALL
  SELECT 8, id, '', ddl FROM buckets
),

labeled AS (
  SELECT d.section, d.k1, d.k2, d.ddl,
         CASE d.section
           WHEN 0 THEN '0. 序列 SEQUENCE'
           WHEN 1 THEN '1. 表结构 CREATE TABLE'
           WHEN 2 THEN '2. 约束 PRIMARY KEY / UNIQUE / CHECK / FOREIGN KEY（onConflict 依赖）'
           WHEN 3 THEN '3. 独立索引'
           WHEN 4 THEN '4. 行级安全 RLS 开关'
           WHEN 5 THEN '5. RLS 策略'
           WHEN 6 THEN '6. 角色授权 GRANT'
           WHEN 7 THEN '7. 函数 / RPC'
           WHEN 8 THEN '8. Storage 桶'
         END AS section_name
  FROM all_ddl d
),

grouped AS (
  SELECT section,
         format('-- ===== %s =====%s',
                section_name,
                E'\n' || string_agg(ddl, E'\n' ORDER BY k1, k2)) AS section_ddl
  FROM labeled
  GROUP BY section, section_name
)

SELECT string_agg(section_ddl, E'\n\n' ORDER BY section) AS "把下面全部内容复制给助手"
FROM grouped;


-- ============================================================================
-- 校验查询（可选）：单独跑，用来核对导出是否完整
-- ============================================================================
-- 列清单：
-- SELECT table_name, column_name, data_type, is_nullable, column_default
-- FROM information_schema.columns
-- WHERE table_schema = 'public'
-- ORDER BY table_name, ordinal_position;
--
-- 表与行数：
-- SELECT relname AS table_name, n_live_tup AS approx_rows
-- FROM pg_stat_user_tables
-- WHERE schemaname = 'public'
-- ORDER BY relname;

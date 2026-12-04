-- 安全自查（只读，不改任何东西）。在 Supabase SQL Editor 运行，看结果。

-- 1) 每张表有没有开 RLS。rls_on = false 的表，任何拿到 publishable key 的人都能随意读写。
select c.relname as table_name, c.relrowsecurity as rls_on
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by 1;

-- 2) 所有策略。重点看：
--    leads（询盘表）：anon 只能 INSERT，绝不能有 anon 的 SELECT —— 否则客户姓名、电话、邮箱可被任何人导出。
--    网站内容 / 设置类表：anon 只能 SELECT，写入只能给 authenticated（后台管理员）。
--    translations：执行 supabase_translations_lockdown.sql 后，anon 只剩 SELECT（Public read translations）。
select tablename, policyname, cmd, roles, qual as using_expr, with_check
from pg_policies
where schemaname = 'public'
order by tablename, cmd, policyname;

-- 3) 表级权限（RLS 关着时这一项决定一切）
select table_name, grantee, string_agg(privilege_type, ', ' order by privilege_type) as privileges
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated')
group by table_name, grantee
order by table_name, grantee;

-- 4) 后台账号。本项目的写权限策略是 auth.role() = 'authenticated'，
--    也就是“任何登录用户都是管理员”。这里列出的每个账号都能修改整个网站内容。
--    出现不认识的账号就删除；并在 Dashboard → Authentication → Sign In / Providers
--    关闭 “Allow new users to sign up”，否则任何人都能用公开的 publishable key 自己注册。
select id, email, created_at, last_sign_in_at
from auth.users
order by created_at;

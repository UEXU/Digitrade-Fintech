-- Lock down the translations cache (run once in Supabase SQL Editor; safe to re-run).
--
-- Before: any anonymous visitor could INSERT rows, i.e. write arbitrary "English"
-- text that the site would then display. Translations are now produced and
-- written only by the `translate` Edge Function using the project's secret key.
-- Visitors keep read access; the existing admin UPDATE/DELETE policies stay.

alter table public.translations enable row level security;

drop policy if exists "Public insert translations" on public.translations;

-- Remove any other INSERT / ALL policy that may have been added by hand.
do $$
declare p record;
begin
  for p in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'translations' and cmd in ('INSERT', 'ALL')
  loop
    execute format('drop policy %I on public.translations', p.policyname);
  end loop;
end $$;

-- Make sure public read is still there.
drop policy if exists "Public read translations" on public.translations;
create policy "Public read translations" on public.translations for select using (true);

-- Belt and braces: anon has no write privileges on this table at all.
revoke insert, update, delete, truncate on public.translations from anon;

-- Optional: until now anyone could insert rows. If you suspect tampering,
-- clear the cache and let the Edge Function / warmup script rebuild it:
-- truncate table public.translations;

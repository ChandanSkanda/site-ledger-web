-- Read-only database user for the "Ask AI" assistant (api/agent.js).
--
-- The assistant connects as this user, which can only READ three tables:
-- kv_store (your app data), project_members (to check who belongs to a
-- project and their role) and projects (name/place). It cannot insert,
-- update or delete anything, and it can't see the audit log, profiles
-- (emails) or Supabase's auth tables.
--
-- HOW TO RUN
-- 1. Make up a long random password (e.g. from a password manager) and
--    put it below in place of CHANGE_ME_TO_A_LONG_RANDOM_PASSWORD.
-- 2. Supabase → SQL Editor → New query → paste this whole file → Run.
--    (Safe to run again; it won't duplicate anything.)
-- 3. Supabase → Project Settings → Database → Connection string →
--    "Transaction pooler". Copy it, then change the user name part to
--    ledger_agent.<your-project-ref> and the password to the one above:
--      postgresql://ledger_agent.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres
-- 4. Vercel → Settings → Environment Variables → add AGENT_DATABASE_URL
--    with that string (NOT prefixed with VITE_, so it never reaches the
--    browser). Redeploy.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'ledger_agent') then
    create role ledger_agent login password 'CHANGE_ME_TO_A_LONG_RANDOM_PASSWORD';
  end if;
end $$;

-- To change the password later:
--   alter role ledger_agent password 'new-password';

-- No special powers.
alter role ledger_agent nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
-- Every session starts read-only, and no query may run longer than 5s.
alter role ledger_agent set default_transaction_read_only = on;
alter role ledger_agent set statement_timeout = '5s';

-- Start from nothing, then grant only what's needed.
revoke all on all tables in schema public from ledger_agent;
revoke all on all sequences in schema public from ledger_agent;
grant usage on schema public to ledger_agent;
grant select on public.kv_store, public.project_members, public.projects to ledger_agent;

-- Row Level Security: the app's policies are written for signed-in users
-- (auth.uid()), which this server user isn't. These SELECT-only policies
-- let it read; the server code always filters by the project the signed-in
-- person belongs to.
drop policy if exists "ledger_agent: read kv_store" on public.kv_store;
create policy "ledger_agent: read kv_store" on public.kv_store for select to ledger_agent using (true);

drop policy if exists "ledger_agent: read project_members" on public.project_members;
create policy "ledger_agent: read project_members" on public.project_members for select to ledger_agent using (true);

drop policy if exists "ledger_agent: read projects" on public.projects;
create policy "ledger_agent: read projects" on public.projects for select to ledger_agent using (true);

-- Hide the invite code column even from this read-only user.
revoke select on public.projects from ledger_agent;
grant select (id, name, place, type, created_at) on public.projects to ledger_agent;

-- CHECK: in the app, open "Ask AI" (as an owner) → "Run safety check".
-- It connects as ledger_agent, tries to write, and shows that the write is
-- refused and which permissions the user has.

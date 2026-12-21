-- Local stand-in for the bits of Supabase the PRD 43 s1a migration touches,
-- so its negative suite can run on a bare Postgres 16. NOT a migration.
-- Mirrors Supabase's auth.uid()/auth.jwt() (read from request.jwt.claims)
-- and the shapes of auth.sessions and public.profiles that matter here.
create extension if not exists pgcrypto;
create schema if not exists extensions;
-- Roles are cluster-wide, so tolerate a second run in a fresh database.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then create role supabase_auth_admin nologin; end if;
end $$;
create schema auth;
grant usage on schema auth to authenticated, anon;

create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
grant execute on function auth.jwt(), auth.uid() to authenticated, anon;

create table auth.users (id uuid primary key, email text);
create table auth.sessions (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  oauth_client_id uuid,
  not_after timestamptz
);

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  full_name text,
  role text not null default 'member',
  deactivated_at timestamptz
);
alter table public.profiles enable row level security;
create policy "profiles: read" on public.profiles for select to authenticated using (true);
grant select on public.profiles to authenticated;

create function public.is_active() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and deactivated_at is null) $$;
create function public.is_admin() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin' and deactivated_at is null) $$;
grant execute on function public.is_active(), public.is_admin() to authenticated;
grant usage on schema public to authenticated, anon;

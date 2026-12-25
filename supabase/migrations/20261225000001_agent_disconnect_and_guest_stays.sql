-- Family Trust Portal: Disconnect everywhere, and stays a guest is on (PRD 43 s1b)
--
-- 1. A disconnected agent is refused everywhere, not only at /api/mcp. An
--    agent's token (one carrying `client_id`) counts as active only while the
--    session it was issued for still exists. is_active() is in a restrictive
--    policy on every member table and on every storage bucket, so changing it
--    there covers all of them at once.
-- 2. A guest reads the booking their property grant was made for.
--
-- Browser sessions carry no `client_id`: for them every function below answers
-- exactly as it did. The app that was live before this migration keeps working
-- after it, so apply it ahead of the deploy.
-- Verification: supabase/tests/prd43-s1b.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. Disconnect takes effect everywhere
-- ============================================================================

-- Does the caller's token still stand? A token with no `client_id` (a browser
-- session) or no token at all: yes, there is nothing to check. An agent's
-- token: only while its session exists for this member and this same OAuth
-- client, and hasn't passed not_after. A malformed claim is a no.
--
-- Reads only the caller's JWT and auth.sessions. It must never call
-- is_active(), is_admin() or anything else that calls it back.
create or replace function public.agent_session_ok()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_claims jsonb := coalesce((select auth.jwt()), '{}'::jsonb);
  v_session uuid;
  v_client uuid;
begin
  if coalesce(v_claims ->> 'client_id', '') = '' then
    return true;
  end if;
  begin
    v_session := (v_claims ->> 'session_id')::uuid;
    v_client := (v_claims ->> 'client_id')::uuid;
  exception when others then
    return false;
  end;

  return exists (
    select 1
      from auth.sessions s
     where s.id = v_session
       and s.user_id = (select auth.uid())
       and s.oauth_client_id = v_client
       and (s.not_after is null or s.not_after > now())
  );
end;
$$;

revoke all on function public.agent_session_ok() from public, anon;
grant execute on function public.agent_session_ok() to authenticated;

-- As in 20260702000002, plus the session check. CASE, so the check runs only
-- for an active profile. Same signature, so every policy picks it up.
create or replace function public.is_active()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when exists (
      select 1
        from public.profiles
       where id = (select auth.uid())
         and deactivated_at is null
    ) then public.agent_session_ok()
    else false
  end;
$$;

-- The same for is_admin(), which some functions use on its own.
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when exists (
      select 1
        from public.profiles
       where id = (select auth.uid())
         and role = 'admin'
         and deactivated_at is null
    ) then public.agent_session_ok()
    else false
  end;
$$;

-- /api/mcp's own check: an agent's token, and still good. As in
-- 20261213000001; the session part now lives in agent_session_ok().
create or replace function public.agent_token_live()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select auth.jwt()) ->> 'client_id', '') <> ''
     and public.is_active();
$$;

-- Who may call them is unchanged; restated so this file stands on its own.
revoke all on function
  public.is_active(), public.is_admin(), public.agent_token_live()
from public, anon;
grant execute on function
  public.is_active(), public.is_admin(), public.agent_token_live()
to authenticated;

-- The "active only" policies from before 20261223000001 call is_active() bare,
-- which Postgres runs once per row. Written as a subselect, as the newer ones
-- are, it runs once per statement. The rule itself is unchanged.
do $$
declare
  p record;
begin
  for p in
    select tablename, policyname
      from pg_catalog.pg_policies
     where schemaname = 'public'
       and permissive = 'RESTRICTIVE'
       and cmd = 'ALL'
       and roles = '{authenticated}'
       and qual in ('is_active()', 'public.is_active()')
       and with_check in ('is_active()', 'public.is_active()')
  loop
    execute format(
      'alter policy %I on public.%I using ((select public.is_active())) with check ((select public.is_active()))',
      p.policyname, p.tablename
    );
  end loop;
end;
$$;

-- ============================================================================
-- 2. Stays a guest is on
--    A guest reads bookings they requested, and the booking their own current
--    grant was made for (property_guests.booking_id), at that same property.
--    Members and admins read every booking, as before.
-- ============================================================================
drop policy if exists "bookings: authenticated read" on public.bookings;
create policy "bookings: authenticated read"
  on public.bookings for select
  to authenticated
  using (
    not (select public.is_guest())
    or requested_by = (select auth.uid())
    or exists (
      select 1
        from public.property_guests g
       where g.booking_id = bookings.id
         and g.property_id = bookings.property_id
         and g.profile_id = (select auth.uid())
         and (g.expires_at is null or g.expires_at > now())
    )
  );

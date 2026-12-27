-- Family Trust Portal: agents change things only through the connector
-- (PRD 43 s2c)
--
-- The rule: an agent's token (one carrying `client_id`) reads what its person
-- can read, and changes things only through the connector's own functions.
-- Browser sessions carry no `client_id` and are unaffected.
--
-- 20261227000001 set the rule for bookings and history. This sets it for
-- everything else a signed-in person can change:
-- 1. every other table in `public` that takes a person's changes;
-- 2. files, in every storage bucket;
-- 3. the functions that end sessions or reset sign-in.
--
-- What an agent's token may still write, and why:
--   * agent_tool_calls: its own activity log, one row per call, for itself
--     only (20261213000001, 20261227000001).
--   * agent_booking() and agent_claim_emails(): the connector's functions
--     (20261227000001). They follow the person's own permissions.
-- What needs nothing here, because it already refuses a token with `client_id`:
--   * the trust tables and bucket (20261221000001);
--   * My Finances, its bucket and functions, recovery codes and the admin
--     sign-in reset, which need is_strong_session();
--   * calendar links and save_booking(), which check for it themselves;
--   * place_self_in_tree() runs as its caller, so section 1 covers it.
--
-- A new table or function has to follow the rule too. The suite below fails
-- when one doesn't and isn't on its short list of exceptions.
--
-- The app that was live before this migration keeps working after it, and so
-- does the one that follows, in either order.
-- Verification: supabase/tests/prd43-s2c.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. Tables
--    Restrictive, so AND-ed with every other policy. Functions that run as
--    their owner aren't subject to them.
-- ============================================================================
do $$
declare
  t text;
begin
  foreach t in array array[
    'album_photos', 'albums', 'event_people', 'event_photos', 'events',
    'feedback', 'intake_documents', 'invitations', 'people', 'photo_people',
    'photo_subjects', 'photos', 'profiles', 'properties', 'property_admins',
    'property_contacts', 'property_guests', 'property_reminders',
    'property_video_uploads', 'property_videos', 'relationships', 'stories',
    'story_people'
  ] loop
    execute format('create policy "%1$s: agent tokens add nothing" on public.%1$I
      as restrictive for insert to authenticated
      with check ((select public.agent_client_id()) is null)', t);
    execute format('create policy "%1$s: agent tokens change nothing" on public.%1$I
      as restrictive for update to authenticated
      using ((select public.agent_client_id()) is null)
      with check ((select public.agent_client_id()) is null)', t);
    execute format('create policy "%1$s: agent tokens delete nothing" on public.%1$I
      as restrictive for delete to authenticated
      using ((select public.agent_client_id()) is null)', t);
  end loop;
end;
$$;

-- ============================================================================
-- 2. Files, in every bucket
--    Uploading is an insert; replacing and moving are updates.
-- ============================================================================
create policy "all buckets: agent tokens add nothing" on storage.objects
  as restrictive for insert to authenticated
  with check ((select public.agent_client_id()) is null);
create policy "all buckets: agent tokens change nothing" on storage.objects
  as restrictive for update to authenticated
  using ((select public.agent_client_id()) is null)
  with check ((select public.agent_client_id()) is null);
create policy "all buckets: agent tokens delete nothing" on storage.objects
  as restrictive for delete to authenticated
  using ((select public.agent_client_id()) is null);

-- ============================================================================
-- 3. Sessions and sign-in
--    These run as their owner, so they check for themselves. Each is as it was
--    apart from the first check.
-- ============================================================================

-- As in 20260702000002.
create or replace function public.revoke_user_sessions(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.agent_client_id() is not null then
    raise exception 'Available from your own sign-in only'
      using errcode = '42501';
  end if;
  if not public.is_admin() then
    raise exception 'Only admins can revoke sessions'
      using errcode = '42501';  -- insufficient_privilege
  end if;
  delete from auth.sessions where user_id = p_user_id;
end;
$$;

-- As in 20261129000002.
create or replace function public.redeem_recovery_code(p_code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_session uuid;
  v_hash text;
  v_id uuid;
  v_factors integer;
begin
  if public.agent_client_id() is not null then
    raise exception 'Available from your own sign-in only'
      using errcode = '42501';
  end if;
  if v_uid is null or not public.is_active() then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  if (select count(*)
        from public.security_events
       where user_id = v_uid
         and event = 'recovery_code_failed'
         and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'Too many attempts. Try again in an hour.'
      using errcode = '42501';
  end if;

  v_hash := encode(
    extensions.digest(
      upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')),
      'sha256'
    ),
    'hex'
  );

  update public.strong_session_recovery_codes
     set used_at = now()
   where id = (
           select id
             from public.strong_session_recovery_codes
            where user_id = v_uid
              and used_at is null
              and code_hash = v_hash
            limit 1
            for update
         )
  returning id into v_id;

  if v_id is null then
    insert into public.security_events (user_id, actor_id, event)
    values (v_uid, v_uid, 'recovery_code_failed');
    return false;
  end if;

  delete from auth.mfa_factors where user_id = v_uid;
  get diagnostics v_factors = row_count;

  -- The rest of the old sheet dies with the app it backed. Otherwise, if
  -- minting new codes failed during re-enrollment, anyone holding the old
  -- sheet plus the inbox could strip the NEW app later.
  delete from public.strong_session_recovery_codes where user_id = v_uid;

  begin
    v_session := nullif((select auth.jwt()) ->> 'session_id', '')::uuid;
  exception when others then
    v_session := null;
  end;
  delete from auth.sessions
   where user_id = v_uid
     and (v_session is null or id <> v_session);

  insert into public.security_events (user_id, actor_id, event, detail)
  values (v_uid, v_uid, 'recovery_reset',
          jsonb_build_object('factors_removed', v_factors));

  return true;
end;
$$;

-- Who may call them is unchanged; restated so this file stands on its own.
revoke all on function
  public.revoke_user_sessions(uuid), public.redeem_recovery_code(text)
from public, anon;
grant execute on function
  public.revoke_user_sessions(uuid), public.redeem_recovery_code(text)
to authenticated;

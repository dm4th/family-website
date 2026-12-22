-- Family Trust Portal: strong sign-in, follow-up to PRD 44
--
-- 1. Admin access is changed only from a strong session: giving or removing
--    the admin role, reactivating an administrator, deleting an administrator's
--    profile, and creating (or editing) an admin invitation. Same bar
--    admin_reset_strong_signin() already sets. A profile's id is fixed.
--    Member and guest changes, deactivating, and revoking an invitation are
--    unchanged.
-- 2. Passkeys count toward a strong session only from the moment the account's
--    authenticator app is confirmed. Confirming happens when the app's first
--    recovery codes are issued, which needs a code from the app; passkeys
--    added earlier are removed then and can be added again straight away.
--
-- An aal2 session (a code from the app) is strong exactly as before.
-- Safe to run on a live database: no session, factor or passkey is touched by
-- applying it.

set search_path = public, extensions;

-- ============================================================================
-- 1. Passkeys count from when the authenticator app was confirmed
-- ============================================================================
alter table public.security_events
  drop constraint security_events_event_check;
alter table public.security_events
  add constraint security_events_event_check check (event in (
    'admin_reset',
    'recovery_reset',
    'recovery_code_failed',
    'recovery_codes_generated',
    'authenticator_confirmed'   -- first codes issued for a new authenticator app
  ));

-- When the CALLER's current authenticator app was confirmed, or null. An event
-- from an earlier, since-removed app does not count: it must be no older than
-- the app itself. Definer because auth.mfa_factors is not readable by
-- `authenticated`; it answers only about auth.uid().
create or replace function public.passkey_trusted_since()
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select max(se.created_at)
    from public.security_events se
   where se.user_id = (select auth.uid())
     and se.event = 'authenticator_confirmed'
     and se.created_at >= (
       select min(f.created_at)
         from auth.mfa_factors f
        where f.user_id = (select auth.uid())
          and f.status::text = 'verified'
          and f.factor_type::text = 'totp'
     );
$$;

revoke all on function public.passkey_trusted_since() from public, anon;
grant execute on function public.passkey_trusted_since() to authenticated;

-- As in 20261129000002, except the passkey branch: the passkey sign-in itself
-- must be no older than the confirmation. `amr` timestamps survive refresh, so
-- an older session stays as it was. An entry with no timestamp does not count.
create or replace function public.is_strong_session()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  with claims as (
    select coalesce((select auth.jwt()), '{}'::jsonb) as j
  ),
  methods as (
    select case jsonb_typeof(e.value)
             when 'object' then e.value ->> 'method'
             when 'string' then e.value #>> '{}'
           end as method,
           case when jsonb_typeof(e.value) = 'object'
                 and jsonb_typeof(e.value -> 'timestamp') = 'number'
                then to_timestamp((e.value ->> 'timestamp')::double precision)
           end as signed_in_at
      from claims,
           lateral jsonb_array_elements(
             case when jsonb_typeof(claims.j -> 'amr') = 'array'
                  then claims.j -> 'amr'
                  else '[]'::jsonb
             end
           ) as e(value)
  )
  select coalesce(
    (select auth.uid()) is not null
    and claims.j ->> 'role' = 'authenticated'
    and coalesce(claims.j ->> 'is_anonymous', 'false') = 'false'
    and coalesce(claims.j ->> 'client_id', '') = ''
    and not exists (
      select 1 from methods
       where method = 'oauth_provider/authorization_code'
    )
    and (
      claims.j ->> 'aal' = 'aal2'
      or (
        exists (select 1 from methods where method = 'passkey')
        and exists (
          select 1 from methods
           where method = 'passkey'
             and signed_in_at >= (select public.passkey_trusted_since())
        )
      )
    )
    and jsonb_typeof(claims.j -> 'iat') = 'number'
    and not exists (
      select 1
        from public.security_events se
       where se.user_id = (select auth.uid())
         and se.event in ('admin_reset', 'recovery_reset')
         and se.created_at > to_timestamp((claims.j ->> 'iat')::double precision)
    ),
    false
  )
  from claims;
$$;

-- As in 20261129000002, plus the confirmation step.
create or replace function public.generate_recovery_codes()
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';  -- no I L O 0 1
  v_codes text[] := '{}';
  v_code text;
  v_bytes bytea;
  v_passkeys integer := 0;
begin
  if v_uid is null or not public.is_active() then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if not public.is_strong_session()
     or coalesce((select auth.jwt()) ->> 'aal', '') <> 'aal2' then
    raise exception 'Confirm a code from your authenticator app first'
      using errcode = '42501';
  end if;

  -- First codes for this authenticator app: confirm it. Passkeys start fresh,
  -- and only passkey sign-ins from here on count (passkey_trusted_since()).
  if public.has_verified_authenticator()
     and public.passkey_trusted_since() is null then
    if to_regclass('auth.webauthn_credentials') is not null then
      execute 'delete from auth.webauthn_credentials where user_id = $1'
        using v_uid;
      get diagnostics v_passkeys = row_count;
    end if;
    insert into public.security_events (user_id, actor_id, event, detail)
    values (v_uid, v_uid, 'authenticator_confirmed',
            jsonb_build_object('passkeys_removed', v_passkeys));
  end if;

  delete from public.strong_session_recovery_codes where user_id = v_uid;

  for i in 1..10 loop
    v_bytes := extensions.gen_random_bytes(10);
    v_code := '';
    for k in 0..9 loop
      -- 31 symbols; the slight modulo bias on a 256-value byte is immaterial
      -- at this length with rate-limited redemption.
      v_code := v_code
        || substr(v_alphabet, (get_byte(v_bytes, k) % 31) + 1, 1);
      if k = 4 then v_code := v_code || '-'; end if;
    end loop;
    v_codes := v_codes || v_code;
    insert into public.strong_session_recovery_codes (user_id, code_hash)
    values (
      v_uid,
      encode(extensions.digest(replace(v_code, '-', ''), 'sha256'), 'hex')
    );
  end loop;

  insert into public.security_events (user_id, actor_id, event)
  values (v_uid, v_uid, 'recovery_codes_generated');

  return v_codes;
end;
$$;

-- Accounts already set up: carry over the confirmation from their first codes,
-- but only where every passkey was added after it. Anyone else confirms by
-- making new recovery codes (until then a code from the app still works).
do $$
declare
  r record;
  v_older boolean;
begin
  for r in
    select f.user_id, min(se.created_at) as confirmed_at
      from (select user_id, min(created_at) as created_at
              from auth.mfa_factors
             where status::text = 'verified' and factor_type::text = 'totp'
             group by user_id) f
      join public.security_events se
        on se.user_id = f.user_id
       and se.event = 'recovery_codes_generated'
       and se.created_at >= f.created_at
     group by f.user_id
  loop
    v_older := false;
    if to_regclass('auth.webauthn_credentials') is not null then
      execute 'select exists (select 1 from auth.webauthn_credentials
                               where user_id = $1 and created_at < $2)'
        into v_older using r.user_id, r.confirmed_at;
    end if;
    if not v_older then
      insert into public.security_events (user_id, actor_id, event, detail, created_at)
      values (r.user_id, r.user_id, 'authenticator_confirmed',
              '{"carried_over": true}'::jsonb, r.confirmed_at);
    end if;
  end loop;
end;
$$;

-- ============================================================================
-- 2. Admin access changes need a strong session
-- ============================================================================
create or replace function public.guard_profile_privileged_columns()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- A profile belongs to one sign-in account for good. Nothing in the app
  -- changes the id, so no signed-in session may, however strong.
  if new.id is distinct from old.id and (select auth.uid()) is not null then
    raise exception 'A profile id cannot be changed' using errcode = '42501';
  end if;

  if not public.is_admin() then
    if new.role is distinct from old.role then
      raise exception 'Only admins can change role'
        using errcode = '42501';  -- insufficient_privilege
    end if;
    if new.deactivated_at is distinct from old.deactivated_at then
      raise exception 'Only admins can change deactivation status'
        using errcode = '42501';
    end if;
  elsif (
      (new.role is distinct from old.role and 'admin' in (new.role, old.role))
      or (new.role = 'admin'
          and old.deactivated_at is not null
          and new.deactivated_at is null)
    )
    and not public.is_strong_session() then
    raise exception 'Confirm it''s you first' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_profile_privileged_columns() from public;

-- Narrows "profiles: admin delete". A policy rather than a trigger, so deleting
-- the auth.users row still cascades (foreign-key actions are not subject to RLS).
create policy "profiles: delete admin needs strong session" on public.profiles
  as restrictive for delete to authenticated
  using (role <> 'admin' or (select public.is_strong_session()));

drop policy if exists "invitations: member insert own" on public.invitations;
create policy "invitations: member insert own"
  on public.invitations for insert
  to authenticated
  with check (
    not public.is_guest()
    and invited_by = (select auth.uid())
    and (
      role <> 'admin'
      or (public.is_admin() and (select public.is_strong_session()))
    )
  );

-- Any admin can still revoke an admin invitation from an ordinary session.
drop policy if exists "invitations: revoke own or admin" on public.invitations;
create policy "invitations: revoke own or admin"
  on public.invitations for update
  to authenticated
  using (public.is_admin() or invited_by = (select auth.uid()))
  with check (
    (public.is_admin() or invited_by = (select auth.uid()))
    and (
      role <> 'admin'
      or (
        public.is_admin()
        and (status = 'revoked' or (select public.is_strong_session()))
      )
    )
  );

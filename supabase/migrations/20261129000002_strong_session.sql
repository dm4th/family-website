-- Family Trust Portal — Strong Sign-In (PRD 44)
--
-- The site signs people in with emailed links, so a member's inbox is the key
-- to their account. The trust vault (40 s4), the finance vault (42) and the
-- agent connector's vault opt-ins (43) all need to know "did this person prove
-- it's them with something stronger than their inbox?". This migration is that
-- one shared answer. It changes NO existing policy: consumers apply
-- is_strong_session() in their own slices.
--
-- What it adds:
--
--   1. security_events — a small audit table for resets and recovery-code use.
--   2. is_strong_session() — THE predicate. Stable, security invoker.
--   3. Recovery codes — 10 one-time codes for a lost authenticator app
--      (table + generate / redeem / remaining RPCs).
--   4. Admin reset — a site admin clears a member's authenticator app and
--      passkeys when a device is lost. It only deletes: it grants the admin
--      nothing.
--
-- HOW a session becomes strong (decided by Dan on PR #69, 2026-11-29):
--   * Authenticator app (TOTP) verified -> JWT `aal` = 'aal2'. Strong on its
--     own.
--   * Passkey sign-in -> JWT `amr` contains method 'passkey' (`aal` stays
--     'aal1': Auth does not count a passkey as an AAL2 claim). Strong ONLY
--     when the account also has a verified authenticator app.
--   `amr` is rebuilt from auth.mfa_amr_claims on every token issue, so both
--   signals survive token refresh for the life of the session.
--
-- WHY a passkey alone is not enough: Supabase Auth lets an email-link (aal1)
-- session register a passkey on any account that has no verified MFA factor.
-- So on an app-less account, whoever controls the inbox can add their own
-- passkey. Once an authenticator app is verified, Auth demands aal2 to add a
-- factor, to add or remove a passkey, and to remove the app. The app is the
-- root of trust, which is why whoever enrolls the first app on an account
-- owns its strong status (enroll promptly).
--
-- WHY definer RPCs for the privileged writes: same reasoning as PRD 26's
-- revoke_user_sessions(). The app has no service-role key in its runtime, and
-- this is not the change to introduce one.

--
-- GRANTS: every function below is revoked from `public` AND `anon`. On this
-- project the default privileges grant EXECUTE on new public functions to
-- `anon` by name (pg_default_acl: anon=X/postgres), which a revoke from
-- `public` alone does not remove.

set search_path = public, extensions;

-- ============================================================================
-- 1. security_events: who reset what, and when.
--
--    Written only by the SECURITY DEFINER functions below (no insert policy,
--    and the write privileges are revoked). A member can read their own rows;
--    a site admin can read all. is_strong_session() reads the caller's own
--    rows through that select policy to invalidate tokens issued before a
--    reset.
-- ============================================================================
create table public.security_events (
  id uuid primary key default gen_random_uuid(),
  -- The account the event is about.
  user_id uuid not null references public.profiles (id) on delete cascade,
  -- Who did it. Null for self-service events after the actor is deleted.
  actor_id uuid references public.profiles (id) on delete set null,
  event text not null check (event in (
    'admin_reset',              -- an admin cleared this account's strong sign-in
    'recovery_reset',           -- the owner used a recovery code
    'recovery_code_failed',     -- a wrong recovery code was entered
    'recovery_codes_generated'  -- a fresh set of codes was issued
  )),
  -- Counts only (e.g. how many passkeys were removed). Never secrets.
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index security_events_user_created_idx
  on public.security_events (user_id, created_at desc);

alter table public.security_events enable row level security;

create policy "security_events: read own or admin" on public.security_events
  for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_admin()));

create policy "security_events: active only" on public.security_events
  as restrictive for all to authenticated
  using (public.is_active()) with check (public.is_active());

revoke all on public.security_events from anon, authenticated;
grant select on public.security_events to authenticated;

-- ============================================================================
-- 2a. has_verified_authenticator(): does the CALLER have a verified
--     authenticator app?
--
--     Security definer because auth.mfa_factors is not readable by
--     `authenticated`. It answers only about auth.uid(), takes no argument,
--     and returns a single boolean, so it leaks nothing about anyone else.
--     Stable, fixed search_path. An enrolled-but-unverified factor (someone
--     scanned the QR code and never confirmed a code) does not count.
-- ============================================================================
create or replace function public.has_verified_authenticator()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from auth.mfa_factors f
     where f.user_id = (select auth.uid())
       and f.status::text = 'verified'
       and f.factor_type::text = 'totp'
  );
$$;

revoke all on function public.has_verified_authenticator() from public, anon;
grant execute on function public.has_verified_authenticator() to authenticated;

-- ============================================================================
-- 2b. is_strong_session(): the single predicate every vault policy calls.
--
--    True only when ALL of these hold for the caller's JWT:
--      * it is an ordinary signed-in user token: role 'authenticated', not
--        anonymous, and NOT issued to an OAuth client. Supabase's OAuth 2.1
--        server (PRD 43) stamps `client_id` on every agent token and records
--        the method 'oauth_provider/authorization_code'; either one makes this
--        false, so an agent can never satisfy the helper by accident. Agents
--        reach a vault only through 43's explicit opt-ins.
--      * EITHER `aal` = 'aal2' (authenticator app verified in this session)
--        OR (`amr` holds a 'passkey' entry AND the account has a verified
--        authenticator app right now). `amr` is read in both shapes Auth can
--        emit: objects ({"method": "passkey", "timestamp": ...}) and bare
--        strings.
--      * the token was issued AFTER the account's last reset. A reset deletes
--        the sessions (no refresh), but an access token already in the wild
--        lives up to an hour; this closes that window immediately. A lost
--        device's token stops being strong the moment the admin clicks.
--
--    Security INVOKER: it reads the caller's own JWT, the caller's own
--    security_events rows (allowed by the select policy above), and the one
--    boolean from has_verified_authenticator(). Fail closed: any missing
--    claim yields false.
--
--    Use it in policies as `(select public.is_strong_session())` so Postgres
--    evaluates it once per statement.
-- ============================================================================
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
           end as method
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
        and (select public.has_verified_authenticator())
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

revoke all on function public.is_strong_session() from public, anon;
grant execute on function public.is_strong_session() to authenticated;

-- ============================================================================
-- 3. Recovery codes for the authenticator app.
--
--    Ten one-time codes, shown once at enrollment. Only SHA-256 hashes are
--    stored (the codes are 50 bits of randomness, and redemption is rate
--    limited, so a slow password hash buys nothing here).
--
--    What a code DOES: it removes the owner's authenticator-app factor so they
--    can set up a new one, and signs out their other sessions. It does not by
--    itself make the session strong. That keeps is_strong_session() a pure
--    statement about the JWT, and means a code is worth exactly "a second
--    factor for re-enrollment", nothing more.
--
--    No policies on the table: it is reachable only through the definer
--    functions below.
-- ============================================================================
create table public.strong_session_recovery_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  code_hash text not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index strong_session_recovery_codes_user_idx
  on public.strong_session_recovery_codes (user_id);

alter table public.strong_session_recovery_codes enable row level security;
revoke all on public.strong_session_recovery_codes from anon, authenticated;

-- Issue a fresh set of 10 codes, replacing any earlier set. Requires an
-- authenticator-verified session (aal2) that is still strong, so an
-- inbox-only session can never mint codes. Returns the plaintext ONCE.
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
begin
  if v_uid is null or not public.is_active() then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if not public.is_strong_session()
     or coalesce((select auth.jwt()) ->> 'aal', '') <> 'aal2' then
    raise exception 'Confirm a code from your authenticator app first'
      using errcode = '42501';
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

revoke all on function public.generate_recovery_codes() from public, anon;
grant execute on function public.generate_recovery_codes() to authenticated;

-- How many unused codes the caller has left.
create or replace function public.recovery_codes_remaining()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
    from public.strong_session_recovery_codes
   where user_id = (select auth.uid())
     and used_at is null;
$$;

revoke all on function public.recovery_codes_remaining() from public, anon;
grant execute on function public.recovery_codes_remaining() to authenticated;

-- Redeem one code. On a match: remove the caller's authenticator-app factors
-- and ALL of their recovery codes (the whole sheet, not just this one), sign
-- out their OTHER sessions, record the event, return true.
-- On a miss: record the failure and return false (returning rather than
-- raising, so the failure row commits). Five misses in an hour locks
-- redemption for the rest of that hour.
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

revoke all on function public.redeem_recovery_code(text) from public, anon;
grant execute on function public.redeem_recovery_code(text) to authenticated;

-- ============================================================================
-- 4. Admin reset (lost device).
--
--    Removes the target's authenticator-app factors, passkeys and recovery
--    codes, deletes their sessions so nothing can refresh, and records the
--    event (which also un-strongs any access token still in the wild, see
--    is_strong_session above). The member signs in again by email link and
--    enrolls afresh.
--
--    WHO may reset (enforced here, so the browser cannot go around it):
--      * an active site admin,
--      * whose OWN session is strong, and
--      * never on their own account.
--    Without the last two, an admin's inbox would be enough to take over the
--    admin's strong status: sign in by email link, reset yourself, then
--    enroll a fresh authenticator app on the now app-less account. Getting
--    yourself back in is what recovery codes are for; failing that, a SECOND
--    admin with a strong session does the reset.
--
--    It only deletes. Nothing here lets the admin read a vault or act as the
--    member: an admin still needs their OWN grants in each consumer's policy.
--
--    The return value carries who to notify, read from auth.users (the
--    address Auth actually signs in, which the member cannot edit, unlike
--    profiles.email): the member, and every OTHER active admin, so a reset of
--    an admin account is never seen only by that admin's inbox. Addresses are
--    returned to the caller only. They are NOT written to security_events.
--
--    Passkeys live in auth.webauthn_credentials. That table is reached through
--    dynamic SQL guarded by to_regclass so this migration applies cleanly on a
--    database whose Auth version predates passkeys.
-- ============================================================================
create or replace function public.admin_reset_strong_signin(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (select auth.uid());
  v_factors integer := 0;
  v_passkeys integer := 0;
  v_detail jsonb;
  v_member_email text;
  v_admin_emails text[];
begin
  if v_actor is null or not public.is_active() or not public.is_admin() then
    raise exception 'Admin only' using errcode = '42501';
  end if;
  if p_user_id = v_actor then
    raise exception 'You cannot reset your own sign-in security. Use a recovery code, or ask another administrator.'
      using errcode = '42501';
  end if;
  if not public.is_strong_session() then
    raise exception 'Confirm it''s you first' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id) then
    raise exception 'No such member' using errcode = 'P0002';
  end if;

  delete from auth.mfa_factors where user_id = p_user_id;
  get diagnostics v_factors = row_count;

  if to_regclass('auth.webauthn_credentials') is not null then
    execute 'delete from auth.webauthn_credentials where user_id = $1'
      using p_user_id;
    get diagnostics v_passkeys = row_count;
  end if;

  delete from public.strong_session_recovery_codes where user_id = p_user_id;
  delete from auth.sessions where user_id = p_user_id;

  v_detail := jsonb_build_object(
    'factors_removed', v_factors,
    'passkeys_removed', v_passkeys
  );
  insert into public.security_events (user_id, actor_id, event, detail)
  values (p_user_id, v_actor, 'admin_reset', v_detail);

  select u.email::text into v_member_email
    from auth.users u where u.id = p_user_id;

  select coalesce(array_agg(u.email::text order by u.email), '{}')
    into v_admin_emails
    from public.profiles p
    join auth.users u on u.id = p.id
   where p.role = 'admin'
     and p.deactivated_at is null
     and p.id not in (v_actor, p_user_id)
     and u.email is not null;

  return v_detail || jsonb_build_object(
    'member_email', v_member_email,
    'admin_emails', to_jsonb(v_admin_emails)
  );
end;
$$;

revoke all on function public.admin_reset_strong_signin(uuid) from public, anon;
grant execute on function public.admin_reset_strong_signin(uuid) to authenticated;

-- What each member has enrolled, for the admin roster (so the reset button
-- only appears where there is something to reset). Counts only.
create or replace function public.admin_strong_signin_status()
returns table (user_id uuid, has_authenticator boolean, passkey_count integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null or not public.is_active()
     or not public.is_admin() then
    raise exception 'Admin only' using errcode = '42501';
  end if;

  if to_regclass('auth.webauthn_credentials') is not null then
    return query execute $q$
      select p.id,
             exists (select 1 from auth.mfa_factors f
                      where f.user_id = p.id and f.status::text = 'verified'
                        and f.factor_type::text = 'totp'),
             (select count(*)::integer from auth.webauthn_credentials w
               where w.user_id = p.id)
        from public.profiles p
    $q$;
  else
    return query
      select p.id,
             exists (select 1 from auth.mfa_factors f
                      where f.user_id = p.id and f.status::text = 'verified'
                        and f.factor_type::text = 'totp'),
             0
        from public.profiles p;
  end if;
end;
$$;

revoke all on function public.admin_strong_signin_status() from public, anon;
grant execute on function public.admin_strong_signin_status() to authenticated;

-- PRD 44 follow-up: run as postgres on a SCRATCH database that has
-- 20261222000001_strong_session_followup.sql applied. Never on prod: it
-- commits fixtures (and removes them at the end).
--
-- Each check prints "ok" or "FAIL". The last line is the count of failures.
\set QUIET on
\pset tuples_only on
\pset format unaligned
set client_min_messages = notice;

create schema t44;
create table t44.fails (n int);
grant usage on schema t44 to authenticated;
grant all on t44.fails to authenticated;

create function t44.uid(n int) returns uuid language sql immutable as
  $$ select ('44220000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid $$;

-- A token: method is otp | totp | passkey, signed in `age` ago.
create function t44.token(n int, method text, age interval default '0') returns text
language sql volatile as $$
  select jsonb_build_object(
    'sub', t44.uid(n), 'role', 'authenticated',
    'aal', case method when 'totp' then 'aal2' else 'aal1' end,
    'iat', extract(epoch from clock_timestamp())::bigint + 5,
    'amr', jsonb_build_array(jsonb_build_object(
      'method', method,
      'timestamp', ceil(extract(epoch from clock_timestamp() - age))::bigint))
  )::text $$;

-- Run one statement as that token. Returns 'ok', the SQLSTATE, or for a query
-- its first column.
create function t44.run(tok text, stmt text) returns text
language plpgsql as $$
declare r text; n int;
begin
  perform set_config('request.jwt.claims', tok, true);
  set local role authenticated;
  begin
    if stmt ~* '^select' then execute stmt into r;
    else execute stmt; get diagnostics n = row_count;
      r := case when n > 0 then 'ok' else 'no rows' end;
    end if;
  exception when others then r := sqlstate; end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return r;
end $$;

create function t44.expect(what text, got text, want text) returns void
language plpgsql as $$
begin
  if got is distinct from want then insert into t44.fails values (1); end if;
  raise notice '% % (got %, want %)',
    case when got is not distinct from want then 'ok  ' else 'FAIL' end, what, got, want;
end $$;

-- 1 = admin, 2 = other admin, 3 = member, 4 = deactivated admin, 5 = deactivated
-- member, 6 = member who enrolls an app, 7 = guest
begin;
set local session_replication_role = replica;
insert into auth.users (id, email)
  select t44.uid(n), 'u' || n || '@t44.test' from generate_series(1, 7) n;
insert into public.profiles (id, email, full_name, role, deactivated_at)
  select t44.uid(n), 'u' || n || '@t44.test', 'U' || n,
         (array['admin','admin','member','admin','member','member','guest'])[n],
         case when n in (4, 5) then now() end
    from generate_series(1, 7) n;
commit;

\echo '--- roles'
do $$
declare
  weak text := t44.token(1, 'otp'); strong text := t44.token(1, 'totp');
  role_sql text := 'update public.profiles set role = %L where id = %L';
begin
  perform t44.expect('email-link admin cannot make an admin', t44.run(weak, format(role_sql, 'admin', t44.uid(3))), '42501');
  perform t44.expect('email-link admin cannot demote an admin', t44.run(weak, format(role_sql, 'member', t44.uid(2))), '42501');
  perform t44.expect('email-link admin cannot reactivate an admin', t44.run(weak, format('update public.profiles set deactivated_at = null where id = %L', t44.uid(4))), '42501');
  perform t44.expect('nor reactivate and promote in one step', t44.run(weak, format('update public.profiles set deactivated_at = null, role = ''admin'' where id = %L', t44.uid(5))), '42501');
  perform t44.expect('passkey with no app is not enough', t44.run(t44.token(1, 'passkey'), format(role_sql, 'admin', t44.uid(3))), '42501');
  perform t44.expect('email-link admin can still set member to guest', t44.run(weak, format(role_sql, 'guest', t44.uid(3))), 'ok');
  perform t44.expect('and back', t44.run(weak, format(role_sql, 'member', t44.uid(3))), 'ok');
  perform t44.expect('and reactivate a member', t44.run(weak, format('update public.profiles set deactivated_at = null where id = %L', t44.uid(5))), 'ok');
  perform t44.expect('and edit an admin''s other fields', t44.run(weak, format('update public.profiles set full_name = ''X'' where id = %L', t44.uid(2))), 'ok');
  perform t44.expect('and deactivate an admin', t44.run(weak, format('update public.profiles set deactivated_at = now() where id = %L', t44.uid(2))), 'ok');
  perform t44.expect('strong admin can reactivate an admin', t44.run(strong, format('update public.profiles set deactivated_at = null where id = %L', t44.uid(2))), 'ok');
  perform t44.expect('strong admin can make an admin', t44.run(strong, format(role_sql, 'admin', t44.uid(3))), 'ok');
  perform t44.expect('strong admin can demote an admin', t44.run(strong, format(role_sql, 'member', t44.uid(3))), 'ok');
  perform t44.expect('a strong MEMBER still cannot change roles', t44.run(t44.token(3, 'totp'), format(role_sql, 'admin', t44.uid(3))), '42501');
end $$;

\echo '--- profile id and deletion'
-- 9 = member, 10 = admin, 11 = member, 12 = admin: no linked records anywhere.
-- 20 and 21 have a sign-in account but no profile.
begin;
set local session_replication_role = replica;
insert into auth.users (id, email)
  select t44.uid(n), 'u' || n || '@t44.test' from unnest(array[9, 10, 11, 12, 20, 21]) n;
insert into public.profiles (id, email, full_name, role)
  select t44.uid(n), 'u' || n || '@t44.test', 'U' || n,
         case when n in (10, 12) then 'admin' else 'member' end
    from unnest(array[9, 10, 11, 12]) n;
commit;
do $$
declare
  weak text := t44.token(1, 'otp'); strong text := t44.token(1, 'totp');
  id_sql text := 'update public.profiles set id = %L where id = %L';
  del_sql text := 'delete from public.profiles where id = %L';
  n int;
begin
  perform t44.expect('email-link admin cannot change an admin''s id', t44.run(weak, format(id_sql, t44.uid(20), t44.uid(10))), '42501');
  perform t44.expect('nor a member''s', t44.run(weak, format(id_sql, t44.uid(21), t44.uid(9))), '42501');
  perform t44.expect('a strong admin cannot either', t44.run(strong, format(id_sql, t44.uid(20), t44.uid(10))), '42501');
  perform t44.expect('a member cannot change their own', t44.run(t44.token(9, 'otp'), format(id_sql, t44.uid(21), t44.uid(9))), '42501');
  perform t44.expect('email-link admin cannot delete an admin', t44.run(weak, format(del_sql, t44.uid(10))), 'no rows');
  perform t44.expect('email-link admin can still delete a member', t44.run(weak, format(del_sql, t44.uid(9))), 'ok');
  perform t44.expect('strong admin can delete an admin', t44.run(strong, format(del_sql, t44.uid(10))), 'ok');
  perform t44.expect('a strong member cannot delete anyone', t44.run(t44.token(3, 'totp'), format(del_sql, t44.uid(11))), 'no rows');
  delete from auth.users where id in (t44.uid(11), t44.uid(12));
  select count(*) into n from public.profiles where id in (t44.uid(11), t44.uid(12));
  perform t44.expect('deleting the sign-in account still removes the profile', n::text, '0');
end $$;

\echo '--- invitations'
do $$
declare
  weak text := t44.token(1, 'otp'); strong text := t44.token(1, 'totp');
  ins text := 'insert into public.invitations (email, role, invited_by, token) values (%L, %L, %L, gen_random_uuid())';
begin
  perform t44.expect('email-link admin cannot invite an admin', t44.run(weak, format(ins, 'a@t44.test', 'admin', t44.uid(1))), '42501');
  perform t44.expect('email-link admin can invite a member', t44.run(weak, format(ins, 'm@t44.test', 'member', t44.uid(1))), 'ok');
  perform t44.expect('but not turn it into an admin invite', t44.run(weak, 'update public.invitations set role = ''admin'' where email = ''m@t44.test'''), '42501');
  perform t44.expect('strong admin can invite an admin', t44.run(strong, format(ins, 'a@t44.test', 'admin', t44.uid(1))), 'ok');
  perform t44.expect('email-link admin cannot redirect it', t44.run(weak, 'update public.invitations set email = ''z@t44.test'' where email = ''a@t44.test'''), '42501');
  perform t44.expect('nor extend it', t44.run(weak, 'update public.invitations set expires_at = now() + interval ''1 year'' where email = ''a@t44.test'''), '42501');
  perform t44.expect('but can revoke it', t44.run(weak, 'update public.invitations set status = ''revoked'' where email = ''a@t44.test'''), 'ok');
  perform t44.expect('and not un-revoke it', t44.run(weak, 'update public.invitations set status = ''pending'' where email = ''a@t44.test'''), '42501');
  perform t44.expect('a member can invite a member', t44.run(t44.token(3, 'otp'), format(ins, 'm2@t44.test', 'member', t44.uid(3))), 'ok');
  perform t44.expect('a strong member cannot invite an admin', t44.run(t44.token(3, 'totp'), format(ins, 'a2@t44.test', 'admin', t44.uid(3))), '42501');
end $$;

\echo '--- an invited admin still joins'
do $$
begin
  perform t44.expect('strong admin invites', t44.run(t44.token(1, 'totp'), format('insert into public.invitations (email, role, invited_by, token) values (''u8@t44.test'', ''admin'', %L, gen_random_uuid())', t44.uid(1))), 'ok');
  insert into auth.users (id, email) values (t44.uid(8), 'u8@t44.test');
  perform t44.expect('first sign-in adopts the role', (select role from public.profiles where id = t44.uid(8)), 'admin');
end $$;

\echo '--- passkeys and the authenticator app'
insert into auth.webauthn_credentials (user_id, credential_id, public_key, created_at)
  values (t44.uid(6), 'early', 'k', now() - interval '1 day');
do $$
declare old_pk text := t44.token(6, 'passkey', '1 hour'); q text := 'select public.is_strong_session()';
begin
  perform t44.expect('passkey, no app', t44.run(old_pk, q), 'false');
  insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
    values (t44.uid(60), t44.uid(6), 'totp', 'unverified', now() - interval '10 min', now());
  update auth.mfa_factors set status = 'verified' where id = t44.uid(60);
  perform t44.expect('app verified, not confirmed: earlier passkey session', t44.run(old_pk, q), 'false');
  perform t44.expect('app verified, not confirmed: new passkey session', t44.run(t44.token(6, 'passkey'), q), 'false');
  perform t44.expect('a code from the app is strong straight away', t44.run(t44.token(6, 'totp'), q), 'true');
end $$;
do $$
begin
  perform t44.expect('an email-link session cannot confirm the app', t44.run(t44.token(6, 'otp'), 'select public.generate_recovery_codes()'), '42501');
  perform t44.expect('nor can a passkey session', t44.run(t44.token(6, 'passkey'), 'select public.generate_recovery_codes()'), '42501');
  perform t44.expect('a code from the app can', t44.run(t44.token(6, 'totp'), 'select cardinality(public.generate_recovery_codes())'), '10');
  perform t44.expect('earlier passkeys are gone', (select count(*)::text from auth.webauthn_credentials where user_id = t44.uid(6)), '0');
end $$;
select pg_sleep(1.1) \g /dev/null
insert into auth.webauthn_credentials (user_id, credential_id, public_key) values (t44.uid(6), 'later', 'k');
do $$
declare q text := 'select public.is_strong_session()';
begin
  perform t44.expect('a session from an earlier passkey stays ordinary', t44.run(t44.token(6, 'passkey', '1 hour'), q), 'false');
  perform t44.expect('a new passkey sign-in is strong', t44.run(t44.token(6, 'passkey'), q), 'true');
  perform t44.expect('an entry with no timestamp does not count', t44.run(jsonb_set(t44.token(6, 'passkey')::jsonb, '{amr}', '["passkey"]')::text, q), 'false');
  perform t44.expect('new codes later', t44.run(t44.token(6, 'totp'), 'select cardinality(public.generate_recovery_codes())'), '10');
  perform t44.expect('keep the passkeys', (select count(*)::text from auth.webauthn_credentials where user_id = t44.uid(6)), '1');
  perform t44.expect('nobody else is affected', t44.run(t44.token(3, 'passkey'), q), 'false');
end $$;

\echo '--- a replacement app starts over'
do $$
declare q text := 'select public.is_strong_session()';
begin
  delete from auth.mfa_factors where user_id = t44.uid(6);
end $$;
select pg_sleep(0.1) \g /dev/null
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
  values (t44.uid(61), t44.uid(6), 'totp', 'verified', now(), now());
do $$
declare q text := 'select public.is_strong_session()';
begin
  perform t44.expect('new app, not confirmed: passkey', t44.run(t44.token(6, 'passkey'), q), 'false');
  perform t44.expect('confirm it', t44.run(t44.token(6, 'totp'), 'select cardinality(public.generate_recovery_codes())'), '10');
  perform t44.expect('passkeys from before it are gone', (select count(*)::text from auth.webauthn_credentials where user_id = t44.uid(6)), '0');
end $$;

\echo '--- grants'
do $$
begin
  perform t44.expect('anon cannot call the new function', has_function_privilege('anon', 'public.passkey_trusted_since()', 'execute')::text, 'false');
  perform t44.expect('a member cannot write the event', t44.run(t44.token(3, 'totp'), format('insert into public.security_events (user_id, event) values (%L, ''authenticator_confirmed'')', t44.uid(3))), '42501');
end $$;

begin;
set local session_replication_role = replica;
delete from public.invitations where email like '%@t44.test';
delete from public.security_events where user_id in (select t44.uid(n) from generate_series(1, 21) n);
delete from public.strong_session_recovery_codes where user_id in (select t44.uid(n) from generate_series(1, 21) n);
delete from auth.webauthn_credentials where user_id in (select t44.uid(n) from generate_series(1, 21) n);
delete from auth.mfa_factors where user_id in (select t44.uid(n) from generate_series(1, 21) n);
delete from public.profiles where id in (select t44.uid(n) from generate_series(1, 21) n);
delete from auth.users where id in (select t44.uid(n) from generate_series(1, 21) n);
commit;
select 'failures: ' || count(*) from t44.fails;
set client_min_messages = warning;
drop schema t44 cascade;

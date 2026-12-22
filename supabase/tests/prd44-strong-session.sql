-- PRD 44 verification: run as postgres against a Supabase DB that has had
-- 20261129000002_strong_session.sql and its follow-up
-- 20261222000001_strong_session_followup.sql applied (the follow-up has its own
-- suite, prd44-followup.sql).
--
-- What this proves:
--   * is_strong_session() is true ONLY for an authenticator-verified (aal2)
--     session, or a passkey session on an account that has a VERIFIED
--     authenticator app that has been confirmed. A passkey with no app, or with an
--     app that was enrolled but never verified, is false. So is an email-link
--     session, an anonymous session, an OAuth agent token (even one carrying
--     aal2 or a passkey method), and a token with no `iat`
--   * a reset (admin or recovery code) un-strongs every token issued before it
--   * recovery codes: only an aal2 session can mint them, they are one-time,
--     owner-only and rate limited, and the tables are unreachable directly
--   * admin reset is admin-only, needs the ADMIN'S OWN session to be strong,
--     can never target the admin's own account (so an admin's inbox alone
--     cannot take over that admin's strong status), only deletes, returns the
--     Auth email addresses to notify, and leaves the admin's own session
--     exactly as strong as it was
--
-- Same idiom as prd27/prd36: assume a JWT via set_config exactly as PostgREST
-- does. Unlike those, several steps must persist (codes, resets), so the suite
-- commits as it goes and removes its fixtures at the end. For that reason run
-- it on a scratch or branch database, NOT on prod: with ON_ERROR_STOP off, a
-- failure part-way could leave the fixture accounts behind in auth.users.
\set ON_ERROR_STOP off
\set QUIET on
\pset tuples_only on
\pset format unaligned

\set A   '''aaaaaaaa-0000-0000-0000-000000000044'''
\set B   '''bbbbbbbb-0000-0000-0000-000000000044'''
\set ADM '''cccccccc-0000-0000-0000-000000000044'''
\set D   '''dddddddd-0000-0000-0000-000000000044'''
\set ADM2 '''eeeeeeee-0000-0000-0000-000000000044'''
\set SA  '''5e551044-0000-0000-0000-00000000000a'''

-- ---------------------------------------------------------------- fixtures
begin;
set local session_replication_role = replica;  -- skip triggers for fixtures
insert into auth.users (id, email) values
  (:A, 'a44@test.local'), (:B, 'b44@test.local'),
  (:ADM, 'adm44@test.local'), (:D, 'd44@test.local'), (:ADM2, 'adm2-44@test.local')
on conflict (id) do nothing;
insert into public.profiles (id, email, full_name, role, deactivated_at) values
  (:A, 'a44@test.local', 'Member A', 'member', null),
  (:B, 'edited-by-member@test.local', 'Member B', 'member', null),
  (:ADM2, 'adm2-44@test.local', 'Admin Two', 'admin', null),
  (:ADM, 'adm44@test.local', 'Admin', 'admin', null),
  (:D, 'd44@test.local', 'Deactivated', 'member', now())
on conflict (id) do nothing;
commit;

-- Claims builders. iat_past is before anything this suite does; iat_future is
-- after it (a token issued after a reset).
select extract(epoch from now())::bigint - 600 as iat_past,
       extract(epoch from now())::bigint + 600 as iat_future \gset

\set email_link  '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","session_id":"5e551044-0000-0000-0000-00000000000a","iat":' :iat_past ',"amr":[{"method":"otp","timestamp":1}]}'
\set totp        '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","session_id":"5e551044-0000-0000-0000-00000000000a","iat":' :iat_past ',"amr":[{"method":"totp","timestamp":2},{"method":"otp","timestamp":1}]}'
\set totp_new    '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","iat":' :iat_future ',"amr":[{"method":"totp","timestamp":2}]}'
\set passkey     '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_past ',"amr":[{"method":"passkey","timestamp":' :iat_future '}]}'
\set passkey_str '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_past ',"amr":["passkey"]}'
\set agent_aal2  '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","client_id":"11111111-1111-1111-1111-111111111111","iat":' :iat_past ',"amr":[{"method":"totp","timestamp":1}]}'
\set agent_amr   '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_past ',"amr":[{"method":"oauth_provider/authorization_code","timestamp":2},{"method":"passkey","timestamp":1}]}'
\set anonymous   '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","is_anonymous":true,"iat":' :iat_past ',"amr":[{"method":"totp","timestamp":1}]}'
\set no_iat      '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","amr":[{"method":"totp","timestamp":1}]}'
\set bad_amr     '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_past ',"amr":"passkey"}'
\set b_email     '{"sub":"bbbbbbbb-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_past ',"amr":[{"method":"otp","timestamp":1}]}'
\set passkey_new '{"sub":"aaaaaaaa-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_future ',"amr":[{"method":"passkey","timestamp":' :iat_future '}]}'
\set b_passkey_new '{"sub":"bbbbbbbb-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_future ',"amr":[{"method":"passkey","timestamp":' :iat_future '}]}'
\set b_totp      '{"sub":"bbbbbbbb-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","iat":' :iat_past ',"amr":[{"method":"totp","timestamp":1}]}'
\set adm_passkey '{"sub":"cccccccc-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_past ',"amr":[{"method":"passkey","timestamp":' :iat_future '}]}'
\set adm_email   '{"sub":"cccccccc-0000-0000-0000-000000000044","role":"authenticated","aal":"aal1","iat":' :iat_future ',"amr":[{"method":"otp","timestamp":1}]}'
\set adm_totp    '{"sub":"cccccccc-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","iat":' :iat_past ',"amr":[{"method":"totp","timestamp":1}]}'
\set adm2_totp   '{"sub":"eeeeeeee-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","iat":' :iat_past ',"amr":[{"method":"totp","timestamp":1}]}'
\set d_totp      '{"sub":"dddddddd-0000-0000-0000-000000000044","role":"authenticated","aal":"aal2","iat":' :iat_past ',"amr":[{"method":"totp","timestamp":1}]}'

-- ------------------------------------------------------- the predicate
\echo '=== T1 email-link session: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T2 authenticator app verified (aal2): EXPECT t'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T3 passkey sign-in, account has NO authenticator app: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'passkey', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T3a passkey sign-in, app enrolled but NOT verified: EXPECT f|f'
begin;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
  values ('fac70044-0000-0000-0000-00000000000a', :A, 'totp', 'unverified', now(), now());
commit;
begin; set local role authenticated; select set_config('request.jwt.claims', :'passkey', true) \g /dev/null
select public.is_strong_session(), public.has_verified_authenticator(); rollback;

\echo '=== T3b passkey sign-in, app now verified and confirmed: EXPECT t'
update auth.mfa_factors set status = 'verified' where id = 'fac70044-0000-0000-0000-00000000000a';
insert into public.security_events (user_id, actor_id, event) values (:A, :A, 'authenticator_confirmed');
begin; set local role authenticated; select set_config('request.jwt.claims', :'passkey', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T4 passkey sign-in with verified app, amr as strings (no timestamp): EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'passkey_str', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T4a another member (no app) is not made strong by A having one: EXPECT f|f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_passkey_new', true) \g /dev/null
select public.is_strong_session(), public.has_verified_authenticator(); rollback;

\echo '=== T4b anon may not call the factor lookup: EXPECT ERROR 42501'
begin; set local role anon;
select public.has_verified_authenticator(); rollback;

\echo '=== T4c anon holds EXECUTE on none of the seven functions: EXPECT 0'
select count(*) from pg_proc p
 where p.pronamespace = 'public'::regnamespace
   and p.proname in ('has_verified_authenticator', 'is_strong_session',
                     'generate_recovery_codes', 'recovery_codes_remaining',
                     'redeem_recovery_code', 'admin_reset_strong_signin',
                     'admin_strong_signin_status')
   and has_function_privilege('anon', p.oid, 'execute');

\echo '=== T5 OAuth agent token carrying aal2 (client_id set): EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'agent_aal2', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T6 OAuth agent method in amr alongside passkey: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'agent_amr', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T7 anonymous user with aal2: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'anonymous', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T8 token with no iat: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'no_iat', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T9 amr is not an array: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'bad_amr', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T10 anon role may not call the helper: EXPECT ERROR 42501'
begin; set local role anon;
select public.is_strong_session(); rollback;

-- ------------------------------------------------- tables are sealed
\echo '=== T11 a member cannot write security_events: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp', true) \g /dev/null
insert into public.security_events (user_id, event) values (:A, 'admin_reset'); rollback;

\echo '=== T12 a member cannot read the recovery-code table: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp', true) \g /dev/null
select count(*) from public.strong_session_recovery_codes; rollback;

-- ------------------------------------------------- recovery codes
\echo '=== T13 email-link session cannot mint codes: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.generate_recovery_codes(); rollback;

\echo '=== T14 passkey-only session cannot mint codes (needs aal2): EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'passkey', true) \g /dev/null
select public.generate_recovery_codes(); rollback;

\echo '=== T15 deactivated member cannot mint codes: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'d_totp', true) \g /dev/null
select public.generate_recovery_codes(); rollback;

-- A has a verified authenticator (from T3b) and two sessions (SA = the one in the token).
begin;
insert into auth.sessions (id, user_id, created_at, updated_at) values
  (:SA, :A, now(), now()), (gen_random_uuid(), :A, now(), now());
commit;

\echo '=== T16 aal2 session mints codes: EXPECT 10, all shaped XXXXX-XXXXX (t)'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp', true) \g /dev/null
select public.generate_recovery_codes() as codes \gset
commit;
select array_length(:'codes'::text[], 1),
       (select bool_and(c ~ '^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$') from unnest(:'codes'::text[]) c);
select (:'codes'::text[])[1] as code1, (:'codes'::text[])[2] as code2 \gset

\echo '=== T17 only hashes are stored: EXPECT 0 (no plaintext match)'
select count(*) from public.strong_session_recovery_codes
 where code_hash = any (:'codes'::text[]) or code_hash like '%-%';

\echo '=== T18 remaining: A sees 10, B sees 0'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp', true) \g /dev/null
select public.recovery_codes_remaining(); rollback;
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_email', true) \g /dev/null
select public.recovery_codes_remaining(); rollback;

\echo '=== T19 B cannot redeem a code that belongs to A: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_email', true) \g /dev/null
select public.redeem_recovery_code(:'code1'); commit;

\echo '=== T20 B cannot see events about A: EXPECT 0'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_email', true) \g /dev/null
select count(*) from public.security_events where user_id = :A; rollback;

\echo '=== T21 A redeems a real code (lower case, no dash) from an email-link session: EXPECT t'
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code(lower(replace(:'code1', '-', ''))); commit;

\echo '=== T22 after redeeming: factors gone, only the current session kept, the whole code sheet burned: EXPECT 0|1|0'
select (select count(*) from auth.mfa_factors where user_id = :A),
       (select count(*) from auth.sessions where user_id = :A),
       (select count(*) from public.strong_session_recovery_codes where user_id = :A and used_at is null);

\echo '=== T23 the old aal2 token is no longer strong: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T24 a token issued after re-enrolling is strong: EXPECT t'
begin; set local role authenticated; select set_config('request.jwt.claims', :'totp_new', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T24a a NEW passkey sign-in after the code removed the app: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'passkey_new', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T25 the same code cannot be used twice: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code(:'code1'); commit;

\echo '=== T26 five misses lock redemption, even for a real code: EXPECT f f f f then ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code('WRONG-00001'); commit;
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code('WRONG-00002'); commit;
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code('WRONG-00003'); commit;
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code('WRONG-00004'); commit;
begin; set local role authenticated; select set_config('request.jwt.claims', :'email_link', true) \g /dev/null
select public.redeem_recovery_code(:'code2'); rollback;

-- ------------------------------------------------- admin reset
begin;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at) values
  (gen_random_uuid(), :B, 'totp', 'verified', now(), now()),
  (gen_random_uuid(), :ADM, 'totp', 'verified', now(), now());
insert into auth.sessions (id, user_id, created_at, updated_at)
  values (gen_random_uuid(), :B, now(), now());
insert into public.security_events (user_id, actor_id, event) values
  (:B, :B, 'authenticator_confirmed'), (:ADM, :ADM, 'authenticator_confirmed');
commit;

\echo '=== T27 a member cannot reset anyone (even themselves): EXPECT ERROR 42501 twice'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_totp', true) \g /dev/null
select public.admin_reset_strong_signin(:A); rollback;
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_totp', true) \g /dev/null
select public.admin_reset_strong_signin(:B); rollback;

\echo '=== T28 a member cannot read the roster status: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_totp', true) \g /dev/null
select * from public.admin_strong_signin_status(); rollback;

\echo '=== T28a B passkey session with the app in place: EXPECT t'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_passkey_new', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T28b an admin on an EMAIL-LINK session cannot reset a member: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_email', true) \g /dev/null
select public.admin_reset_strong_signin(:B); rollback;

\echo '=== T28c the inbox attack: an email-link admin cannot reset THEMSELVES: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_email', true) \g /dev/null
select public.admin_reset_strong_signin(:ADM); rollback;

\echo '=== T28d even a strong (aal2) admin cannot reset themselves: EXPECT ERROR 42501'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_totp', true) \g /dev/null
select public.admin_reset_strong_signin(:ADM); rollback;

\echo '=== T28e after those refusals the admin and B still have their apps: EXPECT 1|1'
select (select count(*) from auth.mfa_factors where user_id = :ADM),
       (select count(*) from auth.mfa_factors where user_id = :B);

\echo '=== T29 B is strong before the reset: EXPECT t'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_totp', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T30 admin sees B has an authenticator: EXPECT t'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_passkey', true) \g /dev/null
select has_authenticator from public.admin_strong_signin_status() where user_id = :B; rollback;

\echo '=== T31 a strong (aal2) admin resets another member: EXPECT 1|b44@test.local|["adm2-44@test.local"]'
\echo '    (the member address is the AUTH email, not the edited profile one; the other admin is copied, the actor is not)'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_totp', true) \g /dev/null
select r ->> 'factors_removed', r ->> 'member_email', r -> 'admin_emails'
  from public.admin_reset_strong_signin(:B) as r; commit;

\echo '=== T31a no email address was written to the audit row: EXPECT 0'
select count(*) from public.security_events
 where user_id = :B and event = 'admin_reset' and detail::text like '%@%';

\echo '=== T32 B has no factors and no sessions left: EXPECT 0|0'
select (select count(*) from auth.mfa_factors where user_id = :B),
       (select count(*) from auth.sessions where user_id = :B);

\echo '=== T33 the old B token is not strong any more: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_totp', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T33a after the reset removed the app, a NEW passkey sign-in by B: EXPECT f'
begin; set local role authenticated; select set_config('request.jwt.claims', :'b_passkey_new', true) \g /dev/null
select public.is_strong_session(); rollback;

\echo '=== T34 the admin own session is unchanged, and the reset is on record for B: EXPECT t|1'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_passkey', true) \g /dev/null
select public.is_strong_session(),
       (select count(*) from public.security_events where user_id = :B and event = 'admin_reset' and actor_id = :ADM);
rollback;

\echo '=== T35 reset of an unknown member: EXPECT ERROR P0002'
begin; set local role authenticated; select set_config('request.jwt.claims', :'adm_passkey', true) \g /dev/null
select public.admin_reset_strong_signin('99999999-0000-0000-0000-000000000044'); rollback;

-- ---------------------------------------------------------------- cleanup
begin;
set local session_replication_role = replica;
delete from public.security_events where user_id in (:A, :B, :ADM, :D, :ADM2);
delete from public.strong_session_recovery_codes where user_id in (:A, :B, :ADM, :D, :ADM2);
delete from auth.mfa_factors where user_id in (:A, :B, :ADM, :D, :ADM2);
delete from auth.sessions where user_id in (:A, :B, :ADM, :D, :ADM2);
delete from public.profiles where id in (:A, :B, :ADM, :D, :ADM2);
delete from auth.users where id in (:A, :B, :ADM, :D, :ADM2);
commit;
\echo '=== done'

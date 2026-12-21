-- PRD 43 s1a negative suite. Runs against a database with the migration
-- applied (locally via 43-s1a-harness.sql, or on a Supabase branch with the
-- fixtures adapted). Everything happens in one transaction that is rolled
-- back. Each check RAISEs on failure; the last line prints ALL PASSED.
begin;

-- Fixtures ------------------------------------------------------------------
insert into auth.users (id, email) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'a@example.test'),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'b@example.test'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'admin@example.test'),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'gone@example.test');
insert into public.profiles (id, email, role, deactivated_at) values
  ('aaaaaaaa-0000-0000-0000-000000000001', 'a@example.test', 'member', null),
  ('aaaaaaaa-0000-0000-0000-000000000002', 'b@example.test', 'member', null),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'admin@example.test', 'admin', null),
  ('aaaaaaaa-0000-0000-0000-000000000004', 'gone@example.test', 'member', now());
-- C1 = cccccccc-...-1, C2 = cccccccc-...-2 (OAuth clients)
insert into auth.sessions (id, user_id, oauth_client_id, not_after) values
  ('5e550000-0000-0000-0000-0000000000a1', 'aaaaaaaa-0000-0000-0000-000000000001', 'cccccccc-0000-0000-0000-000000000001', null),
  ('5e550000-0000-0000-0000-0000000000a0', 'aaaaaaaa-0000-0000-0000-000000000001', null, null),
  ('5e550000-0000-0000-0000-0000000000a2', 'aaaaaaaa-0000-0000-0000-000000000001', 'cccccccc-0000-0000-0000-000000000002', now() - interval '1 minute'),
  ('5e550000-0000-0000-0000-0000000000b1', 'aaaaaaaa-0000-0000-0000-000000000002', 'cccccccc-0000-0000-0000-000000000001', null),
  ('5e550000-0000-0000-0000-0000000000d1', 'aaaaaaaa-0000-0000-0000-000000000004', 'cccccccc-0000-0000-0000-000000000001', null),
  ('5e550000-0000-0000-0000-0000000000c1', 'aaaaaaaa-0000-0000-0000-000000000003', 'cccccccc-0000-0000-0000-000000000001', null);

-- Act as a token: role + claims, the way PostgREST does.
create function pg_temp.as_token(p_sub text, p_session text, p_client text)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
    'sub', p_sub, 'role', 'authenticated', 'aud', 'authenticated',
    'session_id', p_session, 'client_id', p_client))::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.check(p_ok boolean, p_name text)
returns void language plpgsql as $$
begin
  if p_ok is distinct from true then raise exception 'FAIL: %', p_name; end if;
  raise notice 'ok   %', p_name;
end $$;
grant execute on all functions in schema pg_temp to authenticated;

-- 1. agent_token_live -------------------------------------------------------
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a1', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check(public.agent_token_live() = true, 'live: agent token with its own live session');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a0', null);
select pg_temp.check(public.agent_token_live() = false, 'live: browser token (no client_id) refused');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a1', 'cccccccc-0000-0000-0000-000000000002');
select pg_temp.check(public.agent_token_live() = false, 'live: client_id not the session''s client refused');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000b1', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check(public.agent_token_live() = false, 'live: another member''s session refused');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a2', 'cccccccc-0000-0000-0000-000000000002');
select pg_temp.check(public.agent_token_live() = false, 'live: session past not_after refused');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000004', '5e550000-0000-0000-0000-0000000000d1', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check(public.agent_token_live() = false, 'live: deactivated member refused');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', 'not-a-uuid', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check(public.agent_token_live() = false, 'live: malformed session_id fails closed');
reset role;

-- Disconnect = Auth deletes the client's sessions.
savepoint disconnect;
delete from auth.sessions where id = '5e550000-0000-0000-0000-0000000000a1';
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a1', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check(public.agent_token_live() = false, 'live: refused right after disconnect');
reset role;
rollback to savepoint disconnect;

-- 2. agent_tool_calls insert -----------------------------------------------
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a1', 'cccccccc-0000-0000-0000-000000000001');
insert into public.agent_tool_calls (client_id, tool, args_hash, status)
values ('cccccccc-0000-0000-0000-000000000001', 'whoami', repeat('a', 64), 'ok');
select pg_temp.check(true, 'audit: agent writes its own row');

do $$ begin
  begin
    insert into public.agent_tool_calls (profile_id, client_id, tool, status)
    values ('aaaaaaaa-0000-0000-0000-000000000002', 'cccccccc-0000-0000-0000-000000000001', 'whoami', 'ok');
    raise exception 'FAIL: audit: row for another member was accepted';
  exception when insufficient_privilege then raise notice 'ok   audit: row for another member refused'; end;
  begin
    insert into public.agent_tool_calls (client_id, tool, status)
    values ('cccccccc-0000-0000-0000-000000000002', 'whoami', 'ok');
    raise exception 'FAIL: audit: row for another client was accepted';
  exception when insufficient_privilege then raise notice 'ok   audit: row for another client refused'; end;
  begin
    insert into public.agent_tool_calls (client_id, tool, status, created_at)
    values ('cccccccc-0000-0000-0000-000000000001', 'whoami', 'ok', now() - interval '1 day');
    raise exception 'FAIL: audit: backdated row was accepted';
  exception when insufficient_privilege then raise notice 'ok   audit: backdated row refused'; end;
  begin
    update public.agent_tool_calls set status = 'error';
    raise exception 'FAIL: audit: update allowed';
  exception when insufficient_privilege then raise notice 'ok   audit: update refused (append-only)'; end;
  begin
    delete from public.agent_tool_calls;
    raise exception 'FAIL: audit: delete allowed';
  exception when insufficient_privilege then raise notice 'ok   audit: delete refused (append-only)'; end;
end $$;
reset role;

-- A browser session (no client_id) can't forge an agent's history.
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a0', null);
do $$ begin
  insert into public.agent_tool_calls (client_id, tool, status)
  values ('cccccccc-0000-0000-0000-000000000001', 'whoami', 'ok');
  raise exception 'FAIL: audit: browser session wrote an agent row';
exception when insufficient_privilege then raise notice 'ok   audit: browser session can''t write'; end $$;
select pg_temp.check((select count(*) from public.agent_tool_calls) = 1, 'audit: owner reads own row from the browser');
reset role;

-- Another member sees nothing.
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000002', '5e550000-0000-0000-0000-0000000000b1', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check((select count(*) from public.agent_tool_calls) = 0, 'audit: another member reads none');
reset role;

-- An admin sees none of the detail either, only counts.
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000003', '5e550000-0000-0000-0000-0000000000c1', 'cccccccc-0000-0000-0000-000000000001');
select pg_temp.check((select count(*) from public.agent_tool_calls) = 0, 'audit: admin reads no detail');
select pg_temp.check((select sum(calls) from public.agent_call_counts(30)) = 1, 'counts: admin gets the daily total');
reset role;

select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000001', '5e550000-0000-0000-0000-0000000000a1', 'cccccccc-0000-0000-0000-000000000001');
do $$ begin
  perform public.agent_call_counts(30);
  raise exception 'FAIL: counts: member allowed';
exception when insufficient_privilege then raise notice 'ok   counts: member refused'; end $$;
reset role;

-- Deactivated member's agent can't write.
select pg_temp.as_token('aaaaaaaa-0000-0000-0000-000000000004', '5e550000-0000-0000-0000-0000000000d1', 'cccccccc-0000-0000-0000-000000000001');
do $$ begin
  insert into public.agent_tool_calls (client_id, tool, status)
  values ('cccccccc-0000-0000-0000-000000000001', 'whoami', 'ok');
  raise exception 'FAIL: audit: deactivated member wrote';
exception when insufficient_privilege then raise notice 'ok   audit: deactivated member refused'; end $$;
reset role;

-- 3. Grants: anon reaches nothing -------------------------------------------
set local role anon;
do $$ begin
  begin perform public.agent_token_live(); raise exception 'FAIL: anon ran agent_token_live';
  exception when insufficient_privilege then raise notice 'ok   grants: anon can''t run agent_token_live'; end;
  begin perform public.agent_call_counts(1); raise exception 'FAIL: anon ran agent_call_counts';
  exception when insufficient_privilege then raise notice 'ok   grants: anon can''t run agent_call_counts'; end;
  begin perform 1 from public.agent_tool_calls; raise exception 'FAIL: anon read agent_tool_calls';
  exception when insufficient_privilege then raise notice 'ok   grants: anon can''t read agent_tool_calls'; end;
end $$;
reset role;

-- 4. The access-token hook --------------------------------------------------
select pg_temp.check(
  public.agent_access_token_hook('{"claims":{"aud":"authenticated","sub":"x"}}')
    = '{"claims":{"aud":"authenticated","sub":"x"}}'::jsonb,
  'hook: browser token untouched');
select pg_temp.check(
  public.agent_access_token_hook('{"claims":{"aud":"authenticated","client_id":"c"}}') -> 'claims' -> 'aud'
    = '["authenticated","mathieson-family-connector"]'::jsonb,
  'hook: OAuth token gets the connector audience, keeps authenticated');
select pg_temp.check(
  public.agent_access_token_hook('{"claims":{"aud":["authenticated","mathieson-family-connector"],"client_id":"c"}}') -> 'claims' -> 'aud'
    = '["authenticated","mathieson-family-connector"]'::jsonb,
  'hook: idempotent on refresh');
select pg_temp.check(
  public.agent_access_token_hook('{"claims":{"aud":"authenticated","client_id":""}}') -> 'claims' -> 'aud'
    = '"authenticated"'::jsonb,
  'hook: empty client_id treated as browser token');

set local role authenticated;
do $$ begin
  perform public.agent_access_token_hook('{}');
  raise exception 'FAIL: authenticated ran the hook';
exception when insufficient_privilege then raise notice 'ok   grants: only supabase_auth_admin runs the hook'; end $$;
reset role;
set local role supabase_auth_admin;
select pg_temp.check(public.agent_access_token_hook('{"claims":{}}') is not null, 'grants: supabase_auth_admin runs the hook');
reset role;

select 'ALL PASSED' as result;
rollback;

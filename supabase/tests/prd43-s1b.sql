-- PRD 43 s1b: Disconnect everywhere, and the stays a guest is on. Run as
-- postgres on a SCRATCH database with every migration applied:
--
--   supabase/tests/scratch-db.sh s1b
--   psql -d s1b -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s1b.sql
--
-- One transaction, rolled back. Every line should start with "ok", and the last
-- line counts failures. Who's who: prd43-s1b-fixtures.sql.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
grant all on results to authenticated, anon;
grant usage on sequence results_n_seq to authenticated, anon;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql as
  $$ insert into results (ok, label) values (coalesce(p_ok, false), p_label) $$;

-- Become person p_n: 'browser', 'agent', or an agent whose token is off in one
-- way. Browser tokens name their session, as Auth's do.
create function pg_temp.be(p_n int, p_kind text) returns void language plpgsql as $$
declare c jsonb := jsonb_build_object('sub', pg_temp.id('1', p_n), 'role', 'authenticated');
begin
  if p_kind = 'browser' then
    c := c || jsonb_build_object('session_id', pg_temp.id('c', p_n));
  else
    c := c || jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1));
  end if;
  c := case p_kind
    when 'gone' then c || jsonb_build_object('session_id', pg_temp.id('b', 999))
    when 'other client' then c || jsonb_build_object('client_id', pg_temp.id('e', 2))
    when 'other member''s session' then c || jsonb_build_object('session_id', pg_temp.id('b', 2))
    when 'browser session' then c || jsonb_build_object('session_id', pg_temp.id('c', p_n))
    when 'no session' then c - 'session_id'
    when 'malformed' then c || '{"client_id": "some-agent"}'
    else c end;
  perform set_config('request.jwt.claims', c::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
end $$;

-- How many rows of every table (and of storage) the current caller can read.
-- -1 where the caller has no privilege at all.
create function pg_temp.reach() returns jsonb language plpgsql as $$
declare r record; v bigint; o jsonb := '{}';
begin
  for r in select format('%I.%I', schemaname, tablename) t from pg_tables
            where schemaname = 'public' or (schemaname = 'storage' and tablename = 'objects') loop
    begin execute 'select count(*) from ' || r.t into v;
    exception when insufficient_privilege then v := -1; end;
    o := o || jsonb_build_object(r.t, v);
  end loop;
  return o;
end $$;
grant execute on all functions in schema pg_temp to authenticated, anon;

-- ------------------------------------------------------- 1. Disconnect
do $$
declare
  n int; k text; browser jsonb; agent jsonb; dead jsonb; diff text[];
begin
  -- A connected agent reads what its person reads, less the two vaults and
  -- the audit log both share. Trust and finance are nothing at all.
  foreach n in array array[1, 2, 3, 9] loop
    perform pg_temp.be(n, 'browser'); browser := pg_temp.reach();
    perform pg_temp.be(n, 'agent'); agent := pg_temp.reach();
    perform pg_temp.off();
    select array_agg(key order by key) into diff
      from jsonb_each(browser) b where b.value <> agent -> b.key;
    perform pg_temp.t(format('person %s: a connected agent differs from the browser only in the vaults %s', n, coalesce(diff, '{}')),
      not exists (select 1 from unnest(coalesce(diff, '{}')) d
                   where d not like 'public.trust\_%' and d not like 'public.personal\_%' and d <> 'storage.objects'));
    perform pg_temp.t(format('person %s: a connected agent reads no trust or finance row', n),
      (select bool_and((value #>> '{}')::int <= 0) from jsonb_each(agent)
        where key like 'public.trust\_%' or key like 'public.personal\_%'));
  end loop;
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('the browser does read the trust document (the check above means something)',
    (select count(*) = 1 from public.trust_documents));
  perform pg_temp.be(1, 'agent');
  perform pg_temp.t('a connected agent: no trust or finance file',
    not exists (select 1 from storage.objects where bucket_id in ('trust', 'personal')));
  perform pg_temp.t('a connected agent: property photo file readable',
    exists (select 1 from storage.objects where bucket_id = 'photos'));

  -- Every way an agent's token can stop standing: nothing, anywhere.
  foreach k in array array['gone', 'other client', 'other member''s session', 'browser session', 'no session', 'malformed'] loop
    perform pg_temp.be(1, k); dead := pg_temp.reach();
    perform pg_temp.t(format('agent, %s: reads nothing from any table or bucket', k),
      (select bool_and((value #>> '{}')::int <= 0) from jsonb_each(dead)));
    perform pg_temp.t(format('agent, %s: is_active, is_admin and agent_token_live say no', k),
      not public.is_active() and not public.is_admin() and not public.agent_token_live());
  end loop;

  perform pg_temp.be(2, 'gone');
  perform pg_temp.t('admin''s disconnected agent: not an admin', not public.is_admin());
  begin
    perform public.revoke_user_sessions(pg_temp.id('1', 1));
    perform pg_temp.t('admin''s disconnected agent: can''t sign anyone out', false);
  exception when insufficient_privilege then
    perform pg_temp.t('admin''s disconnected agent: can''t sign anyone out', true);
  end;
  perform pg_temp.be(1, 'gone');
  begin
    insert into public.stories (title) values ('x');
    perform pg_temp.t('disconnected agent: can''t write', false);
  exception when insufficient_privilege then
    perform pg_temp.t('disconnected agent: can''t write', true);
  end;
  update public.properties set description = 'x' where id = pg_temp.id('2', 1);
  get diagnostics n = row_count;
  perform pg_temp.t('disconnected agent: can''t edit', n = 0);
  perform pg_temp.t('disconnected agent: no availability',
    not exists (select 1 from public.property_busy_ranges(pg_temp.id('2', 1))));
  perform pg_temp.off();

  -- The real thing: Auth deletes the session, the same token stops at once.
  perform pg_temp.be(1, 'agent');
  perform pg_temp.t('before Disconnect the token stands', public.is_active() and public.agent_token_live());
  perform pg_temp.off();
  delete from auth.sessions where id = pg_temp.id('b', 1);
  perform pg_temp.be(1, 'agent');
  perform pg_temp.t('after Disconnect it doesn''t', not public.is_active()
    and not exists (select 1 from public.properties));
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('and the person''s own browser carries on', public.is_active()
    and not public.agent_token_live() and exists (select 1 from public.properties));
  perform pg_temp.off();
  update auth.sessions set not_after = now() - interval '1 second' where id = pg_temp.id('b', 2);
  perform pg_temp.be(2, 'agent');
  perform pg_temp.t('an agent session past not_after is refused', not public.is_active() and not public.is_admin());

  -- Browsers: the session table plays no part, as before.
  perform pg_temp.off();
  delete from auth.sessions where id = pg_temp.id('c', 2);
  perform pg_temp.be(2, 'browser');
  perform pg_temp.t('a browser token never consults auth.sessions', public.is_active() and public.is_admin());
  perform pg_temp.be(6, 'browser');
  perform pg_temp.t('deactivated person, browser: inactive', not public.is_active());
  perform pg_temp.be(6, 'agent');
  perform pg_temp.t('deactivated person, agent: inactive', not public.is_active() and not public.agent_token_live());
  perform pg_temp.off();
end $$;

-- Signed out: refused at the door, as before.
select set_config('role', 'anon', true) \g /dev/null
do $$ begin
  begin perform public.is_active(); perform pg_temp.t('signed out: is_active() refused', false);
  exception when insufficient_privilege then perform pg_temp.t('signed out: is_active() refused', true); end;
  begin perform public.agent_session_ok(); perform pg_temp.t('signed out: agent_session_ok() refused', false);
  exception when insufficient_privilege then perform pg_temp.t('signed out: agent_session_ok() refused', true); end;
end $$;
select set_config('role', 'postgres', true) \g /dev/null

-- Coverage: every table the API roles can read carries the rule, evaluated
-- once per statement.
insert into results (ok, label)
select count(*) = 0, 'every table authenticated can read is "active only", once per statement '
       || coalesce(string_agg(c.relname, ', '), '')
  from pg_class c
 where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
   and has_table_privilege('authenticated', c.oid, 'select')
   and not exists (select 1 from pg_policy p
                    where p.polrelid = c.oid and not p.polpermissive and p.polcmd = '*'
                      and pg_get_expr(p.polqual, p.polrelid) ~ 'SELECT (public\.)?is_active\(\)'
                      and pg_get_expr(p.polwithcheck, p.polrelid) ~ 'SELECT (public\.)?is_active\(\)');

-- ------------------------------------------------------- 2. Guest stays
do $$
declare k text; seen int[];
begin
  foreach k in array array['browser', 'agent'] loop
    perform pg_temp.be(3, k);
    select array_agg(right(id::text, 1)::int order by id) into seen from public.my_stays();
    perform pg_temp.t(k || ': a guest sees the stay their grant was made for, only', seen = array[1]);
    perform pg_temp.t(k || ': and no booking row', not exists (select 1 from public.bookings));
    perform pg_temp.t(k || ': and no other person''s profile', (select count(*) = 1 from public.profiles));
    perform pg_temp.be(4, k);
    perform pg_temp.t(k || ': no grant, no stay', not exists (select 1 from public.my_stays()));
    perform pg_temp.be(5, k);
    perform pg_temp.t(k || ': an expired grant, no stay', not exists (select 1 from public.my_stays()));
    perform pg_temp.be(7, k);
    perform pg_temp.t(k || ': a grant naming a stay at another property, no stay', not exists (select 1 from public.my_stays()));
  end loop;
  perform pg_temp.off();
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('members still read every booking',
    (select count(*) = 8 from public.bookings where id::text like '43000000%'));
  perform pg_temp.be(3, 'browser');
  update public.bookings set status = 'cancelled' where id = pg_temp.id('3', 1);
  perform pg_temp.off();
  perform pg_temp.t('a guest can see their stay but not change it',
    (select status = 'approved' from public.bookings where id = pg_temp.id('3', 1)));
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

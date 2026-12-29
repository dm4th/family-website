-- PRD 42 slice 2 verification: statements. Run as postgres on a database that
-- has had 20270102000001_personal_finance_statements.sql applied.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/prd42-statements.sql
--
-- As prd42-finance-vault.sql: ONE transaction that ends in ROLLBACK, so it
-- leaves nothing behind and can run on prod. Every line should start with
-- "ok", and the last line counts failures.
--
-- Who's who: O owner, A site admin, T trust manager, M ungranted member,
-- G member shared the balance sheet, U guest shared expenses, E member shared
-- everything.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;

set local session_replication_role = replica;  -- no triggers for fixtures
insert into auth.users (id, email)
select ('42000000-0000-0000-0000-00000000000' || n)::uuid, 'p42s2-' || n || '@test.local'
  from generate_series(1, 7) n;
insert into public.profiles (id, email, full_name, role)
select ('42000000-0000-0000-0000-00000000000' || n)::uuid,
       'p42s2-' || n || '@test.local', name, role
  from (values (1, 'O', 'member'), (2, 'A', 'admin'), (3, 'T', 'member'),
               (4, 'M', 'member'), (5, 'G', 'member'), (6, 'U', 'guest'),
               (7, 'E', 'member')) v(n, name, role)
on conflict (id) do update set full_name = excluded.full_name, role = excluded.role;
insert into public.trust_managers (profile_id)
  values ('42000000-0000-0000-0000-000000000003');
-- Only O has a verified app; the rest use aal2 tokens where they need one.
set local session_replication_role = origin;

create temp table results (n serial, ok boolean, label text) on commit drop;
grant all on results to authenticated;
grant usage on sequence results_n_seq to authenticated;

-- Become person p_n with an email-link, passkey, TOTP or agent session.
create function pg_temp.be(p_n int, p_kind text default 'totp') returns void
language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', (
    jsonb_build_object(
      'sub', '42000000-0000-0000-0000-00000000000' || p_n,
      'role', 'authenticated',
      'iat', extract(epoch from now())::bigint + 60,
      'aal', case when p_kind in ('totp', 'agent') then 'aal2' else 'aal1' end,
      'amr', jsonb_build_array(jsonb_build_object('method',
        case p_kind when 'email' then 'magiclink' when 'passkey' then 'passkey' else 'totp' end,
        'timestamp', extract(epoch from now())::bigint + 60)))
    || case when p_kind = 'agent'
            then jsonb_build_object('client_id', 'some-agent') else '{}'::jsonb end
  )::text, true);
end $$;

create function pg_temp.t(p_label text, p_ok boolean) returns void
language sql as $$ insert into results (ok, label) values (coalesce(p_ok, false), p_label) $$;

-- Expect a statement to be refused outright.
create function pg_temp.refused(p_label text, p_sql text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
    raise exception using errcode = 'ZZ042';  -- it worked: undo it, and fail
  exception
    when sqlstate 'ZZ042' then perform pg_temp.t(p_label, false);
    when insufficient_privilege or no_data_found or program_limit_exceeded then perform pg_temp.t(p_label, true);
    when others then
      perform pg_temp.t(p_label || ' [unexpected ' || sqlstate || ' ' || sqlerrm || ']', false);
  end;
end $$;

-- Expect a statement to touch exactly p_n rows. The effect is kept.
create function pg_temp.touches(p_label text, p_n int, p_sql text) returns void
language plpgsql as $$
declare v int;
begin
  execute p_sql;
  get diagnostics v = row_count;
  perform pg_temp.t(p_label, v = p_n);
exception when others then
  perform pg_temp.t(p_label || ' [' || sqlstate || ' ' || sqlerrm || ']', false);
end $$;

-- What a signed-in person sends to save a line. The payload names its version,
-- so the suite can tell versions apart.
create function pg_temp.save_sql(p_id text, p_section text, p_base int, p_mark text default 'x')
returns text language sql as $$
  select format('select public.save_personal_finance_item(%L, %L, %s, rpad(%L, 60, ''.''), repeat(''k'', 80), 1)',
                p_id, p_section, p_base, p_mark)
$$;
create function pg_temp.share_sql(p_owner int, p_grantee int, p_section text) returns text
language sql as $$
  select format(
    'insert into public.personal_finance_shares (owner_id, grantee_id, section, seal, kek_version)
     values (%L, %L, %L, repeat(''s'', 43), 1)',
    '42000000-0000-0000-0000-00000000000' || p_owner,
    '42000000-0000-0000-0000-00000000000' || p_grantee, p_section)
$$;
create function pg_temp.view_sql(p_actor int, p_section text, p_event text default 'statement_viewed') returns text
language sql as $$
  select format(
    'insert into public.personal_finance_events (owner_id, actor_id, event, section)
     values (''42000000-0000-0000-0000-000000000001'', %L, %L, %L)',
    '42000000-0000-0000-0000-00000000000' || p_actor, p_event, p_section)
$$;
-- lines | earlier versions | events visible right now
create function pg_temp.sees() returns text language sql as $$
  select (select count(*) from public.personal_finance_items) || '|' ||
         (select count(*) from public.personal_finance_item_versions) || '|' ||
         (select count(*) from public.personal_finance_events)
$$;
-- Expect a particular error.
create function pg_temp.fails(p_label text, p_state text, p_sql text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
    raise exception using errcode = 'ZZ042';
  exception when others then
    perform pg_temp.t(p_label || case when sqlstate = p_state then '' else ' [got ' || sqlstate || ']' end, sqlstate = p_state);
  end;
end $$;

\set I1 '42e00000-0000-0000-0000-000000000001'
\set I2 '42e00000-0000-0000-0000-000000000002'
\set I3 '42e00000-0000-0000-0000-000000000003'
\set I4 '42e00000-0000-0000-0000-000000000004'
\set O '42000000-0000-0000-0000-000000000001'

\o /dev/null

-- ------------------------------------------------ the owner
select pg_temp.be(1);
select pg_temp.touches('owner adds a balance sheet line', 1, pg_temp.save_sql(:'I1', 'balance_sheet', 0, 'one'));
select pg_temp.touches('owner adds an income line', 1, pg_temp.save_sql(:'I2', 'income', 0));
select pg_temp.touches('owner adds an expenses line', 1, pg_temp.save_sql(:'I3', 'expenses', 0));
select pg_temp.touches('owner changes the first', 1, pg_temp.save_sql(:'I1', 'balance_sheet', 1, 'two'));
select pg_temp.t('owner sees 3 lines, 1 earlier version, 4 events', pg_temp.sees() = '3|1|4');
select pg_temp.t('the current version is the change', (
  select version = 2 and payload_ciphertext like 'two%' from public.personal_finance_items where id = :'I1'));
select pg_temp.t('the earlier version is kept as it was', (
  select version = 1 and payload_ciphertext like 'one%' and saved_at <= replaced_at
    from public.personal_finance_item_versions where item_id = :'I1'));
select pg_temp.fails('a change from an old version is refused', 'PT409', pg_temp.save_sql(:'I1', 'balance_sheet', 1));
select pg_temp.fails('a change with no version is refused', 'PT409',
  replace(pg_temp.save_sql(:'I1', 'balance_sheet', 777), '777', 'null'));
select pg_temp.refused('a line cannot change section', pg_temp.save_sql(:'I1', 'income', 2));
select pg_temp.fails('a line cannot be added twice', '23505', pg_temp.save_sql(:'I1', 'balance_sheet', 0));
select pg_temp.fails('only the three statement sections hold lines', '23514', pg_temp.save_sql(:'I4', 'estate_plan', 0));
select pg_temp.t('refused saves left no trace', pg_temp.sees() = '3|1|4');
select pg_temp.refused('owner cannot insert a line directly', format(
  'insert into public.personal_finance_items (id, owner_id, section, payload_ciphertext, wrapped_dek, kek_version)
   values (%L, %L, ''income'', repeat(''p'', 60), repeat(''k'', 80), 1)', :'I4', :'O'));
select pg_temp.refused('owner cannot update a line directly',
  'update public.personal_finance_items set payload_ciphertext = repeat(''p'', 60)');
select pg_temp.refused('nobody writes history directly', format(
  'insert into public.personal_finance_item_versions (item_id, version, owner_id, payload_ciphertext, wrapped_dek, kek_version, saved_at)
   values (%L, 9, %L, ''p'', ''k'', 1, now())', :'I1', :'O'));
select pg_temp.refused('nobody edits history', 'update public.personal_finance_item_versions set version = 9');
select pg_temp.refused('nobody deletes history', 'delete from public.personal_finance_item_versions');
select pg_temp.refused('nobody updates the log', 'update public.personal_finance_events set section = null');
select pg_temp.refused('nobody deletes from the log', 'delete from public.personal_finance_events');
select pg_temp.refused('owner cannot write a change into the log by hand', pg_temp.view_sql(1, 'income', 'item_changed'));

-- ------------------------------------------------ session strength
select pg_temp.be(1, 'email');
select pg_temp.t('owner on an email link sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('owner on an email link cannot add a line', pg_temp.save_sql(:'I4', 'income', 0));
select pg_temp.refused('owner on an email link cannot change a line', pg_temp.save_sql(:'I1', 'balance_sheet', 2));
select pg_temp.touches('owner on an email link removes 0 lines', 0, 'delete from public.personal_finance_items');
select pg_temp.be(1, 'passkey');
select pg_temp.t('owner with a passkey and NO authenticator app sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('and cannot add a line', pg_temp.save_sql(:'I4', 'income', 0));
select pg_temp.be(1, 'agent');
select pg_temp.t('an agent token for the owner sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('an agent token cannot add a line', pg_temp.save_sql(:'I4', 'income', 0));
select pg_temp.refused('an agent token cannot change a line', pg_temp.save_sql(:'I1', 'balance_sheet', 2));
select pg_temp.touches('an agent token removes 0 lines', 0, 'delete from public.personal_finance_items');
select pg_temp.refused('an agent token cannot log a statement view', pg_temp.view_sql(1, 'income'));
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
  values (gen_random_uuid(), :'O', 'totp', 'verified', now(), now());
insert into public.security_events (user_id, actor_id, event) values (:'O', :'O', 'authenticator_confirmed');
select pg_temp.be(1, 'passkey');
select pg_temp.t('owner with a passkey AND an app sees their statements', pg_temp.sees() = '3|1|4');

-- ------------------------------------------------ everyone else, unshared
select pg_temp.be(2);
select pg_temp.t('site admin sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('site admin cannot change O''s line', pg_temp.save_sql(:'I1', 'balance_sheet', 2));
select pg_temp.touches('site admin removes 0 lines', 0, 'delete from public.personal_finance_items');
select pg_temp.refused('site admin cannot log a view', pg_temp.view_sql(2, 'income'));
select pg_temp.refused('site admin cannot share O''s statements with themself', pg_temp.share_sql(1, 2, null));
select pg_temp.be(3);
select pg_temp.t('trust manager sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('trust manager cannot change O''s line', pg_temp.save_sql(:'I1', 'balance_sheet', 2));
select pg_temp.be(4);
select pg_temp.t('ungranted member sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('ungranted member cannot change O''s line', pg_temp.save_sql(:'I1', 'balance_sheet', 2));
select pg_temp.refused('ungranted member cannot log a view', pg_temp.view_sql(4, 'balance_sheet'));
select pg_temp.touches('a member''s own line is their own', 1, pg_temp.save_sql(:'I4', 'income', 0));
select pg_temp.t('and the only one they see', pg_temp.sees() = '1|0|1');

-- ------------------------------------------------ shares
select pg_temp.be(1);
select pg_temp.t('O doesn''t see M''s line', pg_temp.sees() = '3|1|4');
select pg_temp.touches('owner shares the balance sheet with G', 1, pg_temp.share_sql(1, 5, 'balance_sheet'));
select pg_temp.touches('owner shares expenses with guest U', 1, pg_temp.share_sql(1, 6, 'expenses'));
select pg_temp.touches('owner shares everything with E', 1, pg_temp.share_sql(1, 7, null));
select pg_temp.be(5);
select pg_temp.t('G sees the balance sheet line only: no history, no log', pg_temp.sees() = '1|0|0');
select pg_temp.t('and only its current version', (
  select section = 'balance_sheet' and version = 2 from public.personal_finance_items));
select pg_temp.touches('G logs opening the balance sheet', 1, pg_temp.view_sql(5, 'balance_sheet'));
select pg_temp.refused('G cannot log opening income', pg_temp.view_sql(5, 'income'));
select pg_temp.refused('G cannot log a view as someone else', pg_temp.view_sql(1, 'balance_sheet'));
select pg_temp.refused('G cannot log a view of no section', pg_temp.view_sql(5, null));
select pg_temp.refused('G cannot fabricate a change', pg_temp.view_sql(5, 'balance_sheet', 'item_changed'));
select pg_temp.refused('G cannot name a line in the log', format(
  'insert into public.personal_finance_events (owner_id, actor_id, event, section, item_id)
   values (%L, %L, ''statement_viewed'', ''balance_sheet'', %L)', :'O', '42000000-0000-0000-0000-000000000005', :'I1'));
select pg_temp.refused('G cannot change the shared line', pg_temp.save_sql(:'I1', 'balance_sheet', 2));
select pg_temp.touches('G removes 0 lines', 0, 'delete from public.personal_finance_items');
select pg_temp.refused('G cannot widen their own share', pg_temp.share_sql(1, 5, null));
select pg_temp.be(5, 'email');
select pg_temp.t('G on an email link sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.be(5, 'agent');
select pg_temp.t('an agent token for G sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.be(6);
select pg_temp.t('guest U sees the expenses line only', pg_temp.sees() = '1|0|0'
  and (select section = 'expenses' from public.personal_finance_items));
select pg_temp.refused('guest U has no statements of their own',
  pg_temp.save_sql('42e00000-0000-0000-0000-000000000009', 'income', 0));
select pg_temp.refused('guest U cannot change the shared line', pg_temp.save_sql(:'I3', 'expenses', 1));
select pg_temp.touches('guest U removes 0 lines', 0, 'delete from public.personal_finance_items');
select pg_temp.be(7);
select pg_temp.t('E sees all three lines, and no history or log', pg_temp.sees() = '3|0|0');

-- ------------------------------------------------ revoking and removing
select pg_temp.be(1);
select pg_temp.touches('owner stops sharing with G', 1,
  $$delete from public.personal_finance_shares where grantee_id = '42000000-0000-0000-0000-000000000005'$$);
select pg_temp.be(5);
select pg_temp.t('G is cut off at once', pg_temp.sees() = '0|0|0');
select pg_temp.refused('G can no longer log a view', pg_temp.view_sql(5, 'balance_sheet'));
select pg_temp.be(1);
select pg_temp.touches('owner removes a line', 1, format('delete from public.personal_finance_items where id = %L', :'I1'));
select pg_temp.t('its history and keys go with it', (select count(*) = 0 from public.personal_finance_item_versions));
select pg_temp.t('the log has every act, once', (
  select string_agg(event || ':' || c, ' ' order by event) from (
    select event, count(*) c from public.personal_finance_events group by event) x
  ) = 'item_added:3 item_changed:1 item_removed:1 share_added:3 share_revoked:1 statement_viewed:1');
select pg_temp.t('the log outlives the line, which it no longer names', (
  select count(*) = 3 and bool_and(item_id is null) from public.personal_finance_events
   where section = 'balance_sheet' and event like 'item%'));

-- ------------------------------------------------ the limit
do $$ begin
  for n in 1..498 loop
    perform public.save_personal_finance_item(gen_random_uuid(), 'income', 0, repeat('p', 60), repeat('k', 80), 1);
  end loop;
end $$;
select pg_temp.refused('a 501st line is refused', pg_temp.save_sql('42e00000-0000-0000-0000-000000000501', 'income', 0));
select pg_temp.touches('existing lines can still change', 1, pg_temp.save_sql(:'I2', 'income', 1));

-- ------------------------------------------------ what the database holds
reset role;
select pg_temp.t('no policy or function here mentions admins or trust managers', (
  select count(*) = 0 from pg_policies
   where tablename like 'personal_finance_%'
     and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'is_admin|is_trust_manager')
  and (select count(*) = 0 from pg_proc
   where proname like '%personal_finance%' and prosrc ~ 'is_admin|is_trust_manager'));
select pg_temp.t('anon can run none of the functions', (
  select count(*) = 0 from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%personal_%'
     and has_function_privilege('anon', p.oid, 'execute')));
select pg_temp.t('anon has no rights on any finance table', (
  select bool_and(not has_table_privilege('anon', c.oid, 'select,insert,update,delete'))
    from pg_class c where c.relname like 'personal_finance_%' and c.relkind = 'r'));
select pg_temp.t('a line has these columns and no others: nothing readable about its contents', (
  select string_agg(column_name, ',' order by column_name) =
         'created_at,id,kek_version,owner_id,payload_ciphertext,section,updated_at,version,wrapped_dek'
    from information_schema.columns
   where table_schema = 'public' and table_name = 'personal_finance_items'));
select pg_temp.t('nothing about a line reaches the family''s edit history', (
  select count(*) = 0 from public.revisions where entity_type ~ 'finance|item'));

-- ------------------------------------------------ a deactivated owner
set local session_replication_role = replica;
update public.profiles set deactivated_at = now() where id = :'O';
set local session_replication_role = origin;
select pg_temp.be(7);
select pg_temp.t('deactivated owner: E, who had everything, sees nothing', pg_temp.sees() = '0|0|0');
select pg_temp.refused('and cannot log a view', pg_temp.view_sql(7, 'income'));
select pg_temp.be(1);
select pg_temp.t('deactivated owner sees nothing themself', pg_temp.sees() = '0|0|0');
select pg_temp.refused('and cannot save', pg_temp.save_sql(:'I2', 'income', 2));
reset role;

-- ------------------------------------------------ a deleted account
delete from public.profiles where id = :'O';
select pg_temp.t('a deleted account leaves no line, version or log', (
  select count(*) = 0 from public.personal_finance_items where owner_id = :'O')
  and (select count(*) = 0 from public.personal_finance_item_versions)
  and (select count(*) = 0 from public.personal_finance_events where owner_id = :'O'));

\o
select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

-- PRD 42 slice 1 verification: run as postgres on a database that has had
-- 20261221000002_personal_finance_vault.sql applied.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/prd42-finance-vault.sql
--
-- Everything happens in ONE transaction that ends in ROLLBACK, so it leaves
-- nothing behind and can run on prod. It checks itself: every line should
-- start with "ok", and the last line counts failures.
--
-- Who's who: O owner, A site admin, T trust manager, M ungranted member,
-- G member shared the estate plan, U guest shared the estate plan,
-- E member shared everything.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;

set local session_replication_role = replica;  -- no triggers for fixtures
insert into auth.users (id, email)
select ('42000000-0000-0000-0000-00000000000' || n)::uuid, 'p42-' || n || '@test.local'
  from generate_series(1, 7) n;
insert into public.profiles (id, email, full_name, role)
select ('42000000-0000-0000-0000-00000000000' || n)::uuid,
       'p42-' || n || '@test.local', name, role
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

create function pg_temp.doc_sql(p_id text, p_owner int, p_section text, p_extra_cols text default '', p_extra_vals text default '')
returns text language sql as $$
  select format(
    'insert into public.personal_finance_documents
       (id, owner_id, section, name_ciphertext, wrapped_dek, kek_version, storage_path, mime_type, size_bytes%s)
     values (%L, %L, %L, repeat(''n'', 60), repeat(''k'', 80), 1, %L, ''application/pdf'', 10%s)',
    p_extra_cols, p_id, '42000000-0000-0000-0000-00000000000' || p_owner, p_section, p_id, p_extra_vals)
$$;
create function pg_temp.obj_sql(p_name text) returns text language sql as $$
  select format('insert into storage.objects (bucket_id, name) values (''personal'', %L)', p_name)
$$;
create function pg_temp.share_sql(p_owner int, p_grantee int, p_section text) returns text
language sql as $$
  select format(
    'insert into public.personal_finance_shares (owner_id, grantee_id, section, seal, kek_version)
     values (%L, %L, %L, repeat(''s'', 43), 1)',
    '42000000-0000-0000-0000-00000000000' || p_owner,
    '42000000-0000-0000-0000-00000000000' || p_grantee, p_section)
$$;
create function pg_temp.view_sql(p_doc text, p_actor int, p_section text) returns text
language sql as $$
  select format(
    'insert into public.personal_finance_events (owner_id, actor_id, event, document_id, section)
     values (''42000000-0000-0000-0000-000000000001'', %L, ''viewed'', %L, %L)',
    '42000000-0000-0000-0000-00000000000' || p_actor, p_doc, p_section)
$$;
-- documents | shares | events | devices | stored objects visible right now
create function pg_temp.sees() returns text language sql as $$
  select (select count(*) from public.personal_finance_documents) || '|' ||
         (select count(*) from public.personal_finance_shares) || '|' ||
         (select count(*) from public.personal_finance_events) || '|' ||
         (select count(*) from public.personal_finance_devices) || '|' ||
         (select count(*) from storage.objects where bucket_id = 'personal')
$$;

\set D1 '42d00000-0000-0000-0000-000000000001'
\set D2 '42d00000-0000-0000-0000-000000000002'
\set D3 '42d00000-0000-0000-0000-000000000003'
\set D4 '42d00000-0000-0000-0000-000000000004'

\o /dev/null

-- ------------------------------------------------ the owner, before anything
select pg_temp.be(1);
select pg_temp.touches('owner starts an upload (estate plan)', 1, pg_temp.doc_sql(:'D1', 1, 'estate_plan'));
select pg_temp.touches('owner starts an upload (income)', 1, pg_temp.doc_sql(:'D2', 1, 'income'));
select pg_temp.refused('owner cannot finish before the file arrives',
  format('select public.finish_personal_finance_upload(%L)', :'D1'));
select pg_temp.refused('owner cannot mark a row uploaded on insert',
  pg_temp.doc_sql(:'D3', 1, 'income', ', uploaded_at', ', now()'));
select pg_temp.refused('owner cannot update a row directly',
  'update public.personal_finance_documents set uploaded_at = now()');
select pg_temp.refused('owner cannot store an object no row names',
  pg_temp.obj_sql('42d00000-0000-0000-0000-0000000000ff'));
select pg_temp.touches('owner stores the encrypted file', 1, pg_temp.obj_sql(:'D1'));
select pg_temp.touches('owner stores the second file', 1, pg_temp.obj_sql(:'D2'));
select pg_temp.touches('owner finishes the first', 1, format('select public.finish_personal_finance_upload(%L)', :'D1'));
select pg_temp.touches('owner finishes the second', 1, format('select public.finish_personal_finance_upload(%L)', :'D2'));
select pg_temp.refused('a finished upload cannot be finished again',
  format('select public.finish_personal_finance_upload(%L)', :'D1'));
select pg_temp.touches('owner registers a browser', 1,
  $$select public.register_personal_finance_device(repeat('h', 43))$$);
select pg_temp.touches('owner logs a view', 1, pg_temp.view_sql(:'D1', 1, 'estate_plan'));
select pg_temp.t('owner sees 2 docs, 0 shares, 4 events, 1 browser, 2 objects', pg_temp.sees() = '2|0|4|1|2');

-- ------------------------------------------------ session strength
select pg_temp.be(1, 'email');
select pg_temp.t('owner on an email link sees nothing', pg_temp.sees() = '0|0|0|0|0');
select pg_temp.refused('owner on an email link cannot add a document', pg_temp.doc_sql(:'D3', 1, 'income'));
select pg_temp.refused('owner on an email link cannot share', pg_temp.share_sql(1, 5, 'estate_plan'));
select pg_temp.refused('owner on an email link cannot register a browser',
  $$select public.register_personal_finance_device(repeat('x', 43))$$);
select pg_temp.touches('owner on an email link deletes 0 rows', 0, 'delete from public.personal_finance_documents');
select pg_temp.be(1, 'passkey');
select pg_temp.t('owner with a passkey and NO authenticator app sees nothing', pg_temp.sees() = '0|0|0|0|0');
select pg_temp.be(1, 'agent');
select pg_temp.t('an agent token for the owner sees nothing', pg_temp.sees() = '0|0|0|0|0');
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
  values (gen_random_uuid(), '42000000-0000-0000-0000-000000000001', 'totp', 'verified', now(), now());
insert into public.security_events (user_id, actor_id, event)
  values ('42000000-0000-0000-0000-000000000001', '42000000-0000-0000-0000-000000000001', 'authenticator_confirmed');
select pg_temp.be(1, 'passkey');
select pg_temp.t('owner with a passkey AND an app sees their vault', pg_temp.sees() = '2|0|4|1|2');

-- ------------------------------------------------ everyone else, unshared
select pg_temp.be(2);
select pg_temp.t('site admin sees nothing', pg_temp.sees() = '0|0|0|0|0');
select pg_temp.t('site admin: the access function says no',
  not public.can_read_personal_finance('42000000-0000-0000-0000-000000000001', 'estate_plan'));
select pg_temp.t('site admin: the storage function says no', not public.can_access_personal_object(:'D1', 'select'));
select pg_temp.refused('site admin cannot share O''s vault with themself', pg_temp.share_sql(1, 2, null));
select pg_temp.touches('site admin deletes 0 documents', 0, 'delete from public.personal_finance_documents');
select pg_temp.be(3);
select pg_temp.t('trust manager sees nothing', pg_temp.sees() = '0|0|0|0|0');
select pg_temp.refused('trust manager cannot share O''s vault with themself', pg_temp.share_sql(1, 3, null));
select pg_temp.be(4);
select pg_temp.t('ungranted member sees nothing', pg_temp.sees() = '0|0|0|0|0');
select pg_temp.t('ungranted member cannot reach the object by its path',
  (select count(*) = 0 from storage.objects where bucket_id = 'personal' and name = :'D1'));
select pg_temp.refused('ungranted member cannot add to O''s vault', pg_temp.doc_sql(:'D3', 1, 'other'));
select pg_temp.refused('ungranted member cannot log a view', pg_temp.view_sql(:'D1', 4, 'estate_plan'));
select pg_temp.refused('ungranted member cannot finish O''s upload',
  format('select public.finish_personal_finance_upload(%L)', :'D1'));
select pg_temp.t('ungranted member learns no owner names',
  (select count(*) = 0 from public.personal_finance_shared_owners()));

-- ------------------------------------------------ shares
select pg_temp.be(1);
select pg_temp.touches('owner shares the estate plan with G', 1, pg_temp.share_sql(1, 5, 'estate_plan'));
select pg_temp.touches('owner shares the estate plan with guest U', 1, pg_temp.share_sql(1, 6, 'estate_plan'));
select pg_temp.touches('owner shares everything with E', 1, pg_temp.share_sql(1, 7, null));
do $$ begin
  begin
    execute pg_temp.share_sql(1, 7, null);
    perform pg_temp.t('sharing everything twice is refused', false);
  exception when unique_violation then
    perform pg_temp.t('sharing everything twice is refused', true);
  end;
end $$;

select pg_temp.be(5);
select pg_temp.t('G sees the shared doc and its object, their share, and no log', pg_temp.sees() = '1|1|0|0|1');
select pg_temp.t('G sees the estate plan, not income',
  (select string_agg(section, ',') = 'estate_plan' from public.personal_finance_documents));
select pg_temp.t('G can learn O''s name',
  (select string_agg(full_name, ',') = 'O' from public.personal_finance_shared_owners()));
select pg_temp.touches('G logs a view of the shared doc', 1, pg_temp.view_sql(:'D1', 5, 'estate_plan'));
select pg_temp.refused('G cannot log a view of an unshared doc', pg_temp.view_sql(:'D2', 5, 'income'));
select pg_temp.refused('G cannot log a view as someone else', pg_temp.view_sql(:'D1', 1, 'estate_plan'));
select pg_temp.refused('G cannot misreport the section', pg_temp.view_sql(:'D1', 5, 'income'));
select pg_temp.refused('G cannot fabricate a share event',
  replace(pg_temp.view_sql(:'D1', 5, 'estate_plan'), 'viewed', 'share_added'));
select pg_temp.refused('G cannot add to O''s vault', pg_temp.doc_sql(:'D3', 1, 'estate_plan'));
select pg_temp.refused('G cannot pass the share on', pg_temp.share_sql(1, 4, 'estate_plan'));
select pg_temp.refused('G cannot widen their own share', pg_temp.share_sql(1, 5, null));
select pg_temp.touches('G deletes 0 documents', 0, 'delete from public.personal_finance_documents');
select pg_temp.touches('G deletes 0 shares', 0, 'delete from public.personal_finance_shares');
select pg_temp.t('G may not write or delete the object',
  not public.can_access_personal_object(:'D1', 'insert')
  and not public.can_access_personal_object(:'D1', 'delete'));
select pg_temp.t('an unknown browser is not known, and names nobody',
  public.claim_personal_finance_device_notice(repeat('g', 43)) = '{"known": false, "due": false, "owner_emails": []}'::jsonb);
select public.register_personal_finance_device(repeat('g', 43));
select public.register_personal_finance_device(repeat('g', 43));  -- again: not logged twice, see the log check
select pg_temp.t('a new browser for G owes an email to O, and only O',
  public.claim_personal_finance_device_notice(repeat('g', 43)) = '{"known": true, "due": true, "owner_emails": ["p42-1@test.local"]}'::jsonb);
select pg_temp.t('a claimed email is not due again at once',
  public.claim_personal_finance_device_notice(repeat('g', 43)) = '{"known": true, "due": false, "owner_emails": []}'::jsonb);
select pg_temp.refused('G cannot read a browser hash', 'select device_hash from public.personal_finance_devices');
reset role;
update public.personal_finance_devices set notice_tried_at = now() - interval '6 minutes' where device_hash = repeat('g', 43);
select pg_temp.be(5);
select pg_temp.t('an email that was never confirmed comes due again',
  (public.claim_personal_finance_device_notice(repeat('g', 43)) ->> 'due')::boolean);
reset role;
update public.personal_finance_devices set notice_tried_at = now() - interval '6 minutes' where device_hash = repeat('g', 43);
select pg_temp.be(5);
select pg_temp.t('the wait doubles after a second failure',
  not (public.claim_personal_finance_device_notice(repeat('g', 43)) ->> 'due')::boolean);
select pg_temp.be(4);
select public.confirm_personal_finance_device_notice(repeat('g', 43));
reset role;
select pg_temp.t('M cannot confirm G''s email', (
  select notice_sent_at is null from public.personal_finance_devices where device_hash = repeat('g', 43)));
select pg_temp.be(5);
select public.confirm_personal_finance_device_notice(repeat('g', 43));
reset role;
update public.personal_finance_devices set notice_tried_at = now() - interval '9 days' where device_hash = repeat('g', 43);
select pg_temp.be(5);
select pg_temp.t('a confirmed email is never due again',
  not (public.claim_personal_finance_device_notice(repeat('g', 43)) ->> 'due')::boolean);
select pg_temp.be(5, 'email');
select pg_temp.t('G on an email link sees nothing', pg_temp.sees() = '0|0|0|0|0');
select pg_temp.t('G on an email link learns no names',
  (select count(*) = 0 from public.personal_finance_shared_owners()));

select pg_temp.be(6);
select pg_temp.t('guest U sees exactly what G does', pg_temp.sees() = '1|1|0|0|1');
select pg_temp.refused('guest U has no vault of their own', pg_temp.doc_sql(:'D3', 6, 'other'));
select pg_temp.refused('guest U cannot share', pg_temp.share_sql(6, 4, null));
select pg_temp.be(7);
select pg_temp.t('E sees both documents', pg_temp.sees() = '2|1|0|0|2');

-- ------------------------------------------------ replacing
select pg_temp.be(1);
select pg_temp.touches('owner starts a replacement', 1,
  pg_temp.doc_sql(:'D3', 1, 'estate_plan', ', replaces_id', format(', %L', :'D1')));
select pg_temp.be(5);
-- The one event G sees from here on is in G's own log: their new browser.
select pg_temp.t('G does not see the unfinished one', pg_temp.sees() = '1|1|1|1|1');
select pg_temp.t('the only log G can read is their own', (
  select bool_and(owner_id = '42000000-0000-0000-0000-000000000005') from public.personal_finance_events));
select pg_temp.be(1);
select pg_temp.touches('owner stores the new version', 1, pg_temp.obj_sql(:'D3'));
select pg_temp.touches('owner finishes the new version', 1, format('select public.finish_personal_finance_upload(%L)', :'D3'));
select pg_temp.t('owner still sees the earlier version', (select count(*) = 3 from public.personal_finance_documents));
select pg_temp.be(5);
select pg_temp.t('G sees only the new version', (
  select string_agg(id::text, ',') = :'D3' from public.personal_finance_documents));
select pg_temp.t('G can no longer reach the earlier file', not public.can_access_personal_object(:'D1', 'select'));
-- M points a document of their own at O's, to try to retire it.
select pg_temp.be(4);
select pg_temp.touches('M starts a "replacement" of O''s document', 1,
  pg_temp.doc_sql(:'D4', 4, 'estate_plan', ', replaces_id', format(', %L', :'D3')));
select pg_temp.touches('M stores a file for it', 1, pg_temp.obj_sql(:'D4'));
select pg_temp.refused('M cannot retire O''s document', format('select public.finish_personal_finance_upload(%L)', :'D4'));

-- ------------------------------------------------ the log
select pg_temp.be(1);
select pg_temp.t('every act is in O''s log', (
  select string_agg(event || ':' || c, ' ' order by event) from (
    select event, count(*) c from public.personal_finance_events group by event) x
  ) = 'new_device:2 replaced:1 share_added:3 uploaded:2 viewed:2');
select pg_temp.refused('nobody updates the log', $$update public.personal_finance_events set event = 'viewed'$$);
select pg_temp.refused('nobody deletes from the log', 'delete from public.personal_finance_events');

-- ------------------------------------------------ revoking and removing
select pg_temp.touches('owner stops sharing with G', 1,
  $$delete from public.personal_finance_shares where grantee_id = '42000000-0000-0000-0000-000000000005'$$);
select pg_temp.be(5);
select pg_temp.t('G is cut off at once', pg_temp.sees() = '0|0|1|1|0');
select pg_temp.refused('G can no longer log a view', pg_temp.view_sql(:'D3', 5, 'estate_plan'));
select pg_temp.be(7);
select public.register_personal_finance_device(repeat('e', 40) || lpad(n::text, 3, '0'))
  from generate_series(1, 10) n;
select pg_temp.refused('an 11th new browser in a day is refused',
  $$select public.register_personal_finance_device(repeat('e', 43))$$);
select pg_temp.t('a browser already known still opens',
  (public.claim_personal_finance_device_notice(repeat('e', 40) || '001') ->> 'known')::boolean);
select pg_temp.be(1);
select pg_temp.touches('owner removes a document', 1,
  format('delete from public.personal_finance_documents where id = %L', :'D2'));
select pg_temp.t('the removal and the revoke are logged, with no document left to point at', (
  select count(*) = 2 from public.personal_finance_events
   where event in ('document_deleted', 'share_revoked') and document_id is null));

-- ------------------------------------------------ what the database holds
reset role;
select pg_temp.t('no finance table has a policy mentioning admins or trust managers', (
  select count(*) = 0 from pg_policies
   where (tablename like 'personal_finance_%' or policyname like 'personal bucket:%')
     and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'is_admin|is_trust_manager'));
select pg_temp.t('anon can run none of the functions', (
  select count(*) = 0 from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%personal_%'
     and has_function_privilege('anon', p.oid, 'execute')));
select pg_temp.t('anon has no rights on any finance table', (
  select bool_and(not has_table_privilege('anon', c.oid, 'select,insert,update,delete'))
    from pg_class c where c.relname like 'personal_finance_%' and c.relkind = 'r'));
select pg_temp.t('the bucket is private and takes only opaque bytes', (
  select not public and allowed_mime_types = array['application/octet-stream']
    from storage.buckets where id = 'personal'));

-- ------------------------------------------------ a deactivated owner
set local session_replication_role = replica;
update public.profiles set deactivated_at = now() where id = '42000000-0000-0000-0000-000000000001';
set local session_replication_role = origin;
select pg_temp.be(7);
select pg_temp.t('deactivated owner: E, who had everything, sees no documents or files',
  (select count(*) = 0 from public.personal_finance_documents)
  and not public.can_access_personal_object(:'D3', 'select'));
select pg_temp.be(1);
select pg_temp.t('deactivated owner sees nothing themself', pg_temp.sees() = '0|0|0|0|0');
reset role;

\o
select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

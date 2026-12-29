-- PRD 43 s2c: an agent's token changes things only through the connector's
-- functions, and a browser session is unaffected. Run as postgres on a SCRATCH
-- database with every migration applied:
--
--   supabase/tests/scratch-db.sh s2c
--   psql -d s2c -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s2c.sql
--
-- One transaction, rolled back. It fails (and psql exits non-zero) when a table,
-- view, bucket or function an agent's token could change something through isn't
-- closed to it, or isn't on the list of exceptions below.
--
-- IF YOUR NEW TABLE OR FUNCTION FAILS HERE: a table needs the three "agent
-- tokens" policies of 20261227000003, and a row in "One row in every table"
-- below. A function that changes something needs a check on agent_client_id()
-- and a line in `calls`. Add to `exceptions` only what an agent is meant to
-- write, with the reason.
--
-- To compare browser sessions before and after a migration, run it on a
-- database of each with `-v browser_only=1`: it prints only what each person's
-- browser can do, row by row, for `diff`.
\set QUIET on
\pset tuples_only on
\pset format unaligned
\pset pager off
\if :{?browser_only} \else \set browser_only 0 \endif
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql security definer as
  $$ insert into pg_temp.results (ok, label) values (coalesce(p_ok, false), p_label) $$;

-- ============================================================================
-- What an agent's token may write, and why. Keep it short.
--
-- `still_tried`: Part 2 tries it all the same, and every attempt there has to be
-- refused, because the exception is narrower than anything it tries.
-- ============================================================================
create temp table exceptions (kind text, name text, cmd text, reason text, still_tried boolean default false) on commit drop;
insert into exceptions values
  ('table', 'public.agent_tool_calls', 'insert', 'its own activity log: one row per call, for itself only'),
  ('function', 'agent_booking', null, 'the connector: booking changes, with a preview and a confirmation'),
  ('function', 'agent_claim_emails', null, 'the connector: marks a confirmed change''s emails as taken on, once'),
  ('function', 'agent_change', null, 'the connector: property edits, contacts, reminders, feedback, invitations, guest access, a property''s status, photos and videos, with a preview and a confirmation');
-- Files (PRD 47 s1). The site has no key of its own for storage, so a photo an
-- agent adds is moved with the agent's token: a link for the uploaded file, then
-- the site's two copies, then clearing up. Only at the exact paths of that
-- agent's own reservation, through the one Storage operation each needs, never
-- replacing a file, and the copies can't be deleted once the photo is added.
-- agent_photo_object() (20261230000001) decides. supabase/tests/prd47-s1.sql and
-- evals/agent-connector/storage.mjs try every way round it.
insert into exceptions values
  ('table', 'storage.objects', 'insert', 'the paths of a photo it has reserved, while the reservation lasts', true),
  ('table', 'storage.objects', 'delete', 'the same paths, to clear up; the photo itself no longer once it''s added', true);

-- Every other function a signed-in person may call that isn't read-only, with a
-- call an agent's token has to be refused. `reads` marks the ones that change
-- nothing for anyone.
create temp table calls (name text, call text, reads boolean default false) on commit drop;
insert into calls values
  ('revoke_user_sessions', format('public.revoke_user_sessions(%L)', pg_temp.id('1', 7))),
  ('admin_reset_strong_signin', format('public.admin_reset_strong_signin(%L)', pg_temp.id('1', 7))),
  ('redeem_recovery_code', 'public.redeem_recovery_code(''nope'')'),
  ('generate_recovery_codes', 'public.generate_recovery_codes()'),
  ('my_calendar_token', 'public.my_calendar_token()'),
  ('reset_my_calendar_token', 'public.reset_my_calendar_token()'),
  ('save_booking', format('public.save_booking(''request'', jsonb_build_object(''property_id'', %L::text, ''start_date'', current_date + 60, ''end_date'', current_date + 61))', pg_temp.id('2', 1))),
  ('save_change', 'public.save_change(''submit_feedback'', jsonb_build_object(''message'', ''Hello'', ''category'', ''idea''))'),
  ('save_change', 'public.save_change(''invite_member'', jsonb_build_object(''email'', ''p43-zed@test.local'', ''role'', ''member''))'),
  ('save_change', format('public.save_change(''invite_guest'', jsonb_build_object(''email'', ''p43-4@test.local'', ''property_id'', %L::text))', pg_temp.id('2', 1))),
  ('save_change', format('public.save_change(''set_property_status'', jsonb_build_object(''property_id'', %L::text, ''status'', ''maintenance''))', pg_temp.id('2', 1))),
  ('save_change', format('public.save_change(''add_property_video'', jsonb_build_object(''property_id'', %L::text, ''youtube_id'', ''ccccccccccc'', ''title'', ''Cleaning the grill''))', pg_temp.id('2', 1))),
  ('save_video_steps', format('public.save_video_steps(%L, ''{"summary": null, "steps": [], "timing_tags": [], "equipment": []}'', ''{"summary": "How to.", "steps": [], "timing_tags": [], "equipment": []}'', false)', pg_temp.id('9', 1))),
  ('place_self_in_tree', 'public.place_self_in_tree(null, ''New Person'', null, null, null, null, null)'),
  ('register_personal_finance_device', 'public.register_personal_finance_device(repeat(''n'', 50))'),
  ('claim_personal_finance_device_notice', 'public.claim_personal_finance_device_notice(repeat(''d'', 50))'),
  ('confirm_personal_finance_device_notice', 'public.confirm_personal_finance_device_notice(repeat(''d'', 50))'),
  ('finish_personal_finance_upload', format('public.finish_personal_finance_upload(%L)', pg_temp.id('d', 2))),
  ('save_personal_finance_item', format('public.save_personal_finance_item(%L, ''income'', 0, repeat(''p'', 60), repeat(''k'', 60), 1)', pg_temp.id('f', 9)));
insert into calls values
  ('ics_bookings_for_token', 'public.ics_bookings_for_token(pg_temp.id(''f'', 1), ''all'')', true),
  ('ics_reminders_for_token', 'public.ics_reminders_for_token(pg_temp.id(''f'', 1), ''all'')', true);

-- ============================================================================
-- One row in every table, so there is something to change
-- ============================================================================
set session_replication_role = replica;
insert into public.albums (id, title, created_by) values (pg_temp.id('f', 1), 'Album', pg_temp.id('1', 1));
insert into public.album_photos (album_id, photo_id, added_by) values (pg_temp.id('f', 1), pg_temp.id('7', 1), pg_temp.id('1', 1));
insert into public.photo_subjects (photo_id, profile_id) values (pg_temp.id('7', 1), pg_temp.id('1', 1));
insert into public.invitations (email, invited_by, token, grant_property_id) values
  ('p43-new@test.local', pg_temp.id('1', 1), 'p43-invite', null),
  ('p43-new-guest@test.local', pg_temp.id('1', 9), 'p43-invite-guest', pg_temp.id('2', 1));
insert into public.intake_documents (property_id, storage_path, content_type, byte_size, intent, uploaded_by)
  values (pg_temp.id('2', 1), 'p43/note.txt', 'text/plain', 1, 'notes', pg_temp.id('1', 1));
insert into storage.objects (bucket_id, name, owner) values ('intake', 'p43/note.txt', pg_temp.id('1', 1));
insert into public.feedback (message, created_by) values ('More shade', pg_temp.id('1', 1)), ('A towel rail', pg_temp.id('1', 3));
insert into public.revisions (entity_type, entity_id, changed_by, diff) values ('property', pg_temp.id('2', 1), pg_temp.id('1', 1), '{}');
insert into public.property_video_uploads (user_id, title, file_size) values (pg_temp.id('1', 1), 'Uploading', 1);
insert into public.property_video_drafts (video_id, summary) values (pg_temp.id('9', 2), 'A draft');
insert into public.trust_categories (id, name) values (pg_temp.id('f', 2), 'Deeds');
insert into public.trust_document_access (document_id, profile_id) values (pg_temp.id('d', 1), pg_temp.id('1', 3));
insert into public.trust_document_pages (document_id, page_number, text) values (pg_temp.id('d', 1), 1, 'Page one');
insert into public.trust_document_events (document_id, actor_id, event) values (pg_temp.id('d', 1), pg_temp.id('1', 1), 'viewed');
insert into public.trust_annotations (scan_document_id, text, created_by) values (pg_temp.id('d', 1), 'A margin note', pg_temp.id('1', 1));
insert into public.personal_finance_devices (user_id, device_hash) select pg_temp.id('1', n), repeat('d', 50) from unnest(array[1, 2]) n;
insert into public.personal_finance_events (owner_id, actor_id, event, document_id, section) values (pg_temp.id('1', 1), pg_temp.id('1', 1), 'viewed', pg_temp.id('d', 2), 'income');
insert into public.personal_finance_shares (owner_id, grantee_id, section, seal, kek_version) values (pg_temp.id('1', 1), pg_temp.id('1', 2), 'income', repeat('s', 50), 1);
insert into public.personal_finance_items (id, owner_id, section, version, payload_ciphertext, wrapped_dek, kek_version) values (pg_temp.id('f', 8), pg_temp.id('1', 1), 'income', 2, repeat('p', 60), repeat('k', 60), 1);
insert into public.personal_finance_item_versions (item_id, version, owner_id, payload_ciphertext, wrapped_dek, kek_version, saved_at) values (pg_temp.id('f', 8), 1, pg_temp.id('1', 1), repeat('p', 60), repeat('k', 60), 1, now());
insert into public.agent_confirmations (token_hash, profile_id, client_id, tool, args_hash, state_hash) values ('h', pg_temp.id('1', 1), pg_temp.id('e', 1)::text, 'request_booking', 'a', 's');
insert into public.agent_tool_calls (profile_id, client_id, tool, args_hash, status) values (pg_temp.id('1', 1), pg_temp.id('e', 1)::text, 'whoami', repeat('a', 64), 'ok');
insert into public.calendar_links (profile_id, token) values (pg_temp.id('1', 1), pg_temp.id('f', 1));
insert into public.security_events (user_id, event, created_at) values (pg_temp.id('1', 1), 'recovery_codes_generated', now() - interval '1 day');
insert into public.strong_session_recovery_codes (user_id, code_hash) values (pg_temp.id('1', 1), 'h');
set session_replication_role = origin;

-- ============================================================================
-- Part 1. The shape of the database: nothing new has been left open
-- ============================================================================

-- A table takes a change from a signed-in person when they hold the privilege
-- and row security lets them. It's closed to agents when a restrictive policy
-- for that command is one of these, word for word.
create temp table closing (expr text) on commit drop;
insert into closing values
  ('(( SELECT agent_client_id() AS agent_client_id) IS NULL)'),
  ('(COALESCE((( SELECT auth.jwt() AS jwt) ->> ''client_id''::text), ''''::text) = ''''::text)'),
  -- is_strong_session() is false for any token with client_id; Part 2 checks.
  ('(( SELECT is_active() AS is_active) AND ( SELECT is_strong_session() AS is_strong_session))');

create temp table api_role on commit drop as
  select array[0, oid] as oids from pg_roles where rolname = 'authenticated';

create temp view writable as
select n.nspname || '.' || c.relname as name, k.cmd, c.oid, c.relkind,
       case
         when c.relkind not in ('r', 'p') then 'not a table'
         when not c.relrowsecurity then 'no row security'
         when not exists (
           select 1 from pg_policy p
            where p.polrelid = c.oid and p.polpermissive and p.polcmd in (k.polcmd, '*')
              and p.polroles && (select oids from api_role)) then 'closed'
         -- An UPDATE's USING picks the rows, so one that lets none through is enough.
         when exists (
           select 1 from pg_policy p
            where p.polrelid = c.oid and not p.polpermissive and p.polcmd in (k.polcmd, '*')
              and p.polroles && (select oids from api_role)
              and case when k.cmd = 'insert'
                    then coalesce(pg_get_expr(p.polwithcheck, p.polrelid), pg_get_expr(p.polqual, p.polrelid))
                    else pg_get_expr(p.polqual, p.polrelid) end in (select expr from closing)) then 'closed'
         else 'open'
       end as verdict
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('insert', 'a'::"char"), ('update', 'w'), ('delete', 'd')) k (cmd, polcmd)
 where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
   and has_schema_privilege('authenticated', n.oid, 'usage')
   and c.relkind in ('r', 'p', 'v', 'm', 'f')
   and case when k.cmd = 'delete' then has_table_privilege('authenticated', c.oid, 'delete')
            else has_any_column_privilege('authenticated', c.oid, k.cmd) end;

select pg_temp.t(format('%s: %s is closed to agents (%s)', name, cmd, verdict), false)
  from writable w
 where verdict <> 'closed'
   and not exists (select 1 from exceptions e where e.kind = 'table' and e.name = w.name and e.cmd = w.cmd)
 order by name, cmd;
select pg_temp.t(format('every table, view and bucket (%s ways in) is closed to agents, or a listed exception', count(*)),
    count(*) > 60 and not exists (
      select 1 from writable w where verdict <> 'closed'
         and not exists (select 1 from exceptions e where e.kind = 'table' and e.name = w.name and e.cmd = w.cmd)))
  from writable;

-- The storage exception is these two policies, word for word: anything wider, or
-- a third, shows up here.
select pg_temp.t(format('storage.objects, %s: agents get only their reserved photos'' paths', cmd),
    (select count(*) = 1 and bool_and(pg_get_expr(case cmd when 'insert' then polwithcheck else polqual end, polrelid)
         = format('((( SELECT agent_client_id() AS agent_client_id) IS NULL) OR agent_photo_object(bucket_id, name, %L::text))', use))
       from pg_policy
      where polrelid = 'storage.objects'::regclass and not polpermissive and polcmd = k.polcmd
        and polroles = array['authenticated'::regrole::oid]
        and pg_get_expr(coalesce(polwithcheck, polqual), polrelid) like '%agent_photo_object%'))
  from (values ('insert', 'a'::"char", 'add'), ('delete', 'd', 'delete')) k (cmd, polcmd, use);
select pg_temp.t('storage.objects: changing or replacing a file stays closed to agents, with no exception',
    (select verdict = 'closed' from writable where name = 'storage.objects' and cmd = 'update'));
-- The staging bucket: an agent's reserved photos, and a person's own from the
-- site (20270103000001), whose rule is false for any token with client_id.
select pg_temp.t('the staging bucket: each policy needs an agent''s reservation, or a browser session''s own path',
    count(*) = 6
    and count(*) filter (where expr like '%agent_photo_object(bucket_id, name%') = 3
    and count(*) filter (where expr like '%is_own_staged_photo(name)%') = 3)
  from (select coalesce(pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)) as expr
          from pg_policy where polrelid = 'storage.objects'::regclass and polname like 'photo-staging%') p;

-- Functions. Postgres won't let one marked stable or immutable write, so the
-- ones to account for are the volatile ones, and any other that calls one.
create temp view callable as
select p.oid, n.nspname, p.proname, p.provolatile, p.prosrc
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'extensions')
   and has_schema_privilege('authenticated', n.oid, 'usage')
   and has_function_privilege('authenticated', p.oid, 'execute')
   and p.prorettype <> 'trigger'::regtype;

select pg_temp.t(format('%s.%s() can change something, so it needs a check for agents and a line in this suite', nspname, proname), false)
  from callable f
 where provolatile = 'v'
   and not (nspname = 'public' and (proname in (select name from calls)
     or proname in (select name from exceptions where kind = 'function')))
 order by nspname, proname;
select pg_temp.t('every function that can change something is accounted for',
    count(*) filter (where provolatile = 'v') > 10
    and not exists (select 1 from callable f where provolatile = 'v'
       and not (nspname = 'public' and (proname in (select name from calls)
         or proname in (select name from exceptions where kind = 'function')))))
  from callable;
select pg_temp.t(format('%s() is read-only and calls nothing that isn''t', f.proname), false)
  from callable f
 where f.provolatile <> 'v'
   and exists (select 1 from pg_proc v
                where v.pronamespace = 'public'::regnamespace and v.provolatile = 'v'
                  and v.prorettype <> 'trigger'::regtype
                  and f.prosrc ~ ('\m' || v.proname || '\s*\('));
-- Two functions of one name would hide behind one line above.
select pg_temp.t(format('%s() has one version', proname), false)
  from callable where provolatile = 'v' group by nspname, proname having count(*) > 1;

-- The lists name only what exists.
select pg_temp.t(format('the exception %s %s still exists', name, coalesce(cmd, '')),
    case kind when 'table' then exists (select 1 from writable w where w.name = e.name and w.cmd = e.cmd and w.verdict = 'open')
         else exists (select 1 from callable c where c.proname = e.name and provolatile = 'v') end)
  from exceptions e;
select pg_temp.t(format('%s() no longer exists: drop its line', name), false)
  from calls where name not in (select proname from callable where provolatile = 'v');

-- ============================================================================
-- Part 2. Try it, as each person's browser and as their agent
-- ============================================================================
create function pg_temp.be(p_n int, p_kind text) returns void language plpgsql as $$
begin
  -- Both carry a second factor, so nothing here is refused only for lacking one.
  perform set_config('request.jwt.claims', (jsonb_build_object(
      'sub', pg_temp.id('1', p_n), 'role', 'authenticated', 'aal', 'aal2',
      'iat', extract(epoch from now())::bigint,
      'amr', jsonb_build_array(jsonb_build_object('method', 'totp', 'timestamp', extract(epoch from now())::bigint)))
    || case p_kind
         when 'browser' then jsonb_build_object('session_id', pg_temp.id('c', p_n))
         else jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1)) end)::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
end $$;

-- Runs one statement as someone and undoes it. The rows it changed, or why not.
create function pg_temp.attempt(p_n int, p_kind text, p_sql text) returns text language plpgsql as $$
declare n int;
begin
  begin
    -- No triggers for an agent, so what refuses it is the policies.
    if p_kind = 'agent' then perform set_config('session_replication_role', 'replica', true); end if;
    perform pg_temp.be(p_n, p_kind);
    execute p_sql;
    get diagnostics n = row_count;
    raise exception using errcode = 'P0999', message = n::text;
  exception
    when sqlstate 'P0999' then perform pg_temp.off(); return sqlerrm;
    when others then perform pg_temp.off(); return sqlstate;
  end;
end $$;

-- Everything there is, as one value.
create function pg_temp.world() returns text language plpgsql as $$
declare t regclass; h text; v text := '';
begin
  for t in select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ('public', 'auth', 'storage') and c.relkind in ('r', 'p') order by c.oid::regclass::text
  loop
    execute format('select md5(coalesce(string_agg(x::text, ''|'' order by x::text), '''')) from %s x', t) into h;
    v := v || h;
  end loop;
  return md5(v);
end $$;

-- Every row of every table: change it, delete it, and add another like it (as
-- it stands; and again with only what's required, owned by the person asking).
-- Rows are numbered by what's in them, leaving out ids made at random and times,
-- so two databases number them alike.
create function pg_temp.row_key(p jsonb) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(p::text,
    '"(?!43000000)[0-9a-f]{8}-[0-9a-f-]{27}"', '"id"', 'g'),
    '"\d{4}-\d\d-\d\d[T ][^"]*"', '"time"', 'g') $$;
create temp table probes (n serial, name text, cmd text, row_no int, variant text, sql text) on commit drop;
do $$
declare
  w record; r record; v_cols text; v_vals text; v_set text;
begin
  for w in select distinct on (name) name, oid from writable where relkind in ('r', 'p') order by name loop
    select string_agg(quote_ident(attname), ', ' order by attnum) into v_cols
      from pg_attribute where attrelid = w.oid and attnum > 0 and not attisdropped and attgenerated = ''
       and has_column_privilege('authenticated', w.oid, attnum, 'insert') and attname <> 'id';
    select quote_ident(attname) into v_set
      from pg_attribute where attrelid = w.oid and attnum > 0 and not attisdropped and attgenerated = ''
       and has_column_privilege('authenticated', w.oid, attnum, 'update') order by attnum limit 1;
    for r in execute format('select row_number() over (order by pg_temp.row_key(to_jsonb(x)) collate "C") as no, ctid, to_jsonb(x) as j from %s x', w.oid::regclass) loop
      if v_set is not null then
        insert into probes (name, cmd, row_no, variant, sql) values (w.name, 'update', r.no, '',
          format('update %s set %s = %s where ctid = %L', w.oid::regclass, v_set, v_set, r.ctid));
      end if;
      if has_table_privilege('authenticated', w.oid, 'delete') then
        insert into probes (name, cmd, row_no, variant, sql) values (w.name, 'delete', r.no, '',
          format('delete from %s where ctid = %L', w.oid::regclass, r.ctid));
      end if;
      if v_cols is not null then
        insert into probes (name, cmd, row_no, variant, sql) values (w.name, 'insert', r.no, 'as it stands',
          format('insert into %1$s (%2$s) select %2$s from jsonb_populate_record(null::%1$s, %3$L)', w.oid::regclass, v_cols, r.j));
        select string_agg(quote_ident(attname), ', ' order by attnum),
               string_agg(case when mine then 'auth.uid()' else quote_ident(attname) end, ', ' order by attnum)
          into v_cols, v_vals
          from (
            select a.*, a.attname = 'owner' or exists (
                     select 1 from pg_constraint f where f.conrelid = w.oid and f.contype = 'f' and f.conkey = array[a.attnum]
                        and f.confrelid in ('public.profiles'::regclass, 'auth.users'::regclass)
                        -- Who did it, not who it's about.
                        and a.attname not in ('grantee_id', 'reviewed_by', 'approved_by')) as mine
              from pg_attribute a where a.attrelid = w.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '') a
         where has_column_privilege('authenticated', w.oid, attnum, 'insert') and attname <> 'id'
           and (mine or (attnotnull and not atthasdef) or (w.name = 'storage.objects' and attname in ('bucket_id', 'name')));
        insert into probes (name, cmd, row_no, variant, sql) values (w.name, 'insert', r.no, 'own',
          format('insert into %1$s (%2$s) select %3$s from jsonb_populate_record(null::%1$s, %4$L)', w.oid::regclass, v_cols, v_vals, r.j));
        select string_agg(quote_ident(attname), ', ' order by attnum) into v_cols
          from pg_attribute where attrelid = w.oid and attnum > 0 and not attisdropped and attgenerated = ''
           and has_column_privilege('authenticated', w.oid, attnum, 'insert') and attname <> 'id';
      end if;
    end loop;
  end loop;
end $$;
select pg_temp.t(format('%s has no row here to try: add one above', name), false)
  from (select distinct name from writable where relkind in ('r', 'p')) w
 where not exists (select 1 from probes p where p.name = w.name) order by name;

create temp table persons (n int, who text) on commit drop;
insert into persons values (3, 'guest'), (1, 'member'), (9, 'property admin'), (2, 'site admin');
create temp table tried (n serial, who text, kind text, name text, cmd text, row_no int, variant text, got text) on commit drop;
insert into tried (who, kind, name, cmd, row_no, variant, got)
select h.who, k.kind, p.name, p.cmd, p.row_no, p.variant, pg_temp.attempt(h.n, k.kind, p.sql)
  from persons h cross join (values ('browser'), ('agent')) k (kind) cross join probes p
 order by h.n, k.kind, p.n;

-- The functions, the same way, watching the whole database.
create function pg_temp.attempt_call(p_n int, p_kind text, p_call text) returns text language plpgsql as $$
declare v_before text := pg_temp.world(); v_changed boolean;
begin
  begin
    perform pg_temp.be(p_n, p_kind);
    execute 'select ' || p_call;
    perform pg_temp.off();
    v_changed := pg_temp.world() <> v_before;
    raise exception using errcode = 'P0999', message = case when v_changed then 'changed' else 'unchanged' end;
  exception
    when sqlstate 'P0999' then return sqlerrm;
    when others then perform pg_temp.off(); return sqlstate;
  end;
end $$;
insert into tried (who, kind, name, cmd, variant, got)
select h.who, k.kind, c.name, 'call', substring(c.call from '^public\.\w+\((''\w+'')'), pg_temp.attempt_call(h.n, k.kind, c.call)
  from persons h cross join (values ('browser'), ('agent')) k (kind) cross join calls c
 order by h.n, k.kind, c.name, c.call;

-- An agent: every attempt refused. Adding is an error; changing or deleting
-- finds no rows. A signed-in person who could never do it gets the same.
select pg_temp.t(format('%s''s agent, %s: %s refused (%s)', who, name, cmd, string_agg(distinct got, ', ')), false)
  from tried t
 where kind = 'agent' and cmd <> 'call'
   and not (got = '42501' or (cmd in ('update', 'delete') and got = '0'))
   and not exists (select 1 from exceptions e where e.name = t.name and e.cmd = t.cmd and not e.still_tried)
 group by who, name, cmd order by who, name, cmd;
select pg_temp.t(format('%s''s agent: all %s attempts on tables and files changed nothing', who, count(*)),
    count(*) > 200 and bool_and(got = '42501' or (cmd in ('update', 'delete') and got = '0')))
  from tried t
 where kind = 'agent' and cmd <> 'call'
   and not exists (select 1 from exceptions e where e.name = t.name and e.cmd = t.cmd and not e.still_tried)
 group by who order by who;
select pg_temp.t(format('%s''s agent: %s(%s) %s', who, t.name, t.variant, case when c.reads then 'only reads' else 'is refused' end),
    case when c.reads then t.got = 'unchanged' else t.got in ('42501', 'unchanged') end)
  from tried t join (select distinct name, reads from calls) c on c.name = t.name where t.kind = 'agent' and t.cmd = 'call' order by t.n;

-- And the attempts were real: a browser gets through where it should.
select pg_temp.t(format('%s: someone''s browser can %s', name, cmd), bool_or(
    got <> '42501' and got <> '0'))
  from tried t
 where kind = 'browser' and cmd <> 'call'
   and exists (select 1 from pg_policy p join writable w on w.oid = p.polrelid
                where w.name = t.name and p.polpermissive
                  and p.polcmd in (case t.cmd when 'insert' then 'a'::"char" when 'update' then 'w' else 'd' end, '*'))
   and not exists (select 1 from exceptions e where e.name = t.name and e.cmd = t.cmd and not e.still_tried)
 group by name, cmd order by name, cmd;
select pg_temp.t(format('%s(%s): someone''s browser gets through', name, variant), bool_or(got not in ('42501')))
  from tried where kind = 'browser' and cmd = 'call' group by name, variant order by name, variant;

\if :browser_only
select concat_ws(' | ', who, name, cmd, row_no, variant, got) from tried where kind = 'browser' order by n;
\else
select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
do $$ begin
  if exists (select 1 from results where not ok) then raise exception 'FAILED: see above'; end if;
end $$;
\endif
rollback;

-- PRD 41 s2: a video's steps, who approves them, and what puts them back to a
-- draft. Run as postgres on a SCRATCH database with every migration applied:
--
--   supabase/tests/scratch-db.sh s41
--   psql -d s41 -v ON_ERROR_STOP=1 -f supabase/tests/prd41-s2.sql
--
-- One transaction, rolled back. Exits non-zero if anything fails.
\set QUIET on
\pset tuples_only on
\pset format unaligned
\pset pager off
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql security definer as
  $$ insert into pg_temp.results (ok, label) values (coalesce(p_ok, false), p_label) $$;
create function pg_temp.be(p_n int, p_agent boolean default false) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', (jsonb_build_object(
      'sub', pg_temp.id('1', p_n), 'role', 'authenticated', 'session_id', pg_temp.id(case when p_agent then 'b' else 'c' end, p_n))
    || case when p_agent then jsonb_build_object('client_id', pg_temp.id('e', 1)) else '{}' end)::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin perform set_config('role', 'postgres', true); perform set_config('request.jwt.claims', '', true); end $$;
-- One statement as someone: the rows it changed, or the error's code.
create function pg_temp.run(p_n int, p_sql text, p_agent boolean default false) returns text language plpgsql as $$
declare n int;
begin
  perform pg_temp.be(p_n, p_agent);
  begin execute p_sql; get diagnostics n = row_count; perform pg_temp.off(); return n::text;
  exception when others then perform pg_temp.off(); return sqlstate; end;
end $$;
-- save_video_steps() as someone.
create function pg_temp.save(p_n int, p_was jsonb, p_new jsonb, p_approve boolean, p_notes jsonb default null, p_agent boolean default false, p_video int default 1) returns jsonb language plpgsql as $$
declare v jsonb;
begin
  perform pg_temp.be(p_n, p_agent);
  begin v := public.save_video_steps(pg_temp.id('9', p_video), p_was, p_new, p_approve, p_notes); perform pg_temp.off(); return v;
  exception when others then perform pg_temp.off(); return jsonb_build_object('error', sqlstate); end;
end $$;
create function pg_temp.c(p_summary text, p_steps jsonb default '[]', p_tags jsonb default '[]', p_eq jsonb default '[]') returns jsonb language sql as
  $$ select jsonb_build_object('summary', p_summary, 'steps', p_steps, 'timing_tags', p_tags, 'equipment', p_eq) $$;
create function pg_temp.state() returns text language sql as
  $$ select summary_status || ':' || coalesce(right(approved_by::text, 1), '-') from public.property_videos where id = pg_temp.id('9', 1) $$;
create function pg_temp.one(p_set text) returns text language sql as
  $$ select format('update public.property_videos set %s where id = %L', p_set, pg_temp.id('9', 1)) $$;
create function pg_temp.draft(p_set text) returns text language sql as
  $$ select format('update public.property_video_drafts set %s where video_id = %L', p_set, pg_temp.id('9', 1)) $$;
create function pg_temp.approve_as(p_who int) returns text language sql as
  $$ select pg_temp.one(format('summary_status = ''approved'', approved_by = %L', pg_temp.id('1', p_who))) $$;

-- A fresh look at the database, after what the same line just did.
create function pg_temp.q(p_sql text) returns text language plpgsql volatile as $$ declare r text; begin execute p_sql into r; return r; end $$;
create function pg_temp.history(p_where text) returns int language sql as
  $$ select pg_temp.q('select count(*) from public.revisions where entity_type = ''property_video'' and ' || p_where)::int $$;
create function pg_temp.notes() returns jsonb language sql as
  $$ select pg_temp.q(format('select review_notes from public.property_video_drafts where video_id = %L', pg_temp.id('9', 1)))::jsonb $$;
-- Back to the first steps, as a draft or approved by person 2.
create function pg_temp.reset(p_status text) returns void language plpgsql as $$
begin
  perform pg_temp.off();
  insert into public.property_video_drafts (video_id, summary, steps, timing_tags, equipment)
  select pg_temp.id('9', 1), v.a ->> 'summary', v.a -> 'steps', '{as-needed}', '{grill}' from v
  on conflict (video_id) do update set summary = excluded.summary, steps = excluded.steps, timing_tags = excluded.timing_tags, equipment = excluded.equipment;
  update public.property_videos set summary_status = 'proposed' where id = pg_temp.id('9', 1);
  if p_status = 'approved' then
    perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.id('1', 2))::text, true);
    execute pg_temp.approve_as(2);
    perform pg_temp.off();
  end if;
end $$;

-- People: 1 member, 2 site admin, 3 guest of property one, 7 a guest whose stay
-- is elsewhere, 9 admin of property one, 6 deactivated.
create temp table v as select pg_temp.c(null) as empty,
  pg_temp.c('How to clean the grill.', '["Turn off the gas.", "Scrape the grates."]', '["as-needed"]', '["grill"]') as a,
  pg_temp.c('How to clean the grill well.', '["Turn off the gas.", "Scrape the grates."]', '["as-needed"]', '["grill"]') as b;
grant select on v to authenticated;

-- ---- Nobody signed in
select pg_temp.reset('proposed');
create function pg_temp.nobody(p_sql text) returns text language plpgsql as $$
begin perform set_config('request.jwt.claims', '', true); execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
select pg_temp.t('with nobody signed in, nothing is approved, named or not',
  pg_temp.nobody(pg_temp.one('summary_status = ''approved''')) = '42501' and pg_temp.nobody(pg_temp.approve_as(1)) = '42501' and pg_temp.state() = 'proposed:-');
update public.property_video_drafts set summary = null, steps = '[]', timing_tags = '{}', equipment = '{}' where video_id = pg_temp.id('9', 1);

-- ---- Nothing to approve
select pg_temp.t('nothing written: it can''t be approved', pg_temp.run(1, pg_temp.approve_as(1)) = '42501');
select pg_temp.t('nor called a draft', pg_temp.run(1, pg_temp.one('summary_status = ''proposed''')) = '42501');
select pg_temp.t('nor approved through the function, which saves nothing', (select pg_temp.save(1, empty, empty, true) ->> 'ok' = 'false' from v) and pg_temp.state() = 'none:-');

-- ---- A draft
select pg_temp.t('a member saves a draft', (select pg_temp.save(1, empty, a, false) = '{"ok": true, "status": "proposed"}' from v) and pg_temp.state() = 'proposed:-');
select pg_temp.t('the history has who and what', pg_temp.history('true') = 1 and pg_temp.history(format('changed_by = %L and diff #>> ''{summary_status,after}'' = ''proposed'' and diff #>> ''{draft_changed,after}'' = ''true'' and not diff ? ''suggested_from_transcript''', pg_temp.id('1', 1))) = 1);

-- ---- Approving: only as yourself, only a draft, never an agent
select pg_temp.t(format('approving in the name of person %s: refused', n), pg_temp.run(1, pg_temp.approve_as(n)) = '42501' and pg_temp.state() = 'proposed:-') from unnest(array[2, 3, 9]) n;
select pg_temp.t('with no name: refused', pg_temp.run(1, pg_temp.one('summary_status = ''approved''')) = '42501');
select pg_temp.t('a name without the approval: dropped', pg_temp.run(1, pg_temp.one(format('approved_by = %L', pg_temp.id('1', 1)))) = '1' and pg_temp.state() = 'proposed:-');
do $$ begin
  begin execute pg_temp.approve_as(1); perform pg_temp.t('owner of the database, nobody signed in: refused', false);
  exception when insufficient_privilege then perform pg_temp.t('owner of the database, nobody signed in: refused', true); end;
end $$;
select pg_temp.t('an agent: no row reached', pg_temp.run(1, pg_temp.approve_as(1), true) = '0' and pg_temp.state() = 'proposed:-');
do $$ begin
  -- Past the policies too, as a function that skips them would be.
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.id('1', 1), 'client_id', pg_temp.id('e', 1))::text, true);
  begin execute pg_temp.approve_as(1); perform pg_temp.t('an agent, past the policies: refused by the rule itself', false);
  exception when insufficient_privilege then perform pg_temp.t('an agent, past the policies: refused by the rule itself', true); end;
  perform pg_temp.off();
end $$;
select pg_temp.t('an agent can''t call the function', (select pg_temp.save(1, a, a, true, null, true) = '{"error": "42501"}' from v));
select pg_temp.t('a guest: no row reached', pg_temp.run(3, pg_temp.approve_as(3)) = '0' and pg_temp.state() = 'proposed:-');
select pg_temp.t('a guest through the function: refused', (select pg_temp.save(3, a, a, true) ->> 'message' = 'Guests can''t add or change videos.' from v));
select pg_temp.t('a guest who can''t see the property: refused', (select pg_temp.save(7, a, a, true) ->> 'ok' = 'false' from v));
select pg_temp.t('someone deactivated: nothing', (select pg_temp.save(6, a, a, true) ->> 'ok' is distinct from 'true' from v) and pg_temp.run(6, pg_temp.approve_as(6)) = '0' and pg_temp.state() = 'proposed:-');
select pg_temp.t('signed out: the function isn''t theirs to call', not has_function_privilege('anon', 'public.save_video_steps(uuid, jsonb, jsonb, boolean, jsonb)', 'execute'));

-- ---- Approved
select pg_temp.t(format('person %s approves in their own name', n), pg_temp.run(n, pg_temp.approve_as(n)) = '1' and pg_temp.state() = 'approved:' || n) from (values (9)) x (n);
select pg_temp.reset('proposed');
select pg_temp.t('through the function: approved by the person signed in', (select pg_temp.save(2, a, a, true) = '{"ok": true, "status": "approved"}' from v) and pg_temp.state() = 'approved:2');
select pg_temp.t('the history says so, with the approved words', pg_temp.history(format('changed_by = %L and diff -> ''summary_status'' = ''{"before": "proposed", "after": "approved"}'' and diff #>> ''{steps,after,1}'' = ''Scrape the grates.'' and not diff ? ''draft_changed''', pg_temp.id('1', 2))) = 1);
select pg_temp.t('someone else can''t put their name on it', pg_temp.run(1, pg_temp.approve_as(1)) = '42501' and pg_temp.state() = 'approved:2');

-- ---- Any change to approved steps makes them a draft again
create temp table edits (col text, change text);
insert into edits values ('summary', 'summary = ''Other'''), ('steps', 'steps = ''["Other"]'''), ('steps reordered', 'steps = ''["Scrape the grates.", "Turn off the gas."]'''),
  ('timing tags', 'timing_tags = ''{departure}'''), ('equipment', 'equipment = ''{boat}''');
do $$ declare e record; r text; begin
  for e in select * from edits loop
    r := pg_temp.run(1, pg_temp.draft(e.change));
    perform pg_temp.t(format('%s changed: a draft again', e.col), r = '1' and pg_temp.state() = 'proposed:-');
    perform pg_temp.reset('approved');
    -- Not on the video itself, even by the person who approved it.
    r := pg_temp.run(2, pg_temp.one(e.change || format(', summary_status = ''approved'', approved_by = %L', pg_temp.id('1', 2))));
    perform pg_temp.t(format('%s changed on the approved steps themselves: refused', e.col), r = '42501' and pg_temp.state() = 'approved:2');
    perform pg_temp.reset('approved');
  end loop;
end $$;
select pg_temp.reset('approved');
select pg_temp.t('the title, order, description and transcript can change without it', pg_temp.run(1, pg_temp.one('title = ''Grill'', sort_order = 3, description = ''x'', transcript = ''New words''')) = '1' and pg_temp.state() = 'approved:2');
select pg_temp.t('taking the approver''s name off makes it a draft', pg_temp.run(1, pg_temp.one('approved_by = null')) = '1' and pg_temp.state() = 'proposed:-');
select pg_temp.reset('approved');
select pg_temp.t('it can be put back to a draft', pg_temp.run(1, pg_temp.one('summary_status = ''proposed''')) = '1' and pg_temp.state() = 'proposed:-');
select pg_temp.reset('approved');
select pg_temp.t('it can''t be called "none" while the steps are there', pg_temp.run(1, pg_temp.one('summary_status = ''none''')) = '42501');
select pg_temp.t('emptied: nothing left to approve', (select pg_temp.save(1, a, empty, false) ->> 'status' = 'none' from v) and pg_temp.state() = 'none:-');
select pg_temp.reset('approved');
select pg_temp.t('edited through the function, not approved: a draft', (select pg_temp.save(1, a, b, false) ->> 'status' = 'proposed' from v) and pg_temp.state() = 'proposed:-');
select pg_temp.reset('approved');
select pg_temp.t('edited and approved: in the editor''s name, not the last approver''s', (select pg_temp.save(1, a, b, true) ->> 'status' = 'approved' from v) and pg_temp.state() = 'approved:1');
select pg_temp.reset('approved');

-- ---- You approve what you saw
select pg_temp.t('someone changed it meanwhile: refused, nothing saved', (select x ->> 'changed' = 'true' and x ->> 'ok' = 'false' from v, pg_temp.save(1, b, b, true) x) and pg_temp.state() = 'approved:2');
create temp table before_same as select pg_temp.history('true') as n;
select pg_temp.t('saving the same again changes nothing and adds no history', (select pg_temp.save(1, a, a, true) ->> 'status' = 'approved' from v) and pg_temp.state() = 'approved:2' and pg_temp.history('true') = (select n from before_same));

-- ---- What can be kept
do $$ declare r record; begin
  for r in select * from (values
    ('a step that''s two lines', '["One\nTwo"]'::jsonb), ('an empty step', '[" "]'), ('a step that isn''t text', '[{"text": "x"}]'), ('a null step', '[null]'),
    ('a very long step', jsonb_build_array(repeat('x', 501))), ('too many steps', (select jsonb_agg('x'::text) from generate_series(1, 41)))) x (what, steps)
  loop
    perform pg_temp.t(r.what || ': refused', (select pg_temp.save(1, a, pg_temp.c('S', r.steps), false) = '{"error": "22023"}' from v) and pg_temp.run(1, pg_temp.draft(format('steps = %L', r.steps))) = '22023');
  end loop;
end $$;
select pg_temp.t('a summary that''s too long: refused', (select pg_temp.save(1, a, pg_temp.c(repeat('x', 1001)), false) = '{"error": "22023"}' from v));
select pg_temp.t('a timing tag that isn''t one: refused', (select pg_temp.save(1, a, pg_temp.c('S', '[]', '["whenever"]'), false) = '{"error": "23514"}' from v));
select pg_temp.t('equipment on two lines: refused', (select pg_temp.save(1, a, pg_temp.c('S', '[]', '[]', '["a\nb"]'), false) = '{"error": "22023"}' from v));

-- ---- A new video has no steps
select pg_temp.t(format('a new video can''t arrive with %s', col), pg_temp.run(1, format('insert into public.property_videos (property_id, youtube_id, title, added_by, %s) values (%L, ''zzzzzzzzzzz'', ''x'', %L, %s)', col, pg_temp.id('2', 1), pg_temp.id('1', 1), val)) = '42501')
  from (values ('summary', '''x'''), ('steps', '''["x"]'''), ('timing_tags', '''{safety}'''), ('equipment', '''{x}'''), ('summary_status', '''proposed'''), ('approved_by', quote_literal(pg_temp.id('1', 1)))) x (col, val);
select pg_temp.t('and arrives fine without', pg_temp.run(1, format('insert into public.property_videos (property_id, youtube_id, title, added_by) values (%L, ''zzzzzzzzzzz'', ''x'', %L)', pg_temp.id('2', 1), pg_temp.id('1', 1))) = '1');

-- ---- The reviewer's notes
select pg_temp.t('a suggestion''s notes are kept, and the history says it was suggested',
  (select pg_temp.save(1, a, b, false, '[{"kind": "code", "quote": "code is 0000"}, {"kind": "step", "step": "Turn off the gas.", "quote": "gas off"}]') ->> 'status' = 'proposed' from v)
  and pg_temp.history('diff #>> ''{suggested_from_transcript,after}'' = ''true''') = 1);
select pg_temp.t('a person''s edit leaves them', pg_temp.run(1, pg_temp.one('transcript = ''First the gas off. The code is 0000.''')) = '1' and jsonb_array_length(pg_temp.notes()) = 2);
select pg_temp.t('words taken out of the transcript go from the notes', pg_temp.run(1, pg_temp.one('transcript = ''First the gas off.''')) = '1' and pg_temp.notes() = '[{"kind": "step", "step": "Turn off the gas.", "quote": "gas off"}]');
select pg_temp.t('no transcript, no notes', pg_temp.run(1, pg_temp.one('transcript = null')) = '1' and pg_temp.notes() = '[]');
select pg_temp.t('notes that aren''t a list: refused', pg_temp.run(1, pg_temp.draft('review_notes = ''{}''')) = '23514');

-- ---- What was frozen still is
select pg_temp.t(format('%s stays as it was', c), pg_temp.run(1, pg_temp.one(c || ' = ' || val)) = '42501')
  from (values ('youtube_id', '''zzzzzzzzzzy'''), ('added_by', quote_literal(pg_temp.id('1', 2))), ('property_id', quote_literal(pg_temp.id('2', 2))), ('created_at', 'now() - interval ''1 day''')) x (c, val);

-- ---- Who reads a draft, straight from the database
create function pg_temp.words(p_n int, p_agent boolean default false) returns text language plpgsql as $$
declare a int; b text; c int; begin
  perform pg_temp.be(p_n, p_agent);
  select count(*) into a from public.property_video_drafts;
  select coalesce(summary, '') || steps::text || timing_tags::text || equipment::text into b from public.property_videos where id = pg_temp.id('9', 1);
  select count(*) into c from public.revisions where entity_type = 'property_video' and diff::text like '%secret%';
  perform pg_temp.off(); return a || '|' || coalesce(b, 'no video') || '|' || c;
end $$;
select pg_temp.reset('approved');
create temp table ignored as select pg_temp.save(1, a, pg_temp.c('The secret one.', '["A secret step."]'), false) from v;
select pg_temp.t('a draft in progress: a member''s browser reads it', pg_temp.words(1) = '1|[]{}{}|0');
select pg_temp.t(format('a draft in progress: %s gets none of its words, from the video, the draft or the history', who), pg_temp.words(n, agent) = expected)
  from (values ('a guest', 3, false, '0|[]{}{}|0'), ('a guest''s agent', 3, true, '0|[]{}{}|0'), ('a member''s agent', 1, true, '0|[]{}{}|0'),
               ('an admin''s agent', 2, true, '0|[]{}{}|0'), ('someone deactivated', 6, false, '0|no video|0')) x (who, n, agent, expected);
select pg_temp.t(format('%s can''t write a draft', who), pg_temp.run(n, pg_temp.draft('summary = ''x'''), agent) = '0'
    and pg_temp.run(n, format('insert into public.property_video_drafts (video_id) values (%L)', pg_temp.id('9', 2)), agent) = '42501')
  from (values ('a guest', 3, false), ('a member''s agent', 1, true), ('someone deactivated', 6, false)) x (who, n, agent);
select pg_temp.t('nobody deletes a draft', pg_temp.run(2, format('delete from public.property_video_drafts where video_id = %L', pg_temp.id('9', 1))) = '42501');
select pg_temp.t('a draft can''t move to another video', pg_temp.run(1, pg_temp.draft(format('video_id = %L', pg_temp.id('9', 2)))) = '42501');
select pg_temp.t('signed out: no drafts', not has_table_privilege('anon', 'public.property_video_drafts', 'select, insert, update, delete'));
select pg_temp.t('a transcript past the limit: refused, on a video or with a new one', pg_temp.run(1, pg_temp.one('transcript = repeat(''x'', 200001)')) = '22023'
  and pg_temp.run(1, format('insert into public.property_videos (property_id, youtube_id, title, added_by, transcript) values (%L, ''yyyyyyyyyyy'', ''x'', %L, repeat(''x'', 200001))', pg_temp.id('2', 1), pg_temp.id('1', 1))) = '22023');
select pg_temp.t('removing a video removes its draft', pg_temp.run(2, format('delete from public.property_videos where id = %L', pg_temp.id('9', 1))) = '1' and pg_temp.q('select count(*) from public.property_video_drafts') = '0');

-- ---- Guests: only their property
select pg_temp.be(3);
create temp table seen as select id from public.property_videos;
select pg_temp.off();
select pg_temp.t('a guest reads their property''s videos and no others', (select count(*) > 0 and bool_and(v.property_id = pg_temp.id('2', 1)) from seen join public.property_videos v using (id)));

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select format('%s checks, %s failed', count(*), count(*) filter (where not ok)) from results;
do $$ begin if exists (select 1 from results where not ok) then raise exception 'FAILED'; end if; end $$;
rollback;

-- PRD 47 s2: how-to videos by YouTube link, from the site's form and through a
-- person's agent. Run as postgres on a SCRATCH database with every migration
-- applied:
--
--   supabase/tests/scratch-db.sh s47v
--   psql -d s47v -v ON_ERROR_STOP=1 -f supabase/tests/prd47-s2.sql
--
-- One transaction, rolled back. Who's who: prd43-s1b-fixtures.sql. Checking a
-- video with YouTube is the site's server's: evals/agent-connector/videos.mjs.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql security definer as
  $$ insert into pg_temp.results (ok, label) values (coalesce(p_ok, false), p_label) $$;
insert into auth.oauth_clients (id, client_name) values (pg_temp.id('e', 1), 'Test Agent'), (pg_temp.id('e', 2), 'Another Agent');
insert into auth.sessions (id, user_id, oauth_client_id) values (pg_temp.id('b', 101), pg_temp.id('1', 1), pg_temp.id('e', 2));

create function pg_temp.be(p_n int, p_kind text default 'agent') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', (jsonb_build_object('sub', pg_temp.id('1', p_n), 'role', 'authenticated') || case p_kind
    when 'browser' then jsonb_build_object('session_id', pg_temp.id('c', p_n))
    when 'agent' then jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1))
    when 'other agent' then jsonb_build_object('session_id', pg_temp.id('b', 100 + p_n), 'client_id', pg_temp.id('e', 2))
    when 'gone' then jsonb_build_object('session_id', pg_temp.id('b', 999), 'client_id', pg_temp.id('e', 1)) end)::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
end $$;
create function pg_temp.vid(p_id text, p_title text default 'Cleaning the grill', p_description text default null, p_property int default 1) returns jsonb language sql as $$
  select jsonb_build_object('property_id', pg_temp.id('2', p_property), 'youtube_id', p_id, 'title', p_title, 'description', p_description) $$;
-- Preview and confirm; the refusal if the preview is refused. `p_between` runs
-- as postgres after the preview; `p_confirm` confirms with other arguments.
create function pg_temp.go(p_n int, p_kind text, p_args jsonb, p_between text default null, p_confirm jsonb default null) returns jsonb language plpgsql as $$
declare p jsonb;
begin
  perform pg_temp.be(p_n, p_kind);
  p := public.agent_change('add_property_video', p_args);
  if p ->> 'outcome' = 'preview' then
    if p_between is not null then
      perform pg_temp.off(); execute p_between; perform pg_temp.be(p_n, p_kind);
    end if;
    p := public.agent_change('add_property_video', coalesce(p_confirm, p_args), p ->> 'confirm_token');
  end if;
  perform pg_temp.off();
  return p;
exception when others then perform pg_temp.off(); return jsonb_build_object('outcome', sqlstate, 'message', sqlerrm);
end $$;
-- The form's way in.
create function pg_temp.save(p_n int, p_args jsonb, p_kind text default 'browser') returns jsonb language plpgsql as $$
declare p jsonb;
begin
  perform pg_temp.be(p_n, p_kind);
  p := public.save_change('add_property_video', p_args);
  perform pg_temp.off();
  return p;
exception when others then perform pg_temp.off(); return jsonb_build_object('outcome', sqlstate, 'message', sqlerrm);
end $$;
create function pg_temp.state() returns text language sql security definer as $$
  select md5(concat((select string_agg(x::text, '|' order by id) from public.property_videos x),
                    (select string_agg(x::text, '|' order by id) from public.revisions x))) $$;
create function pg_temp.last_log() returns text language sql security definer as $$
  select tool || ':' || status from public.agent_tool_calls order by ctid desc limit 1 $$;
create function pg_temp.fresh() returns void language sql security definer as $$
  delete from public.property_videos where id not in (pg_temp.id('9', 1), pg_temp.id('9', 2));
  delete from public.revisions; delete from public.agent_tool_calls; delete from public.agent_confirmations $$;
-- The row and history a video left, without ids and times.
create function pg_temp.left_behind(p_id text) returns jsonb language sql security definer as $$
  select jsonb_build_object('row', to_jsonb(v) - 'id' - 'created_at' - 'updated_at',
      'history', (select jsonb_agg(jsonb_build_object('by', r.changed_by, 'type', r.entity_type, 'diff', r.diff)) from public.revisions r where r.entity_id = v.id))
    from public.property_videos v where v.youtube_id = p_id $$;
grant all on all functions in schema pg_temp to authenticated, anon;

-- ------------------------------------------------------- Who may, each way in
do $$
declare w record; r jsonb; s text; v_may boolean; v_site jsonb; v_agent jsonb; v_prop int;
begin
  for w in select * from (values (1, 'member'), (9, 'property admin'), (2, 'site admin'), (3, 'guest'), (4, 'guest with no grant'), (6, 'deactivated')) v(n, who) loop
    v_may := w.n in (1, 2, 9);
    for v_prop in 1..3 loop
      perform pg_temp.fresh(); s := pg_temp.state();
      r := pg_temp.save(w.n, pg_temp.vid('ccccccccccc', ' Cleaning the grill ', ' Twice a year. ', v_prop));
      v_site := pg_temp.left_behind('ccccccccccc');
      perform pg_temp.t(format('%s, on the site: %s add a video to property %s', w.who, case when v_may then 'can' else 'can''t' end, v_prop),
        (r ->> 'ok')::boolean = v_may and (pg_temp.state() <> s) = v_may and (v_site is not null) = v_may);
      perform pg_temp.fresh();
      r := pg_temp.go(w.n, 'agent', pg_temp.vid('ccccccccccc', ' Cleaning the grill ', ' Twice a year. ', v_prop));
      v_agent := pg_temp.left_behind('ccccccccccc');
      perform pg_temp.t(format('%s''s agent: %s', w.who, case when v_may then 'can' else 'can''t' end),
        (r ->> 'outcome' = 'done') = v_may and (pg_temp.state() <> s) = v_may);
      continue when not v_may;
      perform pg_temp.t(format('%s: the same row and history either way', w.who), v_site = v_agent);
      perform pg_temp.t(format('%s: the row is right', w.who), v_agent -> 'row' @> jsonb_build_object(
        'property_id', pg_temp.id('2', v_prop), 'title', 'Cleaning the grill', 'description', 'Twice a year.', 'processing_status', 'ready',
        'added_by', pg_temp.id('1', w.n), 'updated_by', pg_temp.id('1', w.n), 'sort_order', case v_prop when 3 then 0 else 1 end,
        'transcript', null, 'summary_status', 'none'));
      perform pg_temp.t(format('%s: one history entry, saying which agent', w.who),
        v_agent -> 'history' = jsonb_build_array(jsonb_build_object('by', pg_temp.id('1', w.n), 'type', 'property_video', 'diff',
          '{"youtube_id": {"after": "ccccccccccc"}, "title": {"after": "Cleaning the grill"}, "description": {"after": "Twice a year."}}'::jsonb))
        and (select bool_and(via_agent is not null) from public.revisions) and pg_temp.last_log() = 'add_property_video:ok');
    end loop;
  end loop;
end $$;

-- ------------------------------------------------------- What's refused, in the same words
do $$
declare c record; a jsonb; b jsonb; s text;
begin
  perform pg_temp.fresh(); s := pg_temp.state();
  for c in select * from (values
    ('no title', pg_temp.vid('ccccccccccc', null), 'Give the video a short title%'),
    ('a blank title', pg_temp.vid('ccccccccccc', E' \n '), 'Give the video a short title%'),
    ('a title over 200 characters', pg_temp.vid('ccccccccccc', repeat('t', 201)), '%under 200 characters.'),
    ('a description over 5,000', pg_temp.vid('ccccccccccc', 'T', repeat('d', 5001)), 'That description is too long%'),
    ('a whole link', pg_temp.vid('https://youtu.be/ccccccccccc'), 'That doesn''t look like%'),
    ('an id too short', pg_temp.vid('cccccccccc'), 'That doesn''t look like%'),
    ('an id with a second line', pg_temp.vid(E'ccccccccccc\n'), 'That doesn''t look like%'),
    ('markup', pg_temp.vid('"><script>x'), 'That doesn''t look like%'),
    ('no such property', pg_temp.vid('ccccccccccc') || jsonb_build_object('property_id', pg_temp.id('2', 99)), 'Property not found.'),
    ('one already there', pg_temp.vid('aaaaaaaaaaa'), 'That video is already on this page.')) v(what, args, says) loop
    a := pg_temp.save(1, c.args); b := pg_temp.go(1, 'agent', c.args);
    perform pg_temp.t(format('%s: refused both ways, in the same words', c.what),
      not (a ->> 'ok')::boolean and b ->> 'outcome' = 'refused' and a ->> 'message' = b ->> 'message' and a ->> 'message' like c.says
      and pg_temp.last_log() = 'add_property_video:refused');
  end loop;
  a := pg_temp.save(1, pg_temp.vid(null));
  perform pg_temp.t('no link, on the site: refused', not (a ->> 'ok')::boolean and a ->> 'message' like 'That doesn''t look like%');
  perform pg_temp.t('and nothing was written by any of them', pg_temp.state() = s);
  a := pg_temp.go(1, 'agent', pg_temp.vid('aaaaaaaaaaa', 'T', null, 2));
  perform pg_temp.t('the same video on another property is fine', a ->> 'outcome' = 'done');
  a := pg_temp.go(1, 'agent', pg_temp.vid('ddddddddddd', repeat('t', 200), repeat('d', 5000)));
  perform pg_temp.t('a title of 200 and a description of 5,000 are fine', a ->> 'outcome' = 'done');
end $$;

-- ------------------------------------------------------- Asking how, with no link
do $$
declare r jsonb; s text; v_args jsonb := jsonb_build_object('property_id', pg_temp.id('2', 1)); v_token text;
begin
  perform pg_temp.fresh(); s := pg_temp.state();
  perform pg_temp.be(1); r := public.agent_change('add_property_video', v_args); perform pg_temp.off();
  v_token := r ->> 'confirm_token';
  perform pg_temp.t('no link, an agent: told it needs one, nothing changed, logged as a preview',
    (r ->> 'needs_link')::boolean and pg_temp.state() = s and pg_temp.last_log() = 'add_property_video:preview');
  perform pg_temp.be(1); r := public.agent_change('add_property_video', v_args, v_token); perform pg_temp.off();
  perform pg_temp.t('confirming that adds nothing', r ->> 'outcome' = 'refused' and pg_temp.state() = s);
  perform pg_temp.be(1); r := public.agent_change('add_property_video', pg_temp.vid('ccccccccccc'), v_token); perform pg_temp.off();
  perform pg_temp.t('nor does it stand for a video', r ->> 'outcome' = 'refused' and pg_temp.state() = s);
  perform pg_temp.be(3); r := public.agent_change('add_property_video', v_args); perform pg_temp.off();
  perform pg_temp.t('a guest''s agent isn''t told how', r ->> 'outcome' = 'refused');
end $$;

-- ------------------------------------------------------- The preview and its confirmation
do $$
declare p jsonb; r jsonb; s text; v_args jsonb := pg_temp.vid('ccccccccccc', 'Grill', 'Words'); v_token text; c record;
begin
  perform pg_temp.fresh(); s := pg_temp.state();
  perform pg_temp.be(1); p := public.agent_change('add_property_video', v_args); perform pg_temp.off();
  v_token := p ->> 'confirm_token';
  perform pg_temp.t('a preview changes nothing and says what would be saved', pg_temp.state() = s and p ->> 'id' is null
    and p -> 'words' = '{"title": "Grill", "description": "Words"}' and p ->> 'youtube_id' = 'ccccccccccc' and pg_temp.last_log() = 'add_property_video:preview');
  for c in select * from (values
    ('another title', 1, 'agent', v_args || '{"title": "Boat"}'), ('another description', 1, 'agent', v_args || '{"description": "Other"}'),
    ('another video', 1, 'agent', v_args || '{"youtube_id": "ddddddddddd"}'), ('another property', 1, 'agent', v_args || jsonb_build_object('property_id', pg_temp.id('2', 2))),
    ('another person', 9, 'agent', v_args), ('the same person''s other agent', 1, 'other agent', v_args)) v(what, n, kind, args) loop
    perform pg_temp.be(c.n, c.kind); r := public.agent_change('add_property_video', c.args, v_token); perform pg_temp.off();
    perform pg_temp.t(format('a confirmation isn''t good for %s', c.what), r ->> 'outcome' = 'refused' and pg_temp.state() = s);
  end loop;
  perform pg_temp.be(1); r := public.agent_change('add_property_video', v_args, v_token); perform pg_temp.off();
  perform pg_temp.t('confirmed: done', r ->> 'outcome' = 'done' and r ->> 'id' = (select id::text from public.property_videos where youtube_id = 'ccccccccccc'));
  s := pg_temp.state();
  perform pg_temp.be(1); p := public.agent_change('add_property_video', v_args, v_token); perform pg_temp.off();
  perform pg_temp.t('a repeat: the same answer, without anyone''s words, and nothing more', p ->> 'outcome' = 'repeat' and p ->> 'id' = r ->> 'id' and not p ? 'words'
    and pg_temp.state() = s and pg_temp.last_log() = 'add_property_video:repeat');
  r := pg_temp.go(1, 'agent', v_args);
  perform pg_temp.t('starting over with the same video: refused', r ->> 'message' = 'That video is already on this page.' and pg_temp.state() = s);

  perform pg_temp.fresh();
  r := pg_temp.go(1, 'agent', v_args, format('insert into public.property_videos (property_id, youtube_id, title) values (%L, ''ccccccccccc'', ''Sooner'')', pg_temp.id('2', 1)));
  perform pg_temp.t('someone adds it after the preview: refused', r ->> 'outcome' = 'refused' and (select count(*) from public.revisions) = 0);
  perform pg_temp.fresh();
  r := pg_temp.go(1, 'agent', v_args, format('update public.properties set name = ''Renamed'' where id = %L', pg_temp.id('2', 1)));
  perform pg_temp.t('what the preview named has changed: refused', r ->> 'message' like 'Something changed%');
  r := pg_temp.go(1, 'agent', v_args, 'update public.agent_confirmations set expires_at = now()');
  perform pg_temp.t('an expired confirmation: refused', r ->> 'message' like '%expired%');
  r := pg_temp.go(1, 'gone', v_args);
  perform pg_temp.t('a disconnected agent: refused', r ->> 'outcome' = '42501');
  create function public.no_log() returns trigger language plpgsql as 'begin if new.status = ''ok'' then raise exception ''down''; end if; return new; end';
  create trigger no_log before insert on public.agent_tool_calls for each row execute function public.no_log();
  s := pg_temp.state();
  r := pg_temp.go(1, 'agent', v_args);
  drop trigger no_log on public.agent_tool_calls; drop function public.no_log();
  perform pg_temp.t('the log can''t be written: nothing is', r ->> 'outcome' = 'P0001' and pg_temp.state() = s);
end $$;

-- ------------------------------------------------------- Ten a day
do $$
declare r jsonb; i int; v_ok int := 0; s text;
begin
  perform pg_temp.fresh();
  for i in 1..10 loop
    r := pg_temp.go(1, case when i % 2 = 0 then 'agent' else 'other agent' end, pg_temp.vid('limit' || lpad(i::text, 6, '0'), 'T', null, 1 + i % 2));
    v_ok := v_ok + (r ->> 'outcome' = 'done')::int;
  end loop;
  s := pg_temp.state();
  r := pg_temp.go(1, 'agent', pg_temp.vid('limit000011'));
  perform pg_temp.t('ten in a day, over two agents and two properties; the eleventh is refused', v_ok = 10 and r ->> 'message' like 'That''s more than 10 videos%' and pg_temp.state() = s);
  delete from public.property_videos where youtube_id like 'limit%';
  r := pg_temp.go(1, 'agent', pg_temp.vid('limit000011'));
  perform pg_temp.t('taking them off the page doesn''t give the places back', r ->> 'message' like 'That''s more than 10%');
  perform pg_temp.t('the limit is each person''s own', pg_temp.go(9, 'agent', pg_temp.vid('limit000012')) ->> 'outcome' = 'done');
  perform pg_temp.t('and only for agents: the site takes more', (pg_temp.save(1, pg_temp.vid('limit000013')) ->> 'ok')::boolean);
  update public.agent_tool_calls set created_at = now() - interval '25 hours';
  perform pg_temp.t('the next day there''s room', pg_temp.go(1, 'agent', pg_temp.vid('limit000014')) ->> 'outcome' = 'done');
  perform pg_temp.fresh();
  for i in 1..12 loop perform pg_temp.be(1); perform public.agent_change('add_property_video', pg_temp.vid('limit000015')); perform pg_temp.off(); end loop;
  perform pg_temp.t('previews don''t count', pg_temp.go(1, 'agent', pg_temp.vid('limit000015')) ->> 'outcome' = 'done');
end $$;

-- ------------------------------------------------------- No other way in
do $$
declare r jsonb; f text;
begin
  perform pg_temp.fresh();
  r := pg_temp.save(1, pg_temp.vid('ccccccccccc'), 'agent');
  perform pg_temp.t('an agent can''t use the site''s way in', r ->> 'outcome' = '42501');
  perform pg_temp.be(1, 'browser');
  begin perform public.agent_change('add_property_video', pg_temp.vid('ccccccccccc')); f := 'in'; exception when others then f := sqlstate; end;
  perform pg_temp.off();
  perform pg_temp.t('nor a browser session the agent''s', f = '42501');
  perform pg_temp.be(1);
  begin insert into public.agent_tool_calls (profile_id, client_id, tool, args_hash, status) values (pg_temp.id('1', 1), pg_temp.id('e', 1)::text, 'add_property_video', repeat('a', 64), 'ok'); f := 'in'; exception when others then f := sqlstate; end;
  perform pg_temp.off();
  perform pg_temp.t('an agent can''t log a video as added itself', f = '42501');
  perform pg_temp.t('the rules can''t be called on their own', not exists (
    select 1 from unnest(array['anon', 'authenticated']) x, unnest(array['public.add_property_video(jsonb, boolean)', 'public.run_change(text, jsonb, boolean)']) y
     where has_function_privilege(x, y, 'execute')) and not has_function_privilege('anon', 'public.save_change(text, jsonb)', 'execute'));
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
do $$ begin
  if exists (select 1 from results where not ok) then raise exception 'FAILED: see above'; end if;
end $$;
rollback;

-- PRD 47 s1: photos through a person's agent. Run as postgres on a SCRATCH
-- database with every migration applied:
--
--   supabase/tests/scratch-db.sh s47
--   psql -d s47 -v ON_ERROR_STOP=1 -f supabase/tests/prd47-s1.sql
--
-- One transaction, rolled back. Who's who: prd43-s1b-fixtures.sql. The files here
-- are rows only, and what Storage tells the policies (which operation, which
-- headers) is set by hand: evals/agent-connector/storage.mjs tries the same rules
-- on a real Storage server, and media.mjs the whole thing with real photos.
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
create function pg_temp.photo(p_name text, p_size bigint default 1000, p_type text default 'image/jpeg', p_caption text default null) returns jsonb language sql as $$
  select jsonb_build_object('file_name', p_name, 'content_type', p_type, 'byte_size', p_size, 'caption', p_caption) $$;
create function pg_temp.asking(p_property int, variadic p_photos jsonb[]) returns jsonb language sql as $$
  select jsonb_build_object('property_id', pg_temp.id('2', p_property), 'photos', to_jsonb(p_photos)) $$;
create function pg_temp.adding(variadic p_ids uuid[]) returns jsonb language sql as $$
  select jsonb_build_object('upload_ids', to_jsonb(p_ids)) $$;
-- Preview and confirm; the refusal if the preview is refused. `p_between` runs
-- as postgres after the preview.
create function pg_temp.go(p_n int, p_kind text, p_tool text, p_args jsonb, p_between text default null) returns jsonb language plpgsql as $$
declare p jsonb;
begin
  perform pg_temp.be(p_n, p_kind);
  p := public.agent_change(p_tool, p_args);
  if p ->> 'outcome' = 'preview' then
    if p_between is not null then
      perform pg_temp.off(); execute p_between; perform pg_temp.be(p_n, p_kind);
    end if;
    p := public.agent_change(p_tool, p_args, p ->> 'confirm_token');
  end if;
  perform pg_temp.off();
  return p;
exception when others then perform pg_temp.off(); return jsonb_build_object('outcome', sqlstate, 'message', sqlerrm);
end $$;
create function pg_temp.reserve(p_n int, p_name text, p_property int default 1, p_kind text default 'agent') returns uuid language sql as $$
  select (pg_temp.go(p_n, p_kind, 'request_photo_upload', pg_temp.asking(p_property, pg_temp.photo(p_name))) #>> '{photos,0,upload_id}')::uuid $$;
-- A file, as if it had arrived. The stand-in's delete isn't guarded.
create function pg_temp.arrive(p_id uuid, p_what text default 'staged', p_size bigint default 1000, p_type text default 'image/jpeg') returns void language sql as $$
  insert into storage.objects (bucket_id, name, owner, version, metadata)
  select case p_what when 'staged' then 'photo-staging' else 'photos' end,
         case p_what when 'staged' then staged_path when 'display' then display_path else thumb_path end,
         profile_id, gen_random_uuid()::text, jsonb_build_object('size', p_size, 'mimetype', p_type)
    from public.agent_photo_uploads where id = p_id $$;
create function pg_temp.ready(p_id uuid) returns void language sql as $$
  select pg_temp.arrive(p_id), pg_temp.arrive(p_id, 'display'), pg_temp.arrive(p_id, 'thumb') $$;
create function pg_temp.state() returns text language sql security definer as $$
  select md5(concat(
    (select string_agg(x::text, '|' order by id) from public.photos x),
    (select string_agg(x::text, '|' order by id) from public.agent_photo_uploads x),
    (select string_agg(x::text, '|' order by id) from public.properties x),
    (select count(*) from public.revisions))) $$;
create function pg_temp.last_log() returns text language sql security definer as $$
  select tool || ':' || status from public.agent_tool_calls order by ctid desc limit 1 $$;
create function pg_temp.try(p_sql text) returns text language plpgsql as $$
declare n int;
begin
  execute p_sql; get diagnostics n = row_count; return n::text;
exception when others then return sqlstate;
end $$;
grant all on all functions in schema pg_temp to authenticated, anon;

-- ------------------------------------------------------- Who may, each way in
do $$
declare w record; r jsonb; s text; v_id uuid; v_may boolean; v_prop int;
begin
  for w in select * from (values (1, 'member'), (9, 'property admin'), (2, 'site admin'), (3, 'guest'), (6, 'deactivated')) v(n, who) loop
    v_may := w.n in (1, 2, 9);
    for v_prop in 1..2 loop
      s := pg_temp.state();
      r := pg_temp.go(w.n, 'agent', 'request_photo_upload', pg_temp.asking(v_prop, pg_temp.photo('IMG_1.JPG', 1000, 'image/jpeg', 'The dock'), pg_temp.photo('IMG_2.HEIC', 2000, 'image/heic')));
      perform pg_temp.t(format('%s: %s reserve photos for property %s', w.who, case when v_may then 'can' else 'can''t' end, v_prop),
        (r ->> 'outcome' = 'done') = v_may and (pg_temp.state() = s) <> v_may
        and (select count(*) from public.agent_photo_uploads where profile_id = pg_temp.id('1', w.n) and property_id = pg_temp.id('2', v_prop)
              and client_id = pg_temp.id('e', 1)::text and status = 'reserved' and expires_at = now() + interval '30 minutes') = case when v_may then 2 else 0 end);
      continue when not v_may;
      perform pg_temp.t(format('%s: the answer has an id for each, in order, and no path', w.who),
        jsonb_array_length(r -> 'photos') = 2 and r #>> '{photos,1,content_type}' = 'image/heic' and r #>> '{words,photos,0,caption}' = 'The dock'
        and r::text not like '%/' || (r #>> '{photos,0,upload_id}') || '%');
      v_id := (r #>> '{photos,0,upload_id}')::uuid;
      perform pg_temp.ready(v_id);
      s := pg_temp.state();
      r := pg_temp.go(w.n, 'agent', 'attach_photos', pg_temp.adding(v_id));
      perform pg_temp.t(format('%s: adds one to property %s, with its history', w.who, v_prop),
        r ->> 'outcome' = 'done' and pg_temp.last_log() = 'attach_photos:ok'
        and (select count(*) from public.photos p join public.agent_photo_uploads u on u.photo_id = p.id
              where u.id = v_id and u.status = 'attached' and p.id = (r #>> '{photos,0,photo_id}')::uuid
                and p.storage_path = u.display_path and p.source = 'agent' and p.caption = 'The dock'
                and p.uploaded_by = pg_temp.id('1', w.n) and p.property_id = pg_temp.id('2', v_prop)) = 1
        and (select count(*) from public.revisions where entity_type = 'photo' and entity_id = (r #>> '{photos,0,photo_id}')::uuid
              and changed_by = pg_temp.id('1', w.n) and via_agent is not null
              and diff = jsonb_build_object('property_id', jsonb_build_object('after', pg_temp.id('2', v_prop)), 'caption', '{"after": "The dock"}'::jsonb)) = 1);
    end loop;
  end loop;

  -- Paths: the site's own, and the thumbnail is the one the pages look for.
  perform pg_temp.t('every path is the site''s to pick, and unlike any other',
    (select bool_and(staged_path = profile_id || '/' || id and display_path ~ '^[0-9a-f]{2}/[0-9a-f-]{36}\.jpg$'
        and thumb_path = public.photo_thumb_path(display_path)) from public.agent_photo_uploads));

  s := pg_temp.state();
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('a browser session can''t use the agent''s way in', pg_temp.try(format('select public.agent_change(''request_photo_upload'', %L)', pg_temp.asking(1, pg_temp.photo('a.jpg')))) = '42501');
  foreach s in array array['request_photo_upload', 'attach_photos'] loop
    r := null;
    begin r := public.save_change(s, pg_temp.asking(1, pg_temp.photo('a.jpg'))); exception when others then r := jsonb_build_object('ok', false); end;
    perform pg_temp.t(format('nor %s through the site''s', s), not coalesce((r ->> 'ok')::boolean, false));
  end loop;
  perform pg_temp.be(1, 'gone');
  perform pg_temp.t('a disconnected agent can do neither', pg_temp.try(format('select public.agent_change(''request_photo_upload'', %L)', pg_temp.asking(1, pg_temp.photo('a.jpg')))) = '42501'
    and pg_temp.try(format('select public.agent_change(''attach_photos'', %L)', pg_temp.adding(gen_random_uuid()))) = '42501');
  perform pg_temp.be(1);
  foreach s in array array['reserve_photos(''{}'', true)', 'attach_photos(''{}'', true)', 'stored_file(''photos'', ''p43/7.jpg'')',
    format('photo_already_attached(%L, ''a'', 1)', pg_temp.id('2', 1)), 'run_change(''attach_photos'', ''{}'', true)'] loop
    perform pg_temp.t(format('%s can''t be called directly', split_part(s, '(', 1)), pg_temp.try('select public.' || s) = '42501');
  end loop;
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- The table, and the photo's source
do $$
declare k text; v_mine int; v_all int;
begin
  select count(*) filter (where profile_id = pg_temp.id('1', 1)), count(*) into v_mine, v_all from public.agent_photo_uploads;
  foreach k in array array['browser', 'agent'] loop
    perform pg_temp.be(1, k);
    perform pg_temp.t(k || ': sees their own reservations and nobody else''s', (select count(*) from public.agent_photo_uploads) = v_mine and v_all > v_mine);
    perform pg_temp.t(k || ': writes none', pg_temp.try('update public.agent_photo_uploads set expires_at = now()') = '42501'
      and pg_temp.try('delete from public.agent_photo_uploads') = '42501'
      and pg_temp.try('insert into public.agent_photo_uploads select * from public.agent_photo_uploads') = '42501');
    perform pg_temp.be(2, k);
    perform pg_temp.t(k || ': a site admin sees only their own', (select count(*) from public.agent_photo_uploads where profile_id <> pg_temp.id('1', 2)) = 0);
  end loop;
  perform pg_temp.be(6, 'browser');
  perform pg_temp.t('a deactivated person sees none', (select count(*) from public.agent_photo_uploads) = 0);
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('nobody can say a photo came from an agent',
    pg_temp.try(format('insert into public.photos (storage_path, uploaded_by, source) values (''aa/x.jpg'', %L, ''agent'')', pg_temp.id('1', 1))) = '23514'
    and pg_temp.try(format('update public.photos set source = ''agent'' where id = %L', pg_temp.id('7', 1))) in ('23514', '42501', '0'));
  perform pg_temp.t('a photo added on the site still goes in',
    pg_temp.try(format('insert into public.photos (storage_path, uploaded_by, source) values (''aa/x.jpg'', %L, ''upload'')', pg_temp.id('1', 1))) = '1');
  perform pg_temp.t('and an agent''s photo can still have its caption changed by its person',
    pg_temp.try('update public.photos set caption = ''New'' where source = ''agent'' and uploaded_by = auth.uid()') not in ('0', '23514', '42501'));
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Asking: what's refused, repeats, limits
do $$
declare r jsonb; p jsonb; s text; v record; v_first uuid; v_args jsonb;
begin
  delete from public.agent_photo_uploads;
  for v in select * from (values
    ('no photos', pg_temp.asking(1, variadic '{}'::jsonb[]), '1 to 5'),
    ('six photos', pg_temp.asking(1, pg_temp.photo('1'), pg_temp.photo('2'), pg_temp.photo('3'), pg_temp.photo('4'), pg_temp.photo('5'), pg_temp.photo('6')), '1 to 5'),
    ('photos that aren''t a list', jsonb_build_object('property_id', pg_temp.id('2', 1), 'photos', 'x'), '1 to 5'),
    ('no property', jsonb_build_object('property_id', gen_random_uuid(), 'photos', jsonb_build_array(pg_temp.photo('1'))), 'not found'),
    ('no name', pg_temp.asking(1, pg_temp.photo('  ')), 'file name'),
    ('a name that''s only a folder', pg_temp.asking(1, pg_temp.photo('a/b/')), 'file name'),
    ('a long name', pg_temp.asking(1, pg_temp.photo(repeat('n', 201))), '200'),
    ('a GIF', pg_temp.asking(1, pg_temp.photo('a.gif', 1000, 'image/gif')), 'JPEG'),
    ('an SVG', pg_temp.asking(1, pg_temp.photo('a.svg', 1000, 'image/svg+xml')), 'JPEG'),
    ('no type', pg_temp.asking(1, pg_temp.photo('a.jpg', 1000, null)), 'JPEG'),
    ('no size', pg_temp.asking(1, pg_temp.photo('a.jpg', null)), '25 MB'),
    ('an empty file', pg_temp.asking(1, pg_temp.photo('a.jpg', 0)), '25 MB'),
    ('one byte over 25 MB', pg_temp.asking(1, pg_temp.photo('a.jpg', 26214401)), '25 MB'),
    ('a long caption', pg_temp.asking(1, pg_temp.photo('a.jpg', 1000, 'image/jpeg', repeat('c', 501))), '500'),
    ('the same photo twice', pg_temp.asking(1, pg_temp.photo('a.jpg'), pg_temp.photo('a.jpg')), 'twice')) x(what, args, why)
  loop
    r := pg_temp.go(1, 'agent', 'request_photo_upload', v.args);
    perform pg_temp.t('request refused: ' || v.what, r ->> 'outcome' = 'refused' and r ->> 'message' like '%' || v.why || '%'
      and not exists (select 1 from public.agent_photo_uploads) and pg_temp.last_log() = 'request_photo_upload:refused');
  end loop;

  v_args := pg_temp.asking(1, pg_temp.photo(E'C:\\Photos\\ev/il\u0007.jpg', 26214400, 'IMAGE/JPEG', '  The dock '));
  s := pg_temp.state();
  perform pg_temp.be(1); p := public.agent_change('request_photo_upload', v_args); perform pg_temp.off();
  perform pg_temp.t('a preview reserves nothing', p ->> 'outcome' = 'preview' and pg_temp.state() = s);
  perform pg_temp.t('the name loses its folders and control characters', p #>> '{words,photos,0,file_name}' = 'il.jpg');
  perform pg_temp.be(1); r := public.agent_change('request_photo_upload', v_args, p ->> 'confirm_token'); perform pg_temp.off();
  v_first := (r #>> '{photos,0,upload_id}')::uuid;
  perform pg_temp.t('confirmed: tidied, 25 MB exactly is fine', (select file_name = 'il.jpg' and caption = 'The dock' and content_type = 'image/jpeg' and byte_size = 26214400 from public.agent_photo_uploads where id = v_first));
  s := pg_temp.state();
  perform pg_temp.be(1); r := public.agent_change('request_photo_upload', v_args, p ->> 'confirm_token'); perform pg_temp.off();
  perform pg_temp.t('a repeat gives the same reservation, and no one''s words', r ->> 'outcome' = 'repeat' and (r #>> '{photos,0,upload_id}')::uuid = v_first and not r ? 'words' and pg_temp.state() = s);
  r := pg_temp.go(1, 'agent', 'request_photo_upload', jsonb_set(v_args, '{photos,0,caption}', '"Another caption"'));
  perform pg_temp.t('asked for again: the same reservation, with the new caption', (r #>> '{photos,0,upload_id}')::uuid = v_first
    and (select count(*) = 1 and min(caption) = 'Another caption' from public.agent_photo_uploads));
  r := pg_temp.go(1, 'other agent', 'request_photo_upload', v_args);
  perform pg_temp.t('through another agent: its own reservation', r ->> 'outcome' = 'done' and (r #>> '{photos,0,upload_id}')::uuid <> v_first);
  update public.agent_photo_uploads set expires_at = now() where id = v_first;
  r := pg_temp.go(1, 'agent', 'request_photo_upload', v_args);
  perform pg_temp.t('after it runs out: a new one', r ->> 'outcome' = 'done' and (r #>> '{photos,0,upload_id}')::uuid <> v_first);

  -- 30 a day, across a person's agents, from reservations.
  delete from public.agent_photo_uploads;
  insert into public.agent_photo_uploads (profile_id, client_id, property_id, file_name, content_type, byte_size, staged_path, display_path, thumb_path, created_at, expires_at)
    select pg_temp.id('1', 1), pg_temp.id('e', 1 + n % 2)::text, pg_temp.id('2', 1), 'n' || n, 'image/jpeg', 1, 's' || n, 'd' || n, 't' || n,
           now() - case when n <= 28 then interval '23 hours' else interval '25 hours' end, now() from generate_series(1, 40) n;
  r := pg_temp.go(1, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('a'), pg_temp.photo('b'), pg_temp.photo('c')));
  perform pg_temp.t('three more after 28 today: refused, all of them', r ->> 'outcome' = 'refused' and r ->> 'message' like '%30%' and (select count(*) from public.agent_photo_uploads) = 40);
  r := pg_temp.go(1, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('a'), pg_temp.photo('b')));
  perform pg_temp.t('two more: fine', r ->> 'outcome' = 'done');
  r := pg_temp.go(1, 'other agent', 'request_photo_upload', pg_temp.asking(2, pg_temp.photo('c')));
  perform pg_temp.t('a 31st, through another agent: refused', r ->> 'outcome' = 'refused');
  r := pg_temp.go(1, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('a')));
  perform pg_temp.t('one of today''s again isn''t another', r ->> 'outcome' = 'done');
  r := pg_temp.go(9, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('c')));
  perform pg_temp.t('nobody else''s limit is touched', r ->> 'outcome' = 'done');
  perform pg_temp.t('old rows with nothing in storage are marked cleared', (select count(*) = 12 from public.agent_photo_uploads where cleared_at is not null and created_at < now() - interval '1 day'));

  delete from public.agent_photo_uploads;
  v_first := pg_temp.reserve(1, 'old.jpg');
  perform pg_temp.arrive(v_first);
  update public.agent_photo_uploads set created_at = now() - interval '2 days', expires_at = now() - interval '2 days' where id = v_first;
  perform pg_temp.reserve(1, 'new.jpg');
  perform pg_temp.t('one whose file is still there isn''t', (select cleared_at is null from public.agent_photo_uploads where id = v_first));
end $$;

-- ------------------------------------------------------- Adding: what's refused, what a yes covers
do $$
declare r jsonb; p jsonb; s text; a uuid; b uuid; c uuid; d uuid; v record;
begin
  delete from public.agent_photo_uploads;
  a := pg_temp.reserve(1, 'a.jpg'); b := pg_temp.reserve(1, 'b.jpg'); c := pg_temp.reserve(1, 'c.jpg', 2); d := pg_temp.reserve(9, 'd.jpg');
  perform pg_temp.ready(x) from unnest(array[b, c, d]) x;
  s := pg_temp.state();
  for v in select * from (values
    ('someone else''s', 1, 'agent', pg_temp.adding(d), 'isn''t one this agent'),
    ('their own through another agent', 1, 'other agent', pg_temp.adding(b), 'isn''t one this agent'),
    ('one that never was', 1, 'agent', pg_temp.adding(gen_random_uuid()), 'isn''t one this agent'),
    ('one whose file hasn''t come', 1, 'agent', pg_temp.adding(a), 'hasn''t arrived'),
    ('a good one with a missing one', 1, 'agent', pg_temp.adding(b, a), 'Upload 2 hasn''t arrived'),
    ('two properties at once', 1, 'agent', pg_temp.adding(b, c), 'one property'),
    ('the same one twice', 1, 'agent', pg_temp.adding(b, b), 'each once'),
    ('none', 1, 'agent', '{"upload_ids": []}', '1 to 5'),
    ('no list', 1, 'agent', '{}', '1 to 5'),
    ('six', 1, 'agent', pg_temp.adding(b, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()), '1 to 5'),
    ('anything, for a guest', 3, 'agent', pg_temp.adding(b), 'Guests')) x(what, n, kind, args, why)
  loop
    r := pg_temp.go(v.n, v.kind, 'attach_photos', v.args);
    perform pg_temp.t('attach refused: ' || v.what, r ->> 'outcome' = 'refused' and r ->> 'message' like '%' || v.why || '%' and pg_temp.state() = s and pg_temp.last_log() = 'attach_photos:refused');
  end loop;

  perform pg_temp.arrive(a, 'staged', 999);
  r := pg_temp.go(1, 'agent', 'attach_photos', pg_temp.adding(a));
  perform pg_temp.t('attach refused: a file of another size', r ->> 'outcome' = 'refused' and r ->> 'message' like '%isn''t the size%' and pg_temp.state() = s);

  -- What the confirmation covers.
  for v in select * from (values
    ('the file', format('update storage.objects set version = ''another'' where name = (select staged_path from public.agent_photo_uploads where id = %L)', b)),
    ('the caption', format('update public.agent_photo_uploads set caption = ''Changed'' where id = %L', b)),
    ('whether it becomes the cover', format('set local session_replication_role = replica; update public.properties set hero_image_path = (select storage_path from public.photos where property_id = %1$L limit 1) where id = %1$L; set local session_replication_role = origin', pg_temp.id('2', 1)))) x(what, sql)
  loop
    r := pg_temp.go(1, 'agent', 'attach_photos', pg_temp.adding(b), v.sql);
    perform pg_temp.t(v.what || ' changed after the preview: refused', r ->> 'outcome' = 'refused' and r ->> 'message' like '%changed since the preview%'
      and not exists (select 1 from public.agent_photo_uploads where status = 'attached'));
  end loop;
  r := pg_temp.go(1, 'agent', 'attach_photos', pg_temp.adding(b), format('update public.agent_photo_uploads set expires_at = now() where id = %L', b));
  perform pg_temp.t('it ran out after the preview: refused', r ->> 'outcome' = 'refused' and r ->> 'message' like '%expired%');
  update public.agent_photo_uploads set expires_at = now() + interval '30 minutes' where id = b;
  -- The two copies.
  for v in select * from (values
    ('the display copy is missing', 'delete from storage.objects where bucket_id = ''photos'' and name = (select display_path from public.agent_photo_uploads where id = %L)', 'display'),
    ('the thumbnail is missing', 'delete from storage.objects where bucket_id = ''photos'' and name = (select thumb_path from public.agent_photo_uploads where id = %L)', 'thumb'),
    ('a copy isn''t a JPEG', 'update storage.objects set metadata = metadata || ''{"mimetype": "image/heic"}'' where bucket_id = ''photos'' and name = (select display_path from public.agent_photo_uploads where id = %L)', null)) x(what, sql, back)
  loop
    r := pg_temp.go(1, 'agent', 'attach_photos', pg_temp.adding(b), format(v.sql, b));
    perform pg_temp.t(v.what || ': nothing is added', r ->> 'outcome' = 'refused' and r ->> 'message' like '%aren''t ready%' and (select status = 'reserved' from public.agent_photo_uploads where id = b));
    if v.back is not null then perform pg_temp.arrive(b, v.back); end if;
  end loop;
  update storage.objects set metadata = metadata || '{"mimetype": "image/jpeg"}' where bucket_id = 'photos';

  -- The cover: the chosen one while it's still one of the property's photos.
  set local session_replication_role = replica;
  update public.properties set hero_image_path = 'gone/away.jpg' where id = pg_temp.id('2', 1);
  set local session_replication_role = origin;
  perform pg_temp.be(1); p := public.agent_change('attach_photos', pg_temp.adding(b)); perform pg_temp.off();
  perform pg_temp.t('a chosen cover that''s no longer there doesn''t count', (p ->> 'becomes_cover')::boolean);
  set local session_replication_role = replica;
  update public.properties set hero_image_path = (select storage_path from public.photos where property_id = pg_temp.id('2', 1) limit 1) where id = pg_temp.id('2', 1);
  set local session_replication_role = origin;
  perform pg_temp.be(1); p := public.agent_change('attach_photos', pg_temp.adding(b)); perform pg_temp.off();
  perform pg_temp.t('one that is there does', not (p ->> 'becomes_cover')::boolean);
  s := pg_temp.state();
  perform pg_temp.be(1); r := public.agent_change('attach_photos', pg_temp.adding(b), p ->> 'confirm_token'); perform pg_temp.off();
  perform pg_temp.t('confirmed', r ->> 'outcome' = 'done' and pg_temp.state() <> s);
  s := pg_temp.state();
  perform pg_temp.be(1); r := public.agent_change('attach_photos', pg_temp.adding(b), p ->> 'confirm_token'); perform pg_temp.off();
  perform pg_temp.t('a repeat adds nothing', r ->> 'outcome' = 'repeat' and pg_temp.state() = s and pg_temp.last_log() = 'attach_photos:repeat');
  r := pg_temp.go(1, 'agent', 'attach_photos', pg_temp.adding(b));
  perform pg_temp.t('nor does attaching it again', r ->> 'outcome' = 'refused' and r ->> 'message' like '%already been added%');
  r := pg_temp.go(1, 'other agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('b.jpg')));
  perform pg_temp.t('the same photo can''t be asked for again, by any of their agents', r ->> 'outcome' = 'refused' and r ->> 'message' like '%already in%');
  r := pg_temp.go(1, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('b.jpg', 1001)));
  perform pg_temp.t('a different size is a different photo', r ->> 'outcome' = 'done');
  r := pg_temp.go(9, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('b.jpg')));
  perform pg_temp.t('and someone else''s is theirs', r ->> 'outcome' = 'done');
  delete from public.photos where id = (select photo_id from public.agent_photo_uploads where id = b);
  r := pg_temp.go(1, 'agent', 'request_photo_upload', pg_temp.asking(1, pg_temp.photo('b.jpg')));
  perform pg_temp.t('once it''s removed on the site it can be added again', r ->> 'outcome' = 'done' and (select status = 'attached' and photo_id is null from public.agent_photo_uploads where id = b));
end $$;

-- ------------------------------------------------------- Files: every action, path, person and stage
create function pg_temp.store(p_n int, p_kind text, p_op text, p_headers text, p_sql text) returns boolean language plpgsql as $$
declare n int;
begin
  begin
    perform set_config('storage.operation', p_op, true), set_config('request.headers', p_headers, true);
    perform pg_temp.be(p_n, p_kind);
    execute p_sql; get diagnostics n = row_count;
    raise exception using errcode = 'P0999', message = n::text;
  exception
    when sqlstate 'P0999' then perform pg_temp.off(); return sqlerrm <> '0';
    when insufficient_privilege then perform pg_temp.off(); return false;
  end;
end $$;
do $$
declare
  v_stage text; w record; f record; u record; v_id uuid; v_add text; v_live boolean; v_mine boolean; got boolean; want boolean; h text; o text;
  v_bad int; v_n int;
begin
  delete from public.agent_photo_uploads;
  foreach v_stage in array array['reserved', 'expired', 'attached'] loop
    v_id := pg_temp.reserve(1, v_stage || '.jpg');
    update public.agent_photo_uploads set expires_at = case v_stage when 'expired' then now() else expires_at end,
      status = case v_stage when 'attached' then 'attached' else 'reserved' end where id = v_id;
    select * into u from public.agent_photo_uploads where id = v_id;
    v_bad := 0; v_n := 0;
    for w in select * from (values (1, 'agent'), (1, 'other agent'), (1, 'browser'), (9, 'agent'), (2, 'agent'), (2, 'browser'), (3, 'agent'), (1, 'gone')) x(n, kind) loop
      v_mine := w.n = 1 and w.kind = 'agent';
      for f in select * from (values
        ('photo-staging', u.staged_path, 'staged'), ('photos', u.display_path, 'copy'), ('photos', u.thumb_path, 'copy'),
        ('photo-staging', u.staged_path || 'x', 'other'), ('photo-staging', u.profile_id || '/other', 'other'), ('photo-staging', upper(u.staged_path), 'other'),
        ('photo-staging', u.display_path, 'other'), ('photos', u.staged_path, 'other'), ('photos', u.display_path || 'x', 'other'),
        ('intake', u.staged_path, 'other'), ('trust', u.display_path, 'other'), ('personal', u.staged_path, 'other')) x(bucket, path, what)
      loop
        -- Adding, for each thing Storage might say it's doing.
        v_add := format('insert into storage.objects (bucket_id, name, owner) values (%L, %L, auth.uid())', f.bucket, f.path);
        foreach o in array array['storage.object.sign_upload_url', 'storage.object.upload', 'storage.object.copy', 'storage.tus.upload.create', 'storage.s3.object.put', ''] loop
          foreach h in array array['{}', '{"x-upsert": "false"}', '{"x-upsert": "true"}', ''] loop
            continue when w.kind = 'browser' and f.bucket <> 'photo-staging';
            want := v_mine and v_stage = 'reserved' and h in ('{}', '{"x-upsert": "false"}')
              and ((f.what = 'staged' and o = 'storage.object.sign_upload_url') or (f.what = 'copy' and o = 'storage.object.upload'));
            got := pg_temp.store(w.n, w.kind, o, h, v_add);
            v_n := v_n + 1;
            if got <> want then v_bad := v_bad + 1; perform pg_temp.t(format('%s: %s %s adds %s/%s by %s %s: %s', v_stage, w.n, w.kind, f.bucket, f.what, o, h, got), false); end if;
          end loop;
        end loop;
        -- Then with the file there: read, change, delete.
        insert into storage.objects (bucket_id, name, owner) values (f.bucket, f.path, u.profile_id);
        if w.kind <> 'browser' or f.bucket = 'photo-staging' then
          v_n := v_n + 3;
          got := pg_temp.store(w.n, w.kind, '', '{}', format('update storage.objects set name = name where bucket_id = %L and name = %L', f.bucket, f.path));
          if got then v_bad := v_bad + 1; perform pg_temp.t(format('%s: %s %s changes %s/%s', v_stage, w.n, w.kind, f.bucket, f.what), false); end if;
          want := v_mine and (f.what = 'staged' or (f.what = 'copy' and v_stage <> 'attached'));
          got := pg_temp.store(w.n, w.kind, '', '{}', format('delete from storage.objects where bucket_id = %L and name = %L', f.bucket, f.path));
          if got <> want then v_bad := v_bad + 1; perform pg_temp.t(format('%s: %s %s deletes %s/%s: %s', v_stage, w.n, w.kind, f.bucket, f.what, got), false); end if;
          if f.bucket = 'photo-staging' then
            got := pg_temp.store(w.n, w.kind, '', '{}', format('select from storage.objects where bucket_id = %L and name = %L', f.bucket, f.path));
            if got <> (v_mine and f.what = 'staged') then v_bad := v_bad + 1; perform pg_temp.t(format('%s: %s %s reads %s/%s: %s', v_stage, w.n, w.kind, f.bucket, f.what, got), false); end if;
          end if;
        end if;
        delete from storage.objects where bucket_id = f.bucket and name = f.path;
      end loop;
    end loop;
    perform pg_temp.t(format('%s: %s attempts on files, each allowed or refused as the PRD''s table says', v_stage, v_n), v_bad = 0 and v_n > 2000);
  end loop;
  perform pg_temp.t('a person''s browser adds to photos as before',
    pg_temp.store(1, 'browser', 'storage.object.upload', '{"x-upsert": "true"}', 'insert into storage.objects (bucket_id, name, owner) values (''photos'', ''aa/new.jpg'', auth.uid())')
    and pg_temp.store(1, 'browser', '', '', 'insert into storage.objects (bucket_id, name, owner) values (''photos'', ''aa/new.jpg'', auth.uid())'));
  perform pg_temp.t('the staging bucket is private, 25 MB, photos only', (select not public and file_size_limit = 26214400
    and allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] from storage.buckets where id = 'photo-staging'));
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
do $$ begin
  if exists (select 1 from results where not ok) then raise exception 'FAILED: see above'; end if;
end $$;
rollback;

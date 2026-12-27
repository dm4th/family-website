-- PRD 43 s2b: property edits, reminders and feedback by a person or their
-- agent. Run as postgres on a SCRATCH database with every migration applied:
--
--   supabase/tests/scratch-db.sh s2b
--   psql -d s2b -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s2b.sql
--
-- One transaction, rolled back. Who's who: prd43-s1b-fixtures.sql.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql security definer as
  $$ insert into pg_temp.results (ok, label) values (coalesce(p_ok, false), p_label) $$;
insert into auth.oauth_clients (id, client_name) values (pg_temp.id('e', 1), 'Test Agent'), (pg_temp.id('e', 2), 'Other Agent');
insert into auth.sessions (id, user_id, oauth_client_id) values (pg_temp.id('b', 101), pg_temp.id('1', 1), pg_temp.id('e', 2));

create function pg_temp.be(p_n int, p_kind text default 'agent') returns void language plpgsql as $$
declare c jsonb := jsonb_build_object('sub', pg_temp.id('1', p_n), 'role', 'authenticated');
begin
  c := c || case p_kind
    when 'browser' then jsonb_build_object('session_id', pg_temp.id('c', p_n))
    when 'agent' then jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1))
    when 'second agent' then jsonb_build_object('session_id', pg_temp.id('b', 100 + p_n), 'client_id', pg_temp.id('e', 2))
    when 'gone' then jsonb_build_object('session_id', pg_temp.id('b', 999), 'client_id', pg_temp.id('e', 1)) end;
  perform set_config('request.jwt.claims', c::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
end $$;
-- Rows changed, or -1 if refused.
create function pg_temp.try(p_sql text) returns int language plpgsql as $$
declare n int;
begin
  execute p_sql; get diagnostics n = row_count; return n;
exception when insufficient_privilege then return -1;
end $$;
-- Everything these changes can touch, as one value: equal means untouched.
create function pg_temp.state() returns text language sql security definer as $$
  select md5(concat(
    (select string_agg(x::text, '|' order by id) from public.properties x),
    (select string_agg(x::text, '|' order by id) from public.property_contacts x),
    (select string_agg(x::text, '|' order by id) from public.property_reminders x),
    (select string_agg(x::text, '|' order by id) from public.feedback x),
    (select count(*) from public.revisions))) $$;
create function pg_temp.last_log() returns text language sql security definer as $$
  select tool || ':' || status from public.agent_tool_calls order by ctid desc limit 1 $$;
create function pg_temp.doc(p_field text default 'how_to') returns text language sql security definer as $$
  select case p_field when 'how_to' then how_to else guidelines end from public.properties where id = pg_temp.id('2', 1) $$;
create function pg_temp.set_doc(p_doc text, p_field text default 'how_to') returns void language plpgsql security definer as $$
begin execute format('update public.properties set %I = $1 where id = $2', p_field) using p_doc, pg_temp.id('2', 1); end $$;
create function pg_temp.sec(p_section text, p_text text, p_field text default 'how_to') returns jsonb language sql as $$
  select jsonb_build_object('property_id', pg_temp.id('2', 1), 'field', p_field, 'section', p_section, 'text', p_text) $$;
-- Preview and confirm; the refusal if the preview is refused.
create function pg_temp.go(p_tool text, p_args jsonb) returns jsonb language plpgsql as $$
declare p jsonb := public.agent_change(p_tool, p_args);
begin
  if p ->> 'outcome' <> 'preview' then return p; end if;
  return public.agent_change(p_tool, p_args, p ->> 'confirm_token');
end $$;
grant all on all functions in schema pg_temp to authenticated, anon;

-- ------------------------------------------------------- Sections
-- What an edit makes of a document: the document after it, or 'refused'.
create function pg_temp.edit(p_adding boolean, p_doc text, p_section text, p_text text) returns text language plpgsql as $$
declare r jsonb;
begin
  perform pg_temp.off();
  perform pg_temp.set_doc(p_doc);
  perform pg_temp.be(1);
  r := pg_temp.go(case when p_adding then 'add_property_how_to' else 'update_property_how_to' end, pg_temp.sec(p_section, p_text));
  perform pg_temp.off();
  if r ->> 'outcome' = 'refused' then
    return case when pg_temp.doc() is not distinct from p_doc then 'refused' else 'REFUSED BUT CHANGED' end;
  end if;
  return pg_temp.doc();
end $$;
create temp table cases (label text, adding boolean, doc text, section text, body text, want text) on commit drop;
insert into cases values
  ('add: an empty field', true, null, 'Cleaning', 'Mop.', E'## Cleaning\n\nMop.'),
  ('add: a field holding an empty string', true, '', 'Cleaning', 'Mop.', E'## Cleaning\n\nMop.'),
  ('add: text with no headings', true, 'Trash is Tuesday.', 'Cleaning', 'Mop.', E'Trash is Tuesday.\n\n## Cleaning\n\nMop.'),
  ('add: trailing spaces and blank lines stay', true, E'Trash  \n \n', 'Cleaning', 'Mop.', E'Trash  \n \n## Cleaning\n\nMop.'),
  ('add: one line break at the end', true, E'Trash\n', 'Cleaning', 'Mop.', E'Trash\n\n## Cleaning\n\nMop.'),
  ('add: a new section is as big as the others', true, E'### Trash\nTuesday', 'Cleaning', 'Mop.', E'### Trash\nTuesday\n\n### Cleaning\n\nMop.'),
  ('add: a title at the top isn''t one of them', true, E'# The Cabin\n\n## Trash\nTuesday', 'Cleaning', 'Mop.', E'# The Cabin\n\n## Trash\nTuesday\n\n## Cleaning\n\nMop.'),
  ('add: to a section already there, after its text', true, E'## Cleaning\nMop.  \n\n\n## Trash\nTuesday', 'cleaning', 'Dust.', E'## Cleaning\nMop.  \n\nDust.\n\n\n## Trash\nTuesday'),
  ('add: to a section with nothing in it', true, E'## Cleaning\n## Trash', 'Cleaning', 'Mop.', E'## Cleaning\n\nMop.\n\n## Trash'),
  ('add: before its nested headings, not after', true, E'## Cleaning\nMop.\n\n### Oven\nScrub.', 'Cleaning', 'Dust.', E'## Cleaning\nMop.\n\nDust.\n\n### Oven\nScrub.'),
  ('add: the same text twice', true, E'## Cleaning\n\nMop.\nDust.', 'Cleaning', E'Mop.\nDust.', 'refused'),
  ('add: smaller headings inside are fine', true, 'x', 'Cleaning', E'### Oven\nScrub.', E'x\n\n## Cleaning\n\n### Oven\nScrub.'),
  ('add: a heading as big as the section', true, 'x', 'Cleaning', E'Mop.\n## Trash\nNever', 'refused'),
  ('add: line breaks the way the field has them', true, E'## Trash\r\nTuesday', 'Cleaning', E'Mop.\nDust.', E'## Trash\r\nTuesday\r\n\r\n## Cleaning\r\n\r\nMop.\r\nDust.'),
  ('add: below a code block that never closes', true, E'## Trash\n```\nx', 'Cleaning', 'Mop.', 'refused'),
  ('update: only its own text', false, E'intro\n\n## Trash\n\nTuesday  \nwith bins\n\n\n## Boat  \nKeys', 'Trash', 'Friday', E'intro\n\n## Trash\n\nFriday\n\n\n## Boat  \nKeys'),
  ('update: the last section, blank lines after it stay', false, E'## Trash\nTuesday\n\n', 'Trash', 'Friday', E'## Trash\nFriday\n\n'),
  ('update: nested headings stay', false, E'## Trash\nTuesday\n### Recycling\nBlue\n## Boat\nKeys', 'Trash', 'Friday', E'## Trash\nFriday\n### Recycling\nBlue\n## Boat\nKeys'),
  ('update: a nested section', false, E'## Trash\nTuesday\n### Recycling\nBlue\n## Boat\nKeys', 'Recycling', 'Green', E'## Trash\nTuesday\n### Recycling\nGreen\n## Boat\nKeys'),
  ('update: an empty section', false, E'## Trash\n\n## Boat\nKeys', 'Trash', 'Friday', E'## Trash\n\nFriday\n\n## Boat\nKeys'),
  ('update: a # in a code block isn''t a heading', false, E'## Heater\n```\n# Trash\nrun\n```\nDone\n## Trash\nTuesday', 'Trash', 'Friday', E'## Heater\n```\n# Trash\nrun\n```\nDone\n## Trash\nFriday'),
  ('update: a code block is part of its section', false, E'## Heater\n```\n# Trash\n```\n## Boat\nKeys', 'Heater', 'Off', E'## Heater\nOff\n## Boat\nKeys'),
  ('update: an underlined heading', false, E'Trash\n-----\nTuesday\n\nBoat\n====\nKeys', 'Trash', 'Friday', E'Trash\n-----\nFriday\n\nBoat\n====\nKeys'),
  ('update: Windows line breaks and tabs around it stay', false, E'\t\r\n## Trash\t\r\nTuesday\r\n\t\r\n## Boat\r\nKeys\r\n', 'Trash', E'Friday\nearly', E'\t\r\n## Trash\t\r\nFriday\r\nearly\r\n\t\r\n## Boat\r\nKeys\r\n'),
  ('update: found despite bold, case, spacing and a colon', false, E'## **Trash  Day:**\nTuesday', ' trash day', 'Friday', E'## **Trash  Day:**\nFriday'),
  ('update: emoji and accents don''t shift anything', false, E'🗑️ é\n## Café 🛥️\nold 🗝️\n## Boat 🛥️\nñ', 'Café 🛥️', 'new 🧹', E'🗑️ é\n## Café 🛥️\nnew 🧹\n## Boat 🛥️\nñ'),
  ('update: two sections with the same name', false, E'## Trash\nA\n## Boat\n### trash\nB', 'Trash', 'C', 'refused'),
  ('add: to one of two with the same name', true, E'## Trash\nA\n## Trash\nB', 'Trash', 'C', 'refused'),
  ('update: no such section', false, E'## Trash\nA', 'Boat', 'C', 'refused'),
  ('update: no headings at all', false, 'Just text', 'Just text', 'C', 'refused'),
  ('update: an empty field', false, null, 'Trash', 'C', 'refused'),
  ('update: to nothing', false, E'## Trash\nA', 'Trash', E' \n ', 'refused'),
  ('update: to what it says', false, E'## Trash\nA', 'Trash', 'A', 'refused'),
  ('update: an open code block that would swallow the rest', false, E'## Trash\nA\n## Boat\nB', 'Trash', E'```\nx', 'refused'),
  ('update: an open comment', false, E'## Trash\nA\n## Boat\nB', 'Trash', E'x\n\n<!-- x', 'refused'),
  ('update: a closed code block with a # in it', false, E'## Trash\nA\n## Boat\nB', 'Trash', E'```\n# x\n```', E'## Trash\n```\n# x\n```\n## Boat\nB'),
  ('update: an underlined heading in the text', false, E'## Trash\nA\n## Boat\nB', 'Trash', E'Boat\n---\nx', 'refused'),
  ('update: text whose last line would become the next underline''s heading', false, E'## Trash\nA\n\nBoat\n---\nB', 'Trash', 'x', E'## Trash\nx\n\nBoat\n---\nB'),
  ('a name that is several lines', true, 'x', E'A\n# B', 'C', E'x\n\n## A # B\n\nC'),
  ('a name that wouldn''t read back the same', true, 'x', 'Unit #', 'C', 'refused'),
  ('no name', true, 'x', ' ## ', 'C', 'refused'),
  ('a name typed with its marks', false, E'## Trash\nA', '## Trash', 'B', E'## Trash\nB');
do $$
declare c record; got text;
begin
  for c in select * from cases loop
    got := pg_temp.edit(c.adding, c.doc, c.section, c.body);
    perform pg_temp.t(c.label, got = c.want);
    if got is distinct from c.want then raise notice '%: %', c.label, to_json(got); end if;
  end loop;
end $$;

-- Every section of a mixed document, in turn: what's before and after it is
-- the same bytes, checked without the parser's help.
do $$
declare
  v_doc text := E'  lead  \r\n\n# One \n\n a \n\t\n## Two\nb  \n### Three\r\n\r\nc\r\n\r\n\n```\n## no\n```\n\nFour\n===\nd\n \n';
  v_part record; v_got text; v_n int := 0;
begin
  for v_part in select * from (values ('One', ' a '), ('Two', 'b  '), ('Three', E'c\r\n\r\n\n```\n## no\n```'), ('Four', 'd')) p(name, own) loop
    v_got := pg_temp.edit(false, v_doc, v_part.name, 'NEW');
    if convert_to(v_got, 'UTF8') = convert_to(replace(v_doc, v_part.own || case when v_part.name = 'Three' then '' else E'\n' end, 'NEW' || case when v_part.name = 'Three' then '' else E'\n' end), 'UTF8') then v_n := v_n + 1;
    else raise notice '% %', v_part.name, to_json(v_got); end if;
  end loop;
  perform pg_temp.t('each section of a mixed document, replaced alone', v_n = 4);
end $$;

-- ------------------------------------------------------- Two steps
do $$
declare a jsonb := pg_temp.sec('Trash', 'Friday'); p jsonb; r jsonb; s text; tok text; v public.revisions;
begin
  perform pg_temp.set_doc(E'## Trash\nTuesday\n## Boat\nKeys');
  perform pg_temp.be(1);
  s := pg_temp.state();
  p := public.agent_change('update_property_how_to', a);
  tok := p ->> 'confirm_token';
  perform pg_temp.t('preview: changes nothing, logged as a preview', p ->> 'outcome' = 'preview' and pg_temp.state() = s and pg_temp.last_log() = 'update_property_how_to:preview');
  perform pg_temp.t('preview: the text to save, the text it replaces, where', p -> 'words' ->> 'saved' = 'Friday' and p -> 'words' ->> 'replaced' = 'Tuesday'
    and p ->> 'field' = 'how_to' and p -> 'words' ->> 'section' = 'Trash' and p -> 'property' ->> 'slug' = 'p43-one');
  perform pg_temp.t('altered text: refused', public.agent_change('update_property_how_to', pg_temp.sec('Trash', 'Monday'), tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('another section: refused', public.agent_change('update_property_how_to', pg_temp.sec('Boat', 'Friday'), tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('the other field: refused', public.agent_change('update_property_how_to', pg_temp.sec('Trash', 'Friday', 'guidelines'), tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('another tool: refused', public.agent_change('add_property_how_to', a, tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('altered confirmation: refused', public.agent_change('update_property_how_to', a, tok || 'a') ->> 'outcome' = 'refused');
  perform pg_temp.be(1, 'second agent');
  perform pg_temp.t('the member''s other agent: refused', public.agent_change('update_property_how_to', a, tok) ->> 'outcome' = 'refused');
  perform pg_temp.be(2);
  perform pg_temp.t('someone else''s agent: refused', public.agent_change('update_property_how_to', a, tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('refusals are logged, and none changed anything', pg_temp.last_log() = 'update_property_how_to:refused' and pg_temp.state() = s);

  -- An edit on the site in between, anywhere in the field.
  perform pg_temp.be(1, 'browser');
  update public.properties set how_to = E'## Trash\nTuesday\n## Boat\nKeys moved' where id = pg_temp.id('2', 1);
  s := pg_temp.state();
  perform pg_temp.be(1);
  perform pg_temp.t('the field changed since the preview: refused', public.agent_change('update_property_how_to', a, tok) ->> 'message' like 'Something changed%' and pg_temp.state() = s);
  tok := public.agent_change('update_property_how_to', a) ->> 'confirm_token';
  perform pg_temp.be(1, 'browser');
  update public.properties set wifi_network = 'elsewhere' where id = pg_temp.id('2', 1);
  perform pg_temp.be(1);
  r := public.agent_change('update_property_how_to', a, tok);
  perform pg_temp.t('another field changed: still fine, and both stand', r ->> 'outcome' = 'done' and pg_temp.last_log() = 'update_property_how_to:ok'
    and pg_temp.doc() = E'## Trash\nFriday\n## Boat\nKeys moved' and (select wifi_network from public.properties where id = pg_temp.id('2', 1)) = 'elsewhere');
  perform pg_temp.off();
  select * into v from public.revisions where entity_id = pg_temp.id('2', 1) order by ctid desc limit 1;
  perform pg_temp.t('history: the field before and after, by the member, via the agent', v.entity_type = 'property' and v.changed_by = pg_temp.id('1', 1) and v.via_agent = 'Test Agent'
    and v.diff = jsonb_build_object('how_to', jsonb_build_object('before', E'## Trash\nTuesday\n## Boat\nKeys moved', 'after', E'## Trash\nFriday\n## Boat\nKeys moved')));
  s := pg_temp.state();
  perform pg_temp.be(1);
  r := public.agent_change('update_property_how_to', a, tok);
  perform pg_temp.t('the same call again: nothing more', r ->> 'outcome' = 'repeat' and pg_temp.state() = s and pg_temp.last_log() = 'update_property_how_to:repeat');
  perform pg_temp.t('a finished confirmation keeps no one''s words', r -> 'words' is null);

  tok := public.agent_change('add_property_how_to', pg_temp.sec('Trash', 'Bins')) ->> 'confirm_token';
  perform pg_temp.off();
  update public.agent_confirmations set expires_at = now() where used_at is null;
  s := pg_temp.state();
  perform pg_temp.be(1);
  perform pg_temp.t('expired: refused', public.agent_change('add_property_how_to', pg_temp.sec('Trash', 'Bins'), tok) ->> 'message' like '%expired%' and pg_temp.state() = s);
  r := public.agent_change('update_property_how_to', pg_temp.sec('Attic', 'x'));
  perform pg_temp.t('no such section: says which there are', r -> 'sections' = '["Trash", "Boat"]');
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Contacts, reminders, feedback
do $$
declare c jsonb := jsonb_build_object('property_id', pg_temp.id('2', 1), 'label', ' Plumber ', 'kind', 'service', 'phone', '555-0199'); r jsonb; p jsonb; s text; cid uuid; v public.property_contacts; x jsonb;
begin
  perform pg_temp.be(1);
  r := pg_temp.go('add_property_contact', c);
  cid := (r ->> 'id')::uuid;
  perform pg_temp.off();
  select * into v from public.property_contacts where id = cid;
  perform pg_temp.t('contact: added, tidied, at the end', r ->> 'outcome' = 'done' and v.label = 'Plumber' and v.kind = 'service' and v.updated_by = pg_temp.id('1', 1)
    and v.sort_order = (select max(sort_order) from public.property_contacts where property_id = v.property_id));
  perform pg_temp.be(1);
  perform pg_temp.t('contact: the same one again, refused', public.agent_change('add_property_contact', c) ->> 'message' like 'That contact is already there%');
  perform pg_temp.t('contact: needs a label', public.agent_change('add_property_contact', c || '{"label": " "}') ->> 'message' = 'Label is required.');
  perform pg_temp.t('contact: a made-up kind', public.agent_change('add_property_contact', c || '{"kind": "x"}') ->> 'outcome' = 'refused');
  p := public.agent_change('update_property_contact', jsonb_build_object('contact_id', cid, 'phone', '555-0200'));
  perform pg_temp.t('contact: the preview has before and after', p -> 'words' -> 'before' ->> 'phone' = '555-0199' and p -> 'words' -> 'after' ->> 'phone' = '555-0200' and p -> 'words' -> 'after' ->> 'label' = 'Plumber');
  perform pg_temp.be(2, 'browser');
  update public.property_contacts set notes = 'Closed Sundays' where id = cid;
  perform pg_temp.be(1);
  perform pg_temp.t('contact: changed since the preview, refused', public.agent_change('update_property_contact', jsonb_build_object('contact_id', cid, 'phone', '555-0200'), p ->> 'confirm_token') ->> 'message' like 'Something changed%');
  r := pg_temp.go('update_property_contact', jsonb_build_object('contact_id', cid, 'phone', '555-0200'));
  perform pg_temp.off();
  select * into v from public.property_contacts where id = cid;
  select diff into x from public.revisions where entity_id = cid order by ctid desc limit 1;
  perform pg_temp.t('contact: only the field given changes', v.phone = '555-0200' and v.notes = 'Closed Sundays' and v.label = 'Plumber' and x = '{"phone": {"before": "555-0199", "after": "555-0200"}}');
  perform pg_temp.be(1);
  perform pg_temp.t('contact: nothing to change', public.agent_change('update_property_contact', jsonb_build_object('contact_id', cid, 'phone', '555-0200')) ->> 'outcome' = 'refused');
  perform pg_temp.t('contact: can''t lose its label', public.agent_change('update_property_contact', jsonb_build_object('contact_id', cid, 'label', '')) ->> 'message' = 'Label is required.');
  perform pg_temp.t('contact: one that isn''t there', public.agent_change('update_property_contact', jsonb_build_object('contact_id', pg_temp.id('8', 999), 'phone', 'x')) ->> 'message' = 'Contact not found.');
  perform pg_temp.t('contact: a home that isn''t there', public.agent_change('add_property_contact', c || jsonb_build_object('property_id', pg_temp.id('2', 999))) ->> 'message' = 'Property not found.');

  x := jsonb_build_object('property_id', pg_temp.id('2', 1), 'title', 'Water bill', 'due_date', '2030-01-31', 'recurrence', 'monthly', 'notes', null);
  r := pg_temp.go('add_reminder', x);
  perform pg_temp.off();
  perform pg_temp.t('reminder: added, by the member, with its history', (select title = 'Water bill' and due_date = '2030-01-31' and recurrence = 'monthly' and created_by = pg_temp.id('1', 1) from public.property_reminders where id = (r ->> 'id')::uuid)
    and (select via_agent = 'Test Agent' and diff -> 'due_date' = '{"after": "2030-01-31"}' from public.revisions where entity_id = (r ->> 'id')::uuid));
  perform pg_temp.be(1);
  perform pg_temp.t('reminder: the same one again, refused', public.agent_change('add_reminder', x) ->> 'message' like 'That reminder is already there%');
  perform pg_temp.t('reminder: needs a name', public.agent_change('add_reminder', x || '{"title": ""}') ->> 'outcome' = 'refused');
  perform pg_temp.t('reminder: a made-up repeat', public.agent_change('add_reminder', x || '{"recurrence": "daily"}') ->> 'outcome' = 'refused');

  r := pg_temp.go('submit_feedback', '{"category": "problem", "message": " The map is upside down. "}');
  perform pg_temp.off();
  perform pg_temp.t('feedback: saved as the member''s, new', (select message = 'The map is upside down.' and category = 'problem' and status = 'new' and created_by = pg_temp.id('1', 1) from public.feedback where id = (r ->> 'id')::uuid));
  perform pg_temp.t('feedback: no history entry, which every member could read', not exists (select 1 from public.revisions where diff::text like '%upside down%'));
  perform pg_temp.be(1);
  perform pg_temp.t('feedback: the same again, refused', public.agent_change('submit_feedback', '{"message": "The map is upside down."}') ->> 'outcome' = 'refused');
  perform pg_temp.t('feedback: too long', public.agent_change('submit_feedback', jsonb_build_object('message', repeat('x', 2001))) ->> 'message' like 'That''s a bit long%');
  perform pg_temp.t('feedback: empty', public.agent_change('submit_feedback', '{"message": " "}') ->> 'message' = 'Please write a short message.');

  -- The site's way in: the same rules, one step.
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('site: a contact, a reminder and feedback', (public.save_change('add_property_contact', c) ->> 'ok')::boolean and (public.save_change('add_reminder', x) ->> 'ok')::boolean
    and (public.save_change('submit_feedback', '{"message": "Hello"}') ->> 'ok')::boolean);
  perform pg_temp.t('site: a contact that changed since is refused', public.save_change('update_property_contact', jsonb_build_object('contact_id', cid, 'name', 'Zed', 'notes', 'Zed', 'was', jsonb_build_object('name', 'Someone else', 'notes', (select c.notes from public.property_contacts c where c.id = cid)))) -> 'changed' = '["name"]' and (select c.name is distinct from 'Zed' and c.notes is distinct from 'Zed' from public.property_contacts c where c.id = cid));
  perform pg_temp.t('site: a contact''s label is required', public.save_change('update_property_contact', jsonb_build_object('contact_id', cid, 'label', '')) ->> 'message' = 'Label is required.');
  begin
    perform public.save_change('update_property_how_to', pg_temp.sec('Trash', 'x'));
    perform pg_temp.t('site: section edits aren''t offered', false);
  exception when invalid_parameter_value then
    perform pg_temp.t('site: section edits aren''t offered', true);
  end;
  perform pg_temp.be(3, 'browser');
  perform pg_temp.t('site: a guest can send feedback', (public.save_change('submit_feedback', '{"message": "Hello"}') ->> 'ok')::boolean);
  perform pg_temp.t('site: a guest can''t add a contact or a reminder', not (public.save_change('add_property_contact', c) ->> 'ok')::boolean and public.save_change('add_reminder', x) ->> 'message' = 'Guests can''t add reminders.');
  perform pg_temp.be(6, 'browser');
  perform pg_temp.t('site: a deactivated person can do nothing', not (public.save_change('submit_feedback', '{"message": "Hello"}') ->> 'ok')::boolean and not (public.save_change('add_reminder', x) ->> 'ok')::boolean);
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Who may, and no other way in
do $$
declare s text; k text; n int; tool text; f text; q text; tried int := 0;
  v_args jsonb := pg_temp.sec('Zed', 'x') || jsonb_build_object('contact_id', pg_temp.id('8', 1), 'label', 'Zed', 'title', 'Zed', 'due_date', '2031-01-01', 'message', 'Zed');
  c_tools text[] := array['add_property_how_to', 'update_property_how_to', 'add_property_contact', 'update_property_contact', 'add_reminder', 'submit_feedback'];
  v_writes text[];
begin
  s := pg_temp.state();
  perform pg_temp.be(3);
  foreach tool in array c_tools loop
    perform pg_temp.t('guest''s agent: ' || tool || ' refused', public.agent_change(tool, v_args) ->> 'outcome' = 'refused');
  end loop;
  foreach n in array array[1, 9, 2] loop
    perform pg_temp.be(n);
    perform pg_temp.t(n || ': may add a section and a contact', public.agent_change('add_property_how_to', v_args) ->> 'outcome' = 'preview' and public.agent_change('add_property_contact', v_args) ->> 'outcome' = 'preview');
  end loop;

  -- Every column of properties, then each write to each table, as an admin's agent.
  perform pg_temp.be(2);
  for q in select column_name from information_schema.columns where table_schema = 'public' and table_name = 'properties' order by ordinal_position loop
    if pg_temp.try(format('update public.properties set %I = %I', q, q)) > 0 then raise notice 'column % is open', q; tried := -1000; end if;
    tried := tried + 1;
  end loop;
  perform pg_temp.t('agent: no column of properties can be written directly (' || tried || ')', tried > 15);
  v_writes := array[
    'insert into public.properties (slug, name) values (''zed'', ''Zed'')', 'delete from public.properties',
    format('insert into public.property_contacts (property_id, label) values (%L, ''Zed'')', pg_temp.id('2', 1)), 'update public.property_contacts set label = ''Zed''', 'delete from public.property_contacts',
    format('insert into public.property_reminders (property_id, title, due_date) values (%L, ''Zed'', ''2031-01-01'')', pg_temp.id('2', 1)), 'update public.property_reminders set title = ''Zed''', 'delete from public.property_reminders',
    format('insert into public.feedback (message, created_by) values (''Zed'', %L)', pg_temp.id('1', 2)), 'update public.feedback set status = ''done''', 'delete from public.feedback'];
  foreach q in array v_writes loop
    perform pg_temp.t('agent, straight to the table: ' || left(q, 40), pg_temp.try(q) <= 0);
  end loop;
  perform pg_temp.t('agent: not the site''s function', pg_temp.try($q$ select public.save_change('submit_feedback', '{"message": "x"}') $q$) = -1);
  perform pg_temp.t('agent: still reads all four', (select count(*) from public.properties) > 0 and (select count(*) from public.property_contacts) > 0 and (select count(*) from public.property_reminders) > 0 and (select count(*) from public.feedback) > 0);
  foreach tool in array c_tools loop
    perform pg_temp.t('no log entry for a change it didn''t make: ' || tool, pg_temp.try(format(
      'insert into public.agent_tool_calls (client_id, tool, status) values (%L, %L, ''ok'')', pg_temp.id('e', 1), tool)) = -1);
  end loop;
  foreach k in array array['agent', 'browser'] loop
    perform pg_temp.be(2, k);
    foreach f in array array['run_change(''add_reminder'', ''{}'', true)', 'change_how_to(true, ''{}'', true)', 'change_property_contact(true, ''{}'', true)',
      'add_property_reminder(''{}'', true)', 'add_feedback(''{}'', true)', 'md_sections('''')', 'md_headings('''')', 'property_ref(null)'] loop
      perform pg_temp.t(k || ': can''t call ' || split_part(f, '(', 1), pg_temp.try('select public.' || f) = -1);
    end loop;
  end loop;
  perform pg_temp.t('browser: can''t use the agents'' way in', pg_temp.try($q$ select public.agent_change('submit_feedback', '{}') $q$) = -1);
  perform pg_temp.be(1, 'gone');
  perform pg_temp.t('disconnected agent: refused', pg_temp.try($q$ select public.agent_change('submit_feedback', '{}') $q$) = -1);
  perform pg_temp.be(6);
  perform pg_temp.t('deactivated person''s agent: refused', pg_temp.try($q$ select public.agent_change('submit_feedback', '{}') $q$) = -1);
  perform pg_temp.off();
  perform set_config('role', 'anon', true);
  perform pg_temp.t('signed out: nothing', pg_temp.try($q$ select public.agent_change('submit_feedback', '{}') $q$) = -1 and pg_temp.try($q$ select public.save_change('submit_feedback', '{}') $q$) = -1);
  perform pg_temp.off();
  perform pg_temp.t('and none of it changed anything', pg_temp.state() = s);

  -- Browser sessions write as before.
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('member''s browser: edits a property, contacts and reminders directly',
    pg_temp.try('update public.properties set description = ''Zed''') > 0 and pg_temp.try(v_writes[3]) = 1 and pg_temp.try(v_writes[4]) > 0 and pg_temp.try(v_writes[6]) = 1 and pg_temp.try(v_writes[7]) > 0 and pg_temp.try(v_writes[8]) > 0);
  perform pg_temp.be(2, 'browser');
  perform pg_temp.t('admin''s browser: adds and removes a property, and triages feedback',
    pg_temp.try(v_writes[1]) = 1 and pg_temp.try('delete from public.properties where slug = ''zed''') = 1 and pg_temp.try(v_writes[9]) = 1 and pg_temp.try(v_writes[10]) > 0 and pg_temp.try(v_writes[11]) > 0);
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Never unrecorded
do $$
declare a jsonb := pg_temp.sec('Log', 'x'); tok text; s text; v_failed boolean := false;
begin
  perform pg_temp.be(1);
  tok := public.agent_change('add_property_how_to', a) ->> 'confirm_token';
  perform pg_temp.off();
  s := pg_temp.state();
  create function pg_temp.no_log() returns trigger language plpgsql as 'begin raise exception ''the log is down''; end';
  create trigger no_log before insert on public.agent_tool_calls for each row execute function pg_temp.no_log();
  perform pg_temp.be(1);
  begin
    perform public.agent_change('add_property_how_to', a, tok);
  exception when raise_exception then v_failed := true;
  end;
  perform pg_temp.off();
  drop trigger no_log on public.agent_tool_calls;
  perform pg_temp.t('if the log can''t be written, nothing is', v_failed and pg_temp.state() = s);
  perform pg_temp.be(1);
  perform pg_temp.t('and the same call works once the log is back', public.agent_change('add_property_how_to', a, tok) ->> 'outcome' = 'done');
  perform pg_temp.off();
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

-- PRD 43 s3: invitations, guest access and a property's status, by a person or
-- their agent. Run as postgres on a SCRATCH database with every migration
-- applied:
--
--   supabase/tests/scratch-db.sh s3
--   psql -d s3 -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s3.sql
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
insert into auth.oauth_clients (id, client_name) values (pg_temp.id('e', 1), 'Test Agent');
-- Someone who signs in with one address and shows another on their profile.
set session_replication_role = replica;
update public.profiles set email = 'shown@test.local' where id = pg_temp.id('1', 4);
set session_replication_role = origin;

create function pg_temp.be(p_n int, p_kind text default 'agent') returns void language plpgsql as $$
declare
  c jsonb := jsonb_build_object('sub', pg_temp.id('1', p_n), 'role', 'authenticated');
  strong jsonb := jsonb_build_object('aal', 'aal2', 'iat', extract(epoch from now())::bigint, 'amr', jsonb_build_array(
    jsonb_build_object('method', 'totp', 'timestamp', extract(epoch from now())::bigint)));
begin
  c := c || case p_kind
    when 'browser' then jsonb_build_object('session_id', pg_temp.id('c', p_n))
    when 'strong browser' then strong || jsonb_build_object('session_id', pg_temp.id('c', p_n))
    -- Everything a strong session has, but an agent's.
    when 'strong agent' then strong || jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1))
    when 'agent' then jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1))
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
    (select string_agg(x::text, '|' order by id) from public.invitations x),
    (select string_agg(x::text, '|' order by property_id, profile_id) from public.property_guests x),
    (select string_agg(x::text, '|' order by id) from public.profiles x),
    (select string_agg(x::text, '|' order by id) from public.bookings x),
    (select count(*) from public.revisions))) $$;
create function pg_temp.last_log() returns text language sql security definer as $$
  select tool || ':' || status from public.agent_tool_calls order by ctid desc limit 1 $$;
create function pg_temp.reset() returns void language sql security definer as $$
  delete from public.invitations;
  delete from public.property_guests where booking_id is null or profile_id = pg_temp.id('1', 4);
  delete from public.revisions where entity_type in ('invitation', 'property');
$$;
-- Preview and confirm; the refusal if the preview is refused.
create function pg_temp.go(p_tool text, p_args jsonb) returns jsonb language plpgsql as $$
declare p jsonb := public.agent_change(p_tool, p_args);
begin
  if p ->> 'outcome' <> 'preview' then return p; end if;
  return public.agent_change(p_tool, p_args, p ->> 'confirm_token');
end $$;
create function pg_temp.guest(p_email text, p_property int default 1, p_stay int default null) returns jsonb language sql as $$
  select jsonb_build_object('email', p_email, 'property_id', pg_temp.id('2', p_property), 'booking_id', pg_temp.id('3', p_stay)) $$;
grant all on all functions in schema pg_temp to authenticated, anon;

-- ------------------------------------------------------- Who may, each way in
do $$
declare
  w record; k text; r jsonb; s text; v_may boolean;
  v_new jsonb := '{"email": "p43-new@test.local", "role": "member"}';
begin
  for w in select * from (values (1, 'member'), (9, 'property admin'), (2, 'site admin'), (3, 'guest'), (6, 'deactivated')) v(n, who) loop
    foreach k in array array['browser', 'agent'] loop
      continue when k = 'agent' and w.n = 6;
      v_may := w.n in (1, 2, 9);
      perform pg_temp.reset(); s := pg_temp.state();
      perform pg_temp.be(w.n, k);
      r := case k when 'browser' then public.save_change('invite_member', v_new) else pg_temp.go('invite_member', v_new) end;
      perform pg_temp.off();
      perform pg_temp.t(format('%s (%s): %s invite a member', w.who, k, case when v_may then 'can' else 'can''t' end),
        (r ->> 'ok')::boolean = v_may and (pg_temp.state() = s) <> v_may
        and (select count(*) from public.invitations where email = 'p43-new@test.local' and role = 'member' and status = 'pending'
               and invited_by = pg_temp.id('1', w.n) and expires_at = now() + interval '30 days') = v_may::int
        and (select count(*) from public.revisions where entity_type = 'invitation' and changed_by = pg_temp.id('1', w.n)
               and diff = '{"role": {"after": "member"}}' and (via_agent is not null) = (k = 'agent')) = v_may::int);

      perform pg_temp.reset(); s := pg_temp.state();
      perform pg_temp.be(w.n, k);
      r := case k when 'browser' then public.save_change('invite_guest', pg_temp.guest('p43-4@test.local', 1, 1)) else pg_temp.go('invite_guest', pg_temp.guest('p43-4@test.local', 1, 1)) end;
      perform pg_temp.off();
      perform pg_temp.t(format('%s (%s): %s let a guest in', w.who, k, case when v_may then 'can' else 'can''t' end),
        (r ->> 'ok')::boolean = v_may and (pg_temp.state() = s) <> v_may
        and (select count(*) from public.property_guests where property_id = pg_temp.id('2', 1) and profile_id = pg_temp.id('1', 4)
               and booking_id = pg_temp.id('3', 1) and granted_by = pg_temp.id('1', w.n)) = v_may::int
        and (select count(*) from public.revisions where entity_type = 'property' and diff ? 'guest') = v_may::int);

      for i in 1..2 loop
        v_may := w.n = 2 or (w.n = 9 and i = 1);
        s := pg_temp.state();
        perform pg_temp.be(w.n, k);
        r := case k when 'browser' then public.save_change('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', i), 'status', 'inactive'))
                    else pg_temp.go('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', i), 'status', 'inactive')) end;
        perform pg_temp.off();
        perform pg_temp.t(format('%s (%s): %s retire %s', w.who, k, case when v_may then 'can' else 'can''t' end, case i when 1 then 'Property One' else 'Property Two' end),
          (r ->> 'ok')::boolean = v_may and (pg_temp.state() = s) <> v_may
          and ((select status from public.properties where id = pg_temp.id('2', i)) = 'inactive') = v_may
          and (select count(*) from public.revisions where entity_id = pg_temp.id('2', i) and diff -> 'status' ->> 'after' = 'inactive') = v_may::int);
        perform set_config('session_replication_role', 'replica', true);
        update public.properties set status = case i when 1 then 'active' else 'maintenance' end where id = pg_temp.id('2', i);
        perform set_config('session_replication_role', 'origin', true);
        delete from public.revisions where entity_id = pg_temp.id('2', i);
      end loop;
    end loop;
  end loop;
  perform pg_temp.reset();
end $$;

-- ------------------------------------------------------- Administrators
do $$
declare
  r jsonb; s text := pg_temp.state(); k text; n int; v_role text;
  v_admin jsonb := '{"email": "p43-new@test.local", "role": "admin"}';
begin
  foreach n in array array[1, 9, 2] loop
    foreach k in array array['agent', 'strong agent'] loop
      perform pg_temp.be(n, k);
      r := public.agent_change('invite_member', v_admin);
      perform pg_temp.t(format('%s of %s: can''t invite an administrator', k, n), r ->> 'outcome' = 'refused' and r ->> 'message' like 'An agent can''t invite an administrator%' and not r ? 'confirm_token');
      foreach v_role in array array[' admin ', 'ADMIN', 'owner', ''] loop
        r := public.agent_change('invite_member', jsonb_build_object('email', 'p43-new@test.local', 'role', v_role));
        perform pg_temp.t(format('%s of %s: nor with a role of "%s"', k, n, v_role), r ->> 'outcome' = 'refused');
      end loop;
      r := public.agent_change('invite_guest', pg_temp.guest('p43-new@test.local') || '{"role": "admin"}');
      perform pg_temp.t(format('%s of %s: a role on a guest''s invitation is ignored', k, n), r ->> 'role' = 'guest');
      perform pg_temp.t(format('%s of %s: nor by the table', k, n), pg_temp.try(format(
        'insert into public.invitations (email, role, invited_by, token) values (''p43-new@test.local'', ''admin'', %L, ''t'')', pg_temp.id('1', n))) = -1);
      perform pg_temp.off();
    end loop;
  end loop;
  perform pg_temp.be(1);
  r := public.agent_change('invite_member', '{"email": "p43-new@test.local", "role": "guest"}');
  perform pg_temp.t('agent: a guest is invited with invite_guest', r ->> 'outcome' = 'refused');
  -- A preview of a member's invitation can't be confirmed as an administrator's.
  r := public.agent_change('invite_member', '{"email": "p43-new@test.local", "role": "member"}');
  r := public.agent_change('invite_member', v_admin, r ->> 'confirm_token');
  perform pg_temp.t('agent: nor by changing the role after the preview', r ->> 'outcome' = 'refused');
  perform pg_temp.be(1, 'strong browser');
  r := public.save_change('invite_member', v_admin);
  perform pg_temp.t('member''s browser: can''t', r ->> 'message' = 'Only an admin can invite a new admin.' and not r ? 'needs_strong');
  perform pg_temp.be(2, 'browser');
  r := public.save_change('invite_member', v_admin);
  perform pg_temp.t('admin''s browser: asked to confirm it''s them', not (r ->> 'ok')::boolean and (r ->> 'needs_strong')::boolean);
  perform pg_temp.off();
  perform pg_temp.t('and none of it changed anything', pg_temp.state() = s);
  perform pg_temp.be(2, 'strong browser');
  r := public.save_change('invite_member', v_admin);
  perform pg_temp.off();
  perform pg_temp.t('admin''s browser, confirmed: can', (r ->> 'ok')::boolean and exists (select 1 from public.invitations where role = 'admin' and invited_by = pg_temp.id('1', 2)));
  perform pg_temp.reset();
end $$;

-- ------------------------------------------------------- What's asked for
do $$
declare
  r jsonb; s text; k text; c record;
  v_new text := 'p43-new@test.local';
begin
  s := pg_temp.state();
  foreach k in array array['browser', 'agent'] loop
    perform pg_temp.be(2, k);
    for c in select * from (values
      ('invite_member', '{"role": "member"}'::jsonb, 'Please enter a valid email.'),
      ('invite_member', '{"role": "member", "email": " "}', 'Please enter a valid email.'),
      ('invite_member', '{"role": "member", "email": "a@b"}', 'Please enter a valid email.'),
      ('invite_member', '{"role": "member", "email": "a@b.c, d@e.f"}', 'Please enter a valid email.'),
      ('invite_member', jsonb_build_object('role', 'member', 'email', E'a@b.c\nd'), 'Please enter a valid email.'),
      ('invite_member', '{"email": "p43-new@test.local"}', 'Pick a role.'),
      ('invite_guest', '{"email": "p43-new@test.local"}', 'Pick a property to grant the guest access to.'),
      ('invite_guest', pg_temp.guest(v_new, 99), 'Property not found.'),
      ('invite_guest', pg_temp.guest(v_new, 1, 3), 'That stay isn''t at this property.'),
      ('invite_guest', pg_temp.guest('p43-4@test.local', 1, 3), 'That stay isn''t at this property.'),
      ('invite_guest', pg_temp.guest(v_new, 1, 99), 'That stay isn''t at this property.'),
      ('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1)), 'Pick a status.'),
      ('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', 'retired'), 'Pick a status.'),
      ('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 99), 'status', 'active'), 'Property not found.'),
      ('set_property_status', '{"status": "active"}', 'Property not found.')
    ) v(tool, args, says) loop
      r := case k when 'browser' then public.save_change(c.tool, c.args) else public.agent_change(c.tool, c.args) end;
      perform pg_temp.t(format('%s: %s %s is refused: %s', k, c.tool, c.args - 'property_id' - 'booking_id', c.says), not (r ->> 'ok')::boolean and r ->> 'message' = c.says);
    end loop;
    perform pg_temp.off();
  end loop;
  perform pg_temp.be(2, 'browser');
  r := public.save_change('invite_member', '{"email": "p43-new@test.local", "role": "guest"}');
  perform pg_temp.t('the form''s guest needs a property too', r ->> 'message' = 'Pick a property to grant the guest access to.');
  r := public.save_change('invite_member', pg_temp.guest(v_new, 1, 3) || '{"role": "guest"}');
  perform pg_temp.t('and a stay at that property', r ->> 'message' = 'That stay isn''t at this property.');
  perform pg_temp.off();
  perform pg_temp.t('and none of it changed anything', pg_temp.state() = s);

  -- What's kept.
  perform pg_temp.be(1);
  r := pg_temp.go('invite_member', '{"email": " P43-New@Test.local ", "role": "member", "relation": "other", "relation_note": " Second cousin "}');
  perform pg_temp.off();
  perform pg_temp.t('an address is trimmed and in lower case, and the relation is kept', (select (email, relation_to_inviter, relation_note) = (v_new, 'other', 'Second cousin') from public.invitations));
  perform pg_temp.t('the token is never in an answer', r ->> 'outcome' = 'done' and (select position(token in r::text) = 0 and not r ? 'token' and length(token) = 36 from public.invitations));
  perform pg_temp.t('nor in what''s kept for a repeat, which has no address either', (select count(*) = 1 and bool_and(position(i.token in a.result::text) = 0 and a.result::text !~ '@|cousin' and not a.result ? 'words')
      from public.invitations i join public.agent_confirmations a on a.result ->> 'id' = i.id::text));
  perform pg_temp.t('nor in the history members can read', (select count(*) = 1 and bool_and(diff::text !~ '@' and position(i.token in diff::text) = 0 and diff::text !~ 'cousin') from public.revisions, public.invitations i where entity_type = 'invitation'));
  perform pg_temp.reset();
  perform pg_temp.be(1);
  r := pg_temp.go('invite_guest', pg_temp.guest(v_new, 1, 1) || '{"relation": "child", "relation_note": "x"}');
  perform pg_temp.off();
  perform pg_temp.t('a guest''s invitation has the property and stay, and no relation', r ->> 'gives' = 'invitation' and (select (role, grant_property_id, grant_booking_id) = ('guest', pg_temp.id('2', 1), pg_temp.id('3', 1)) and relation_to_inviter is null and relation_note is null from public.invitations));

  -- It works: signing up gives the access, with the stay.
  insert into auth.users (id, email) values (pg_temp.id('1', 50), v_new);
  perform pg_temp.t('and signing up with it lets them in', (select status from public.invitations) = 'accepted' and exists (
    select 1 from public.property_guests where profile_id = pg_temp.id('1', 50) and property_id = pg_temp.id('2', 1) and booking_id = pg_temp.id('3', 1)));
  delete from auth.users where id = pg_temp.id('1', 50);
  delete from public.profiles where id = pg_temp.id('1', 50);
  perform pg_temp.reset();
end $$;

-- ------------------------------------------------------- Who's here already
do $$
declare r jsonb; s text; c record;
begin
  -- Two people waiting: one invitation still good, one that ran out.
  insert into public.invitations (email, role, invited_by, token, expires_at) values
    ('P43-Waiting@test.local', 'member', pg_temp.id('1', 2), 'w', now() + interval '1 day'),
    ('p43-old@test.local', 'member', pg_temp.id('1', 2), 'o', now() - interval '1 day');
  s := pg_temp.state();
  perform pg_temp.be(1);
  for c in select * from (values
    ('invite_member', '{"email": "p43-9@test.local", "role": "member"}'::jsonb, '%already a member.'),
    ('invite_member', '{"email": "p43-4@test.local", "role": "member"}', '%already has a guest account%'),
    ('invite_member', '{"email": "p43-6@test.local", "role": "member"}', '%turned off%'),
    ('invite_member', '{"email": "p43-waiting@test.local", "role": "member"}', 'There is already a pending invitation for p43-waiting@test.local.'),
    ('invite_member', '{"email": "p43-old@test.local", "role": "member"}', '%already a pending invitation%run out%'),
    ('invite_guest', pg_temp.guest('p43-2@test.local'), '%already a member%'),
    ('invite_guest', pg_temp.guest('p43-6@test.local'), '%turned off%'),
    ('invite_guest', pg_temp.guest('p43-3@test.local'), '%already on this property''s guest list%'),
    ('invite_guest', pg_temp.guest('p43-waiting@test.local'), 'There is already a pending invitation for p43-waiting@test.local.'),
    ('invite_guest', pg_temp.guest('p43-new@test.local', 1, 4), '%over, cancelled or declined%'),
    ('invite_guest', pg_temp.guest('p43-new@test.local', 1, 6), '%over, cancelled or declined%')
  ) v(tool, args, says) loop
    r := public.agent_change(c.tool, c.args);
    perform pg_temp.t(format('agent: %s %s is refused', c.tool, c.args ->> 'email'), r ->> 'outcome' = 'refused' and r ->> 'message' like c.says);
  end loop;
  perform pg_temp.be(1, 'browser');
  r := public.save_change('invite_guest', pg_temp.guest('p43-3@test.local'));
  perform pg_temp.t('browser: someone on the list, in the page''s words', r ->> 'message' = 'p43-3@test.local already has access to this property. To link them to a stay, use the button beside their name.');
  r := public.save_change('invite_guest', pg_temp.guest('p43-old@test.local'));
  perform pg_temp.t('browser: someone waiting, in the page''s words', r ->> 'message' = 'There is already a pending invitation for p43-old@test.local.');
  perform pg_temp.off();
  perform pg_temp.t('and none of it changed anything', pg_temp.state() = s);
  perform pg_temp.reset();

  -- By the address they sign in with, not the one on their profile.
  perform pg_temp.be(1);
  r := public.agent_change('invite_guest', pg_temp.guest('p43-4@test.local'));
  perform pg_temp.t('someone with an account is found by the address they sign in with', r ->> 'gives' = 'access' and r -> 'words' ->> 'name' = 'Nora Nogrant');
  r := public.agent_change('invite_guest', pg_temp.guest('shown@test.local'));
  perform pg_temp.t('and not by the one their profile shows', r ->> 'gives' = 'invitation');
  perform pg_temp.be(1, 'browser');
  r := public.save_change('invite_guest', pg_temp.guest('shown@test.local'));
  perform pg_temp.t('the same from the page', r ->> 'gives' = 'invitation');
  r := public.save_change('invite_member', pg_temp.guest('p43-4@test.local', 2) || '{"role": "guest"}');
  perform pg_temp.t('the invitation form always makes an invitation, as before', r ->> 'gives' = 'invitation');
  perform pg_temp.off();
  perform pg_temp.reset();
end $$;

-- ------------------------------------------------------- A property's status
do $$
declare r jsonb; s text; v_status text;
begin
  perform pg_temp.be(9);
  r := public.agent_change('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', 'inactive'));
  perform pg_temp.t('preview: counts what''s ahead', r -> 'upcoming' = '{"approved": 2, "pending": 2}' and r ->> 'before' = 'active' and r ->> 'after' = 'inactive');
  perform pg_temp.t('and lists it in order, declined and cancelled left out', (select array_agg(x ->> 'id') from jsonb_array_elements(r -> 'words' -> 'stays') x)
    = array[pg_temp.id('3', 1), pg_temp.id('3', 2), pg_temp.id('3', 5), pg_temp.id('3', 8)]::text[]);
  r := public.agent_change('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', 'active'));
  perform pg_temp.t('agent: already that', r ->> 'outcome' = 'refused' and r ->> 'message' like '%already%');
  perform pg_temp.off(); s := pg_temp.state();
  perform pg_temp.be(9, 'browser');
  r := public.save_change('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', 'active'));
  perform pg_temp.off();
  perform pg_temp.t('browser: already that, nothing written', (r ->> 'ok')::boolean and pg_temp.state() = s);

  -- Someone checking out today isn't ahead; someone here now is. More than 20 are counted, not listed.
  perform set_config('session_replication_role', 'replica', true);
  insert into public.bookings (property_id, requested_by, start_date, end_date, status, guest_count)
  select pg_temp.id('2', 3), pg_temp.id('1', 1), d + n, d + n + 1, 'approved', 1
    from generate_series(-1, 28) n, (select (now() at time zone 'America/Los_Angeles')::date as d) x;
  perform set_config('session_replication_role', 'origin', true);
  perform pg_temp.be(2);
  r := public.agent_change('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 3), 'status', 'active'));
  perform pg_temp.off();
  perform pg_temp.t('a long list: all counted, 20 shown', r -> 'upcoming' = '{"approved": 29, "pending": 0}' and jsonb_array_length(r -> 'words' -> 'stays') = 20);

  -- No booking is changed, whatever the status, and the site's rules still answer.
  s := (select md5(string_agg(b::text, '|' order by id)) from public.bookings b);
  foreach v_status in array array['maintenance', 'inactive', 'active'] loop
    perform pg_temp.be(9);
    r := pg_temp.go('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', v_status));
    perform pg_temp.off();
    perform pg_temp.t('no stay is touched by ' || v_status, r ->> 'outcome' = 'done' and s = (select md5(string_agg(b::text, '|' order by id)) from public.bookings b));
    perform pg_temp.be(9);
    r := public.agent_booking('request_booking', jsonb_build_object('property_id', pg_temp.id('2', 1), 'start_date', current_date + 100, 'end_date', current_date + 101));
    perform pg_temp.t('and a new request is then ' || case v_status when 'maintenance' then 'left waiting' when 'inactive' then 'refused' else 'approved' end,
      case v_status when 'maintenance' then r ->> 'status_after' = 'pending' when 'inactive' then r ->> 'outcome' = 'refused' else r ->> 'status_after' = 'approved' end);
    perform pg_temp.off();
  end loop;
  -- A guest's leftover admin row gives them nothing.
  insert into public.property_admins (property_id, profile_id) values (pg_temp.id('2', 1), pg_temp.id('1', 3));
  perform pg_temp.be(3, 'browser');
  r := public.save_change('set_property_status', jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', 'inactive'));
  perform pg_temp.t('a guest can''t, even listed as the property''s admin', r ->> 'message' = 'Not authorized to change this property''s status');
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Ways in
do $$
declare k text; f text; s text := pg_temp.state(); tool text; r jsonb; tok text; v_failed boolean;
begin
  foreach tool in array array['invite_member', 'invite_guest', 'set_property_status'] loop
    perform pg_temp.be(2);
    perform pg_temp.t(tool || ', agent: not the site''s function', pg_temp.try(format('select public.save_change(%L, ''{}'')', tool)) = -1);
    perform pg_temp.t(tool || ', agent: can''t log a change it didn''t make', pg_temp.try(format(
      'insert into public.agent_tool_calls (client_id, tool, status) values (%L, %L, ''ok'')', pg_temp.id('e', 1), tool)) = -1);
    perform pg_temp.be(2, 'browser');
    perform pg_temp.t(tool || ', browser: not the agents'' function', pg_temp.try(format('select public.agent_change(%L, ''{}'')', tool)) = -1);
    perform pg_temp.be(1, 'gone');
    perform pg_temp.t(tool || ', disconnected agent: refused', pg_temp.try(format('select public.agent_change(%L, ''{}'')', tool)) = -1);
    perform pg_temp.be(6);
    perform pg_temp.t(tool || ', deactivated person''s agent: refused', pg_temp.try(format('select public.agent_change(%L, ''{}'')', tool)) = -1);
    perform pg_temp.off();
    perform set_config('role', 'anon', true);
    perform pg_temp.t(tool || ', signed out: refused', pg_temp.try(format('select public.save_change(%L, ''{}'')', tool)) = -1 and pg_temp.try(format('select public.agent_change(%L, ''{}'')', tool)) = -1);
    perform pg_temp.off();
  end loop;
  foreach k in array array['agent', 'browser'] loop
    perform pg_temp.be(2, k);
    foreach f in array array['run_change(''invite_member'', ''{}'', true)', 'change_invitation(true, ''{}'', true)', 'change_property_status(''{}'', true)', 'stay_ref(null)'] loop
      perform pg_temp.t(k || ': can''t call ' || split_part(f, '(', 1), pg_temp.try('select public.' || f) = -1);
    end loop;
    perform pg_temp.off();
  end loop;
  perform pg_temp.t('and none of it changed anything', pg_temp.state() = s);

  -- Never unrecorded.
  foreach tool in array array['invite_member', 'invite_guest', 'set_property_status'] loop
    r := case tool when 'invite_member' then '{"email": "p43-new@test.local", "role": "member"}'::jsonb when 'invite_guest' then pg_temp.guest('p43-4@test.local')
      else jsonb_build_object('property_id', pg_temp.id('2', 1), 'status', 'maintenance') end;
    perform pg_temp.be(2);
    tok := public.agent_change(tool, r) ->> 'confirm_token';
    perform pg_temp.t(tool || ': the preview is logged as one', pg_temp.last_log() = tool || ':preview');
    perform pg_temp.off();
    s := pg_temp.state(); v_failed := false;
    create function pg_temp.no_log() returns trigger language plpgsql as 'begin raise exception ''the log is down''; end';
    create trigger no_log before insert on public.agent_tool_calls for each row execute function pg_temp.no_log();
    perform pg_temp.be(2);
    begin perform public.agent_change(tool, r, tok); exception when raise_exception then v_failed := true; end;
    perform pg_temp.off();
    drop trigger no_log on public.agent_tool_calls;
    drop function pg_temp.no_log();
    perform pg_temp.t(tool || ': if the log can''t be written, nothing is', v_failed and pg_temp.state() = s);
    perform pg_temp.be(2);
    perform pg_temp.t(tool || ': the same call works once the log is back', public.agent_change(tool, r, tok) ->> 'outcome' = 'done' and pg_temp.last_log() = tool || ':ok');
    perform pg_temp.t(tool || ': and again does nothing more', public.agent_change(tool, r, tok) ->> 'outcome' = 'repeat' and pg_temp.last_log() = tool || ':repeat');
    perform pg_temp.off();
  end loop;
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
do $$ begin
  if exists (select 1 from results where not ok) then raise exception 'FAILED: see above'; end if;
end $$;
rollback;

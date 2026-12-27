-- PRD 43 s2a: booking changes by a person or their agent. Run as postgres on a
-- SCRATCH database with every migration applied:
--
--   supabase/tests/scratch-db.sh s2a
--   psql -d s2a -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s2a.sql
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

insert into auth.oauth_clients (id, client_name) values
  (pg_temp.id('e', 1), E'Test   Agent\n' || repeat('x', 100)), (pg_temp.id('e', 2), 'Other Agent');
-- Mia (1) also has a second agent, with a session of its own.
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
-- Everything a booking change can touch, as one value: equal means untouched.
create function pg_temp.state() returns text language sql security definer as $$
  select md5(coalesce((select string_agg(b::text, '|' order by id) from public.bookings b), ''))
      || (select count(*) from public.revisions) $$;
create function pg_temp.logged() returns text[] language sql security definer as $$
  select coalesce(array_agg(tool || ':' || status order by ctid), '{}') from public.agent_tool_calls $$;
create function pg_temp.last_log() returns text language sql security definer as $$
  select tool || ':' || status from public.agent_tool_calls order by ctid desc limit 1 $$;
create function pg_temp.stay(p_prop int, p_from date, p_nights int, p_extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('property_id', pg_temp.id('2', p_prop), 'start_date', p_from, 'end_date', p_from + p_nights, 'guest_count', 2) || p_extra $$;
create function pg_temp.bk(p_n int) returns jsonb language sql as $$
  select jsonb_build_object('booking_id', pg_temp.id('3', p_n)) $$;
grant all on all functions in schema pg_temp to authenticated, anon;

-- A date well clear of the fixtures, and never in Property One's July peak.
create temp table d on commit drop as
  select (case when extract(month from current_date + 60) in (6, 7) then current_date + 130 else current_date + 60 end)::date as quiet,
         make_date(extract(year from current_date)::int + 2, 7, 10) as peak;
grant select on d to authenticated;

-- ------------------------------------------------------- Request: two steps
do $$
declare q date := (select quiet from d); pk date := (select peak from d);
  a jsonb := pg_temp.stay(1, q, 3, '{"notes": " Bringing the dog "}'); p jsonb; r jsonb; s text; tok text; b public.bookings;
begin
  perform pg_temp.be(1);
  s := pg_temp.state();
  p := public.agent_booking('request_booking', a);
  tok := p ->> 'confirm_token';
  perform pg_temp.t('request: a preview changes nothing', p ->> 'outcome' = 'preview' and pg_temp.state() = s);
  perform pg_temp.t('request: it says the stay is booked right away', p ->> 'status_after' = 'approved' and p -> 'waits_for' = '[]');
  perform pg_temp.t('request: the preview is logged as a preview', pg_temp.last_log() = 'request_booking:preview');
  perform pg_temp.t('request: no confirmation is stored in the clear', not exists (select 1 from public.agent_tool_calls where args_hash = tok));

  -- Wrong hands and wrong requests, all with a real confirmation.
  perform pg_temp.t('altered dates: refused', public.agent_booking('request_booking', a || jsonb_build_object('end_date', q + 4), tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('altered notes: refused', public.agent_booking('request_booking', a || '{"notes": "x"}', tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('altered confirmation: refused', public.agent_booking('request_booking', a, tok || 'a') ->> 'outcome' = 'refused');
  perform pg_temp.t('empty confirmation: refused', public.agent_booking('request_booking', a, '') ->> 'outcome' = 'refused');
  perform pg_temp.be(1, 'second agent');
  perform pg_temp.t('the same member''s other agent: refused', public.agent_booking('request_booking', a, tok) ->> 'outcome' = 'refused');
  perform pg_temp.be(9);
  perform pg_temp.t('another member''s agent: refused', public.agent_booking('request_booking', a, tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('refusals are logged as refused', pg_temp.last_log() = 'request_booking:refused');
  perform pg_temp.t('and none of them changed anything', pg_temp.state() = s);

  perform pg_temp.be(1);
  r := public.agent_booking('request_booking', a, tok);
  perform pg_temp.off();
  select * into b from public.bookings where id = (r ->> 'booking_id')::uuid;
  perform pg_temp.t('confirmed: the stay is booked, as this member', r ->> 'outcome' = 'done' and b.requested_by = pg_temp.id('1', 1)
    and b.status = 'approved' and b.approved_by = b.requested_by and b.approved_at is not null and b.notes = 'Bringing the dog');
  perform pg_temp.t('confirmed: logged as done', pg_temp.last_log() = 'request_booking:ok');
  perform pg_temp.t('confirmed: history names the member and the agent, name tidied',
    (select v.changed_by = b.requested_by and v.via_client_id = pg_temp.id('e', 1)::text and v.via_agent like 'Test Agent xxx%' and char_length(v.via_agent) = 60
       from public.revisions v where v.entity_id = b.id));

  s := pg_temp.state();
  perform pg_temp.be(1);
  r := public.agent_booking('request_booking', a, tok);
  perform pg_temp.t('the same call again: the first answer, and nothing else', r ->> 'outcome' = 'repeat' and (r ->> 'booking_id')::uuid = b.id and pg_temp.state() = s);
  perform pg_temp.t('logged as a repeat', pg_temp.last_log() = 'request_booking:repeat');
  perform pg_temp.t('a used confirmation with another request: refused', public.agent_booking('request_booking', a || '{"guest_count": 3}', tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('starting over for the same dates: refused', public.agent_booking('request_booking', a) ->> 'message' like 'This member already has%');
  perform pg_temp.t('emails: claimed once', public.agent_claim_emails(tok));
  perform pg_temp.t('emails: not twice', not public.agent_claim_emails(tok));

  -- Dates
  perform pg_temp.t('over an approved stay: refused', public.agent_booking('request_booking', pg_temp.stay(1, q + 2, 3)) ->> 'message' like 'These dates conflict%');
  perform pg_temp.t('arriving on its checkout day: fine', public.agent_booking('request_booking', pg_temp.stay(1, q + 3, 1)) ->> 'status_after' = 'approved');
  perform pg_temp.t('in the past: refused', public.agent_booking('request_booking', pg_temp.stay(1, current_date - 5, 2)) ->> 'message' = 'Those dates are in the past.');
  perform pg_temp.t('no nights: refused', public.agent_booking('request_booking', pg_temp.stay(1, q + 9, 0)) ->> 'outcome' = 'refused');
  perform pg_temp.t('too many people: refused', public.agent_booking('request_booking', pg_temp.stay(1, q + 9, 1, '{"guest_count": 9}')) ->> 'message' = 'This property sleeps at most 8.');
  p := public.agent_booking('request_booking', pg_temp.stay(1, pk, 2));
  perform pg_temp.t('peak dates: waits for an admin', p ->> 'status_after' = 'pending' and p -> 'waits_for' = '["peak_dates"]');
  p := public.agent_booking('request_booking', pg_temp.stay(1, current_date + 21, 3));
  perform pg_temp.t('over a waiting request: waits too', p ->> 'status_after' = 'pending' and p -> 'waits_for' ? 'overlapping_request');
  p := public.agent_booking('request_booking', pg_temp.stay(2, q, 2));
  perform pg_temp.t('home in maintenance: waits for an admin', p ->> 'status_after' = 'pending' and p -> 'waits_for' = '["maintenance"]');
  perform pg_temp.t('retired home: refused', public.agent_booking('request_booking', pg_temp.stay(3, q, 2)) ->> 'message' like '%retired%');
  -- The site follows the same two rules.
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('site: retired home refused', not (public.save_booking('request', pg_temp.stay(3, q, 2)) ->> 'ok')::boolean);
  perform pg_temp.t('site: maintenance waits', public.save_booking('request', pg_temp.stay(2, q, 2)) ->> 'status_after' = 'pending');
  perform pg_temp.t('site: a browser''s history entry names no agent',
    (select v.via_client_id is null and v.via_agent is null from public.revisions v join public.bookings k on k.id = v.entity_id where k.property_id = pg_temp.id('2', 2)));
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- What the preview was based on
do $$
declare q date := (select quiet from d); a jsonb := pg_temp.stay(1, q + 20, 3); tok text; tok2 text; s text; r jsonb;
begin
  perform pg_temp.be(1);
  tok := public.agent_booking('request_booking', a) ->> 'confirm_token';
  perform pg_temp.off();
  update public.agent_confirmations set expires_at = now() where profile_id = pg_temp.id('1', 1) and used_at is null;
  s := pg_temp.state();
  perform pg_temp.be(1);
  r := public.agent_booking('request_booking', a, tok);
  perform pg_temp.t('expired: refused, nothing changed', r ->> 'message' like '%expired%' and pg_temp.state() = s);
  tok := public.agent_booking('request_booking', a) ->> 'confirm_token';
  perform pg_temp.off();
  insert into public.bookings (id, property_id, requested_by, start_date, end_date, status)
    values (pg_temp.id('3', 50), pg_temp.id('2', 1), pg_temp.id('1', 9), q + 21, q + 22, 'pending');
  s := pg_temp.state();
  perform pg_temp.be(1);
  r := public.agent_booking('request_booking', a, tok);
  perform pg_temp.t('a rival request since the preview: refused, nothing changed', r ->> 'message' like 'Something changed%' and pg_temp.state() = s);
  -- A request edited between an admin's preview and approval.
  perform pg_temp.be(9);
  tok := public.agent_booking('approve_booking', pg_temp.bk(50)) ->> 'confirm_token';
  tok2 := public.agent_booking('decline_booking', pg_temp.bk(50)) ->> 'confirm_token';
  perform pg_temp.t('an approve confirmation can''t decline', public.agent_booking('decline_booking', pg_temp.bk(50), tok) ->> 'outcome' = 'refused');
  perform pg_temp.t('a decline confirmation can''t approve', public.agent_booking('approve_booking', pg_temp.bk(50), tok2) ->> 'outcome' = 'refused');
  perform pg_temp.t('nor decide another request', public.agent_booking('approve_booking', pg_temp.bk(2), tok) ->> 'outcome' = 'refused');
  perform pg_temp.off();
  update public.bookings set guest_count = 7 where id = pg_temp.id('3', 50);
  perform pg_temp.be(9);
  perform pg_temp.t('a request edited since the preview: not approved', public.agent_booking('approve_booking', pg_temp.bk(50), tok) ->> 'message' like 'Something changed%');
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Cancel, approve, decline
do $$
declare tok text; r jsonb; s text; n int;
  v_note jsonb := pg_temp.bk(7) || '{"note": "The roof is off."}';
begin
  -- Who may
  foreach n in array array[1, 3] loop
    perform pg_temp.be(n);
    s := pg_temp.state();
    perform pg_temp.t(n || ': can''t approve', public.agent_booking('approve_booking', pg_temp.bk(2)) ->> 'outcome' = 'refused');
    perform pg_temp.t(n || ': can''t decline', public.agent_booking('decline_booking', pg_temp.bk(2)) ->> 'outcome' = 'refused');
    perform pg_temp.t(n || ': can''t cancel another''s stay', public.agent_booking('cancel_my_booking', pg_temp.bk(3)) ->> 'outcome' = 'refused');
    perform pg_temp.t(n || ': nothing changed', pg_temp.state() = s);
  end loop;
  perform pg_temp.t('guest: can''t request', public.agent_booking('request_booking', pg_temp.stay(1, current_date + 90, 1)) ->> 'outcome' = 'refused');
  perform pg_temp.be(9);
  perform pg_temp.t('property admin: not at a property they don''t run', public.agent_booking('approve_booking', pg_temp.bk(7)) ->> 'message' = 'Not authorized.');
  perform pg_temp.t('property admin: their agent can''t cancel someone else''s stay', public.agent_booking('cancel_my_booking', pg_temp.bk(1)) ->> 'outcome' = 'refused');
  perform pg_temp.be(2);
  perform pg_temp.t('site admin: nor can theirs', public.agent_booking('cancel_my_booking', pg_temp.bk(1)) ->> 'outcome' = 'refused');
  perform pg_temp.t('a booking that isn''t there', public.agent_booking('approve_booking', pg_temp.bk(999)) ->> 'message' = 'Booking not found.');

  tok := public.agent_booking('decline_booking', v_note) ->> 'confirm_token';
  perform pg_temp.t('a different note than previewed: refused', public.agent_booking('decline_booking', pg_temp.bk(7) || '{"note": "No."}', tok) ->> 'outcome' = 'refused');
  r := public.agent_booking('decline_booking', v_note, tok);
  perform pg_temp.t('site admin declines, with the note', r ->> 'outcome' = 'done' and
    (select status = 'declined' and decline_note = 'The roof is off.' and approved_by = pg_temp.id('1', 2) from public.bookings where id = pg_temp.id('3', 7)));
  perform pg_temp.t('history has the note and the agent',
    (select diff = '{"status": {"before": "pending", "after": "declined"}, "decline_note": {"before": null, "after": "The roof is off."}}'::jsonb and via_agent is not null
       from public.revisions where entity_id = pg_temp.id('3', 7)));
  perform pg_temp.t('approving it now: refused', public.agent_booking('approve_booking', pg_temp.bk(7)) ->> 'message' = 'Already declined.');
  perform pg_temp.off();
  perform pg_temp.t('a finished confirmation keeps no one''s words',
    not exists (select 1 from public.agent_confirmations where result::text ~ 'roof|pending-notes'));

  perform pg_temp.be(9);
  tok := public.agent_booking('approve_booking', pg_temp.bk(2)) ->> 'confirm_token';
  r := public.agent_booking('approve_booking', pg_temp.bk(2), tok);
  perform pg_temp.t('property admin approves at their property', r ->> 'outcome' = 'done' and
    (select status = 'approved' and approved_by = pg_temp.id('1', 9) from public.bookings where id = pg_temp.id('3', 2)));
  tok := public.agent_booking('cancel_my_booking', pg_temp.bk(2)) ->> 'confirm_token';
  r := public.agent_booking('cancel_my_booking', pg_temp.bk(2), tok);
  perform pg_temp.t('a member cancels their own stay', r ->> 'outcome' = 'done' and (select status = 'cancelled' from public.bookings where id = pg_temp.id('3', 2)));
  perform pg_temp.t('cancelling it again, from scratch: refused', public.agent_booking('cancel_my_booking', pg_temp.bk(2)) ->> 'message' = 'Already cancelled.');

  -- The site still lets an admin cancel someone's stay, with a reason.
  perform pg_temp.be(9, 'browser');
  perform pg_temp.t('site: a reason is required', public.save_booking('cancel', pg_temp.bk(1)) ->> 'message' like 'Please add a short note%');
  r := public.save_booking('cancel', pg_temp.bk(1) || '{"note": "Storm"}');
  perform pg_temp.t('site: with one it''s cancelled', (r ->> 'ok')::boolean and (select status = 'cancelled' and cancellation_notes = 'Storm' from public.bookings where id = pg_temp.id('3', 1)));
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('site: a member can''t cancel another''s', public.save_booking('cancel', pg_temp.bk(3)) ->> 'message' = 'Not authorized.');
  perform pg_temp.be(3, 'browser');
  perform pg_temp.t('site: a guest can''t request', public.save_booking('request', pg_temp.stay(1, current_date + 90, 1)) ->> 'message' = 'Not authorized.');
  perform pg_temp.be(6, 'browser');
  perform pg_temp.t('site: a deactivated person can''t', not (public.save_booking('request', pg_temp.stay(1, current_date + 90, 1)) ->> 'ok')::boolean);
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- No other way in
do $$
declare s text; k text; n int; f text;
  v_ins text := format('insert into public.bookings (property_id, requested_by, start_date, end_date, status) values (%L, %L, current_date + 200, current_date + 201, ''pending'')', pg_temp.id('2', 1), pg_temp.id('1', 1));
  v_cancel text := format('update public.bookings set status = ''cancelled'' where id = %L', pg_temp.id('3', 5));
  v_rev text := format('insert into public.revisions (entity_type, entity_id, changed_by, diff) values (''booking'', %L, %L, ''{}'')', pg_temp.id('3', 5), pg_temp.id('1', 1));
begin
  s := pg_temp.state();
  perform pg_temp.be(1);
  perform pg_temp.t('agent, straight to the table: no new booking', pg_temp.try(v_ins) = -1);
  perform pg_temp.t('no change to one', pg_temp.try(v_cancel) <= 0);
  perform pg_temp.t('no delete', pg_temp.try('delete from public.bookings') <= 0);
  perform pg_temp.t('no history entry', pg_temp.try(v_rev) = -1);
  perform pg_temp.t('not by the site''s function', pg_temp.try($q$ select public.save_booking('cancel', '{}') $q$) = -1);
  foreach k in array array['ok', 'preview', 'repeat'] loop
    perform pg_temp.t('no log entry for a change it didn''t make: ' || k, pg_temp.try(format(
      'insert into public.agent_tool_calls (client_id, tool, status) values (%L, ''cancel_my_booking'', %L)', pg_temp.id('e', 1), k)) = -1);
  end loop;
  perform pg_temp.t('a failure or a read can be logged', pg_temp.try(format(
    'insert into public.agent_tool_calls (client_id, tool, status) values (%L, ''cancel_my_booking'', ''error''), (%L, ''get_calendar'', ''ok'')', pg_temp.id('e', 1), pg_temp.id('e', 1))) = 2);
  perform pg_temp.be(2);
  perform pg_temp.t('an admin''s agent: no direct change either', pg_temp.try(v_cancel) <= 0 and pg_temp.try('delete from public.bookings') <= 0);
  foreach k in array array['agent', 'browser'] loop
    perform pg_temp.be(1, k);
    perform pg_temp.t(k || ': confirmations can''t be read or written', pg_temp.try('select 1 from public.agent_confirmations') = -1
      and pg_temp.try('update public.agent_confirmations set used_at = null') = -1);
    foreach f in array array['public.change_booking(''cancel'', ''{}'', true)', 'public.agent_log(''whoami'', ''{}'', ''ok'')',
      'public.agent_confirmation_issue(''x'', ''{}'', ''{}'')', 'public.agent_confirmation_find(''x'', ''x'', ''{}'')'] loop
      perform pg_temp.t(k || ': can''t call ' || split_part(f, '(', 1), pg_temp.try('select ' || f) = -1);
    end loop;
  end loop;
  perform pg_temp.t('browser: can''t use the agents'' way in', pg_temp.try($q$ select public.agent_booking('cancel_my_booking', '{}') $q$) = -1);
  perform pg_temp.be(1, 'gone');
  perform pg_temp.t('disconnected agent: refused', pg_temp.try($q$ select public.agent_booking('cancel_my_booking', '{}') $q$) = -1);
  perform pg_temp.be(6);
  perform pg_temp.t('deactivated person''s agent: refused', pg_temp.try($q$ select public.agent_booking('cancel_my_booking', '{}') $q$) = -1);
  perform pg_temp.off();
  perform set_config('role', 'anon', true);
  perform pg_temp.t('signed out: nothing', pg_temp.try($q$ select public.agent_booking('cancel_my_booking', '{}') $q$) = -1
    and pg_temp.try($q$ select public.save_booking('cancel', '{}') $q$) = -1 and pg_temp.try('select public.agent_claim_emails(''x'')') = -1);
  perform pg_temp.off();
  perform pg_temp.t('and none of it changed anything', pg_temp.state() = s);

  -- A browser session carries on as before, but can't pass as an agent.
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('browser: direct booking and history still work', pg_temp.try(v_ins) = 1 and pg_temp.try(v_cancel) = 1 and pg_temp.try(v_rev) = 1);
  perform pg_temp.t('browser: can''t name an agent in the history', pg_temp.try(format(
    'insert into public.revisions (entity_type, entity_id, changed_by, diff, via_agent, via_client_id) values (''booking'', %L, %L, ''{"x": 1}'', ''Muse'', ''m'')', pg_temp.id('3', 5), pg_temp.id('1', 1))) = 1
    and not exists (select 1 from public.revisions where diff = '{"x": 1}' and (via_agent is not null or via_client_id is not null)));
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Never unrecorded
do $$
declare q date := (select quiet from d); a jsonb := pg_temp.stay(1, q + 40, 2); tok text; s text; v_failed boolean := false;
begin
  perform pg_temp.be(1);
  tok := public.agent_booking('request_booking', a) ->> 'confirm_token';
  perform pg_temp.off();
  s := pg_temp.state();
  create function pg_temp.no_log() returns trigger language plpgsql as 'begin raise exception ''the log is down''; end';
  create trigger no_log before insert on public.agent_tool_calls for each row execute function pg_temp.no_log();
  perform pg_temp.be(1);
  begin
    perform public.agent_booking('request_booking', a, tok);
  exception when raise_exception then v_failed := true;
  end;
  perform pg_temp.off();
  drop trigger no_log on public.agent_tool_calls;
  perform pg_temp.t('if the log can''t be written, nothing is', v_failed and pg_temp.state() = s
    and exists (select 1 from public.agent_confirmations where token_hash = encode(sha256(tok::bytea), 'hex') and used_at is null));
  perform pg_temp.be(1);
  perform pg_temp.t('and the same call works once the log is back', public.agent_booking('request_booking', a, tok) ->> 'outcome' = 'done');
  perform pg_temp.off();
end $$;

-- ------------------------------------------ A closed home, at the table itself
-- The message a write is refused with, or null if it's saved. Nothing is kept.
create function pg_temp.why(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  raise exception 'saved' using errcode = 'P0099';
exception when sqlstate 'P0099' then return null; when others then return sqlerrm;
end $$;
create function pg_temp.ins(p_prop int, p_who int, p_from date, p_status text) returns text language sql as $$
  select format('insert into public.bookings (property_id, requested_by, start_date, end_date, guest_count, status, approved_by, approved_at)
    values (%L, %L, %L, %L, 1, %L, %L, %L)', pg_temp.id('2', p_prop), pg_temp.id('1', p_who), p_from, p_from + 2, p_status,
    case when p_status = 'approved' then pg_temp.id('1', p_who) end, case when p_status = 'approved' then now() end) $$;
grant execute on all functions in schema pg_temp to authenticated;
do $$
declare q date := (select quiet from d) + 60; w int; s text; j jsonb; bid uuid; oid uuid; admin int := 2;
begin
  foreach w in array array[1, admin] loop
    perform pg_temp.be(w, 'browser');
    perform pg_temp.t(format('table: no approved stay at a retired home (person %s)', w), pg_temp.why(pg_temp.ins(3, w, q, 'approved')) like '%retired%');
    perform pg_temp.t(format('table: no request at a retired home (person %s)', w), pg_temp.why(pg_temp.ins(3, w, q, 'pending')) like '%retired%');
  end loop;
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('table: a member can''t approve their own stay at a home in maintenance', pg_temp.why(pg_temp.ins(2, 1, q, 'approved')) like '%maintenance%');
  perform pg_temp.t('table: they can still ask', pg_temp.why(pg_temp.ins(2, 1, q, 'pending')) is null);
  perform pg_temp.t('table: an open home is unaffected', pg_temp.why(pg_temp.ins(1, 1, q, 'approved')) is null);

  -- A request and a stay made before the home was retired.
  bid := (public.save_booking('request', pg_temp.stay(2, q, 2)) ->> 'booking_id')::uuid;
  oid := (public.save_booking('request', pg_temp.stay(2, q + 10, 2)) ->> 'booking_id')::uuid;
  perform pg_temp.t('table: a request can''t be moved to a retired home',
    pg_temp.why(format('update public.bookings set property_id = %L where id = %L', pg_temp.id('2', 3), bid)) like '%retired%');
  perform pg_temp.be(admin, 'browser');
  perform public.save_booking('approve', jsonb_build_object('booking_id', oid));
  perform pg_temp.be(admin);
  j := public.agent_booking('approve_booking', jsonb_build_object('booking_id', bid));
  perform pg_temp.t('approving works while the home is in maintenance', j ->> 'outcome' = 'preview');
  perform pg_temp.be(admin, 'browser');
  update public.properties set status = 'inactive' where id = pg_temp.id('2', 2);
  s := pg_temp.state();
  perform pg_temp.be(admin);
  perform pg_temp.t('agent: a confirmation from before the home was retired is refused',
    public.agent_booking('approve_booking', jsonb_build_object('booking_id', bid), j ->> 'confirm_token') ->> 'message' like '%retired%');
  perform pg_temp.t('agent: no preview of approving at a retired home',
    public.agent_booking('approve_booking', jsonb_build_object('booking_id', bid)) ->> 'message' like '%retired%');
  perform pg_temp.be(admin, 'browser');
  perform pg_temp.t('site: approving at a retired home is refused',
    public.save_booking('approve', jsonb_build_object('booking_id', bid)) ->> 'message' like '%retired%');
  perform pg_temp.t('table: approving at a retired home is refused',
    pg_temp.why(format('update public.bookings set status = ''approved'' where id = %L', bid)) like '%retired%');
  perform pg_temp.t('and nothing changed', pg_temp.state() = s);
  perform pg_temp.t('declining there still works', (public.save_booking('decline', jsonb_build_object('booking_id', bid)) ->> 'ok')::boolean);
  perform pg_temp.t('an approved stay there can still be edited',
    pg_temp.why(format('update public.bookings set guest_count = 1 where id = %L', oid)) is null);
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('and cancelled by the person who booked it', (public.save_booking('cancel', jsonb_build_object('booking_id', oid)) ->> 'ok')::boolean);
  perform pg_temp.off();
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

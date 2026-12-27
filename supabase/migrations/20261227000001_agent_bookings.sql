-- Family Trust Portal: booking changes, by a person or their agent (PRD 43 s2a)
--
-- 1. One set of booking rules. The site and the agent connector both change a
--    booking through change_booking(), which checks who is asking, applies the
--    rules and writes the booking and its history entry together.
-- 2. An agent changes a booking in two steps: a preview, then the same request
--    again with the one-time confirmation the preview returned. The log entry,
--    the booking and the history entry are one transaction: all or none.
-- 3. An agent's token (one carrying `client_id`) changes bookings and writes
--    history only through these functions. Browser sessions are unaffected.
-- 4. History entries say which agent made the change. The database fills that
--    in from the token.
-- 5. A retired home can't be requested or approved, and a request at a home in
--    maintenance waits for an admin. The bookings table holds to both, whatever
--    writes to it. A declined request can carry a note.
--
-- What this does and doesn't promise: an agent can make both calls itself. The
-- preview gives its person a chance to be asked. It doesn't prove they were.
--
-- Sections 2 to 4 are general. A later slice that lets agents change something
-- else adds its tool names to is_agent_write_tool(), writes its own function on
-- the pattern of agent_booking(), and closes the direct route to its tables the
-- way section 6 does for bookings.
--
-- The app that was live before this migration keeps working after it, except
-- that it can't save a request at a home in maintenance, or any at a retired
-- one. The app that follows needs it, so apply it just ahead of the deploy.
-- Verification: supabase/tests/prd43-s2a.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. History says which agent
-- ============================================================================
alter table public.bookings add column if not exists decline_note text;

alter table public.revisions
  add column if not exists via_client_id text,
  add column if not exists via_agent text;

comment on column public.revisions.via_agent is
  'The app''s own name for itself when the change was made, up to 60 characters. Null for a change made in a browser.';

-- The caller's agent app, or null for a browser session.
create or replace function public.agent_client_id()
returns text
language sql
stable
set search_path = ''
as $$
  select nullif((select auth.jwt()) ->> 'client_id', '');
$$;
revoke all on function public.agent_client_id() from public, anon;
grant execute on function public.agent_client_id() to authenticated;

-- Runs for every history entry, whoever writes it, so the two columns can't be
-- set by hand. A name that can't be looked up never blocks the change.
create or replace function public.stamp_revision_agent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.via_client_id := public.agent_client_id();
  new.via_agent := null;
  if new.via_client_id is not null then
    begin
      select left(btrim(regexp_replace(c.client_name, '\s+', ' ', 'g')), 60)
        into new.via_agent
        from auth.oauth_clients c
       where c.id::text = new.via_client_id;
    exception when undefined_table or undefined_column or insufficient_privilege then
      null;
    end;
    new.via_agent := coalesce(nullif(new.via_agent, ''), 'an agent');
  end if;
  return new;
end;
$$;
revoke all on function public.stamp_revision_agent() from public, anon, authenticated;

drop trigger if exists revisions_stamp_agent on public.revisions;
create trigger revisions_stamp_agent
  before insert on public.revisions
  for each row execute function public.stamp_revision_agent();

-- ============================================================================
-- 2. The log
--    'preview': an agent asked what a change would do, and nothing changed.
--    'repeat':  it asked again for a change already made, and nothing changed.
--    So 'ok' on a tool that changes things means the change was made.
-- ============================================================================
alter table public.agent_tool_calls
  drop constraint if exists agent_tool_calls_status_check;
alter table public.agent_tool_calls
  add constraint agent_tool_calls_status_check
  check (status in ('ok', 'error', 'refused', 'preview', 'repeat'));

create or replace function public.is_agent_write_tool(p_tool text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_tool in (
    'request_booking', 'cancel_my_booking', 'approve_booking', 'decline_booking'
  );
$$;
revoke all on function public.is_agent_write_tool(text) from public, anon;
grant execute on function public.is_agent_write_tool(text) to authenticated;

-- For those tools, only the function that makes the change can log it as made.
-- /api/mcp still logs a call that failed or was refused before it got there.
create policy "agent_tool_calls: changes are logged where they happen"
  on public.agent_tool_calls
  as restrictive for insert to authenticated
  with check (
    not public.is_agent_write_tool(tool)
    or status in ('error', 'refused')
  );

-- Internal: called by the functions below, never by a client.
create or replace function public.agent_log(p_tool text, p_args jsonb, p_status text)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into public.agent_tool_calls (profile_id, client_id, tool, args_hash, status)
  values (
    (select auth.uid()), public.agent_client_id(), p_tool,
    encode(sha256(convert_to(p_args::text, 'UTF8')), 'hex'), p_status
  );
$$;
revoke all on function public.agent_log(text, jsonb, text) from public, anon, authenticated;

-- ============================================================================
-- 3. Confirmations
--    One row per preview. It holds hashes, not what was asked: the request
--    itself is sent again with the confirmation and must match. No client can
--    read or write the table.
-- ============================================================================
create table public.agent_confirmations (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  client_id text not null,
  tool text not null,
  -- The request, and everything the preview was based on.
  args_hash text not null,
  state_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  used_at timestamptz,
  -- What the change made (ids and outcome), for an agent that asks again.
  result jsonb,
  -- When its emails were taken on for sending, so they go out at most once.
  emails_at timestamptz
);
create index agent_confirmations_profile_created_idx
  on public.agent_confirmations (profile_id, created_at);

alter table public.agent_confirmations enable row level security;
create policy "agent_confirmations: active only" on public.agent_confirmations
  as restrictive for all to authenticated
  using ((select public.is_active())) with check ((select public.is_active()));
revoke all on public.agent_confirmations from anon, authenticated;

-- Internal. Returns the confirmation; only its hash is kept.
create or replace function public.agent_confirmation_issue(p_tool text, p_args jsonb, p_state jsonb)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  delete from public.agent_confirmations
   where profile_id = (select auth.uid()) and created_at < now() - interval '30 days';
  insert into public.agent_confirmations
    (token_hash, profile_id, client_id, tool, args_hash, state_hash)
  values (
    encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
    (select auth.uid()), public.agent_client_id(), p_tool,
    encode(sha256(convert_to(p_args::text, 'UTF8')), 'hex'),
    encode(sha256(convert_to(p_state::text, 'UTF8')), 'hex')
  );
  return v_token;
end;
$$;
revoke all on function public.agent_confirmation_issue(text, jsonb, jsonb) from public, anon, authenticated;

-- Internal. The caller's own confirmation for exactly this tool and request, or
-- nothing. Locks it, so two calls with the same one take turns.
create or replace function public.agent_confirmation_find(p_token text, p_tool text, p_args jsonb)
returns setof public.agent_confirmations
language sql
volatile
security definer
set search_path = ''
as $$
  select c.*
    from public.agent_confirmations c
   where c.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
     and c.profile_id = (select auth.uid())
     and c.client_id = public.agent_client_id()
     and c.tool = p_tool
     and c.args_hash = encode(sha256(convert_to(p_args::text, 'UTF8')), 'hex')
     for update;
$$;
revoke all on function public.agent_confirmation_find(text, text, jsonb) from public, anon, authenticated;

-- True once per confirmed change, within the hour: whoever gets it sends the
-- emails. So a repeated call never emails anyone twice.
create or replace function public.agent_claim_emails(p_confirm_token text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not public.is_active() then
    return false;
  end if;
  update public.agent_confirmations
     set emails_at = now()
   where token_hash = encode(sha256(convert_to(p_confirm_token, 'UTF8')), 'hex')
     and profile_id = (select auth.uid())
     and client_id = public.agent_client_id()
     and used_at > now() - interval '1 hour'
     and emails_at is null;
  return found;
end;
$$;
revoke all on function public.agent_claim_emails(text) from public, anon;
grant execute on function public.agent_claim_emails(text) to authenticated;

-- ============================================================================
-- 4. The booking rules, for everyone
--    Internal. p_action: request, cancel, approve, decline.
--    p_apply false says what would happen and changes nothing.
--    Answers {ok: false, message} or {ok: true, ...the booking and outcome}.
--    `asked` holds what the person who asked for the stay wrote and is called.
-- ============================================================================
create or replace function public.change_booking(p_action text, p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_by_agent boolean := public.agent_client_id() is not null;
  v_note text := nullif(btrim(p_args ->> 'note'), '');
  v_property public.properties%rowtype;
  v_booking public.bookings%rowtype;
  v_manages boolean;
  v_before text;
  v_after text;
  v_waits_for text[] := '{}';
  v_rivals integer;
  v_diff jsonb;
begin
  if v_uid is null or not public.is_active() then
    return jsonb_build_object('ok', false, 'message', 'Not signed in');
  end if;
  if public.is_guest() then
    return jsonb_build_object('ok', false, 'message', 'Not authorized.');
  end if;

  if p_action = 'request' then
    v_booking.property_id := (p_args ->> 'property_id')::uuid;
    v_booking.requested_by := v_uid;
    v_booking.start_date := (p_args ->> 'start_date')::date;
    v_booking.end_date := (p_args ->> 'end_date')::date;
    v_booking.guest_count := coalesce((p_args ->> 'guest_count')::integer, 1);
    v_booking.notes := nullif(btrim(p_args ->> 'notes'), '');
    -- Requests for one property take turns, so each sees the ones before it.
    -- Held to the end of the transaction; taken for a preview too, so what a
    -- confirmed call checks is still true when it writes.
    perform pg_advisory_xact_lock(hashtextextended('booking:' || v_booking.property_id, 0));
    select * into v_property from public.properties where id = v_booking.property_id;
    if not found then
      return jsonb_build_object('ok', false, 'message', 'Property not found.');
    end if;
    if v_booking.start_date is null or v_booking.end_date is null then
      return jsonb_build_object('ok', false, 'message', 'Both start and end dates are required.');
    end if;
    if v_booking.end_date <= v_booking.start_date then
      return jsonb_build_object('ok', false, 'message',
        'Depart date must be after the arrive date (at least one night).');
    end if;
    if v_booking.guest_count < 1 then
      return jsonb_build_object('ok', false, 'message', 'Guest count must be at least 1.');
    end if;
    if v_booking.guest_count > v_property.max_guests then
      return jsonb_build_object('ok', false, 'message',
        format('This property sleeps at most %s.', v_property.max_guests));
    end if;
    if v_property.status = 'inactive' then
      return jsonb_build_object('ok', false, 'message',
        'This property is retired, so it can''t be booked.');
    end if;
    if v_by_agent then
      -- "Today" by the family's westernmost clock, so an evening request isn't
      -- called yesterday's.
      if v_booking.start_date < (now() at time zone 'America/Los_Angeles')::date then
        return jsonb_build_object('ok', false, 'message', 'Those dates are in the past.');
      end if;
      -- An agent that lost an answer and started over doesn't ask twice.
      if exists (
        select 1 from public.bookings b
         where b.property_id = v_booking.property_id and b.requested_by = v_uid
           and b.start_date = v_booking.start_date and b.end_date = v_booking.end_date
           and b.status in ('pending', 'approved')
      ) then
        return jsonb_build_object('ok', false, 'message',
          'This member already has a stay or a request for exactly these dates. It''s in get_calendar.');
      end if;
    end if;
    if exists (
      select 1 from public.bookings b
       where b.property_id = v_booking.property_id and b.status = 'approved'
         and b.start_date < v_booking.end_date and b.end_date > v_booking.start_date
    ) then
      return jsonb_build_object('ok', false, 'message',
        'These dates conflict with an approved booking. Pick a different range.');
    end if;
  else
    select * into v_booking from public.bookings
     where id = (p_args ->> 'booking_id')::uuid
       for update;
    if not found then
      return jsonb_build_object('ok', false, 'message', 'Booking not found.');
    end if;
    select * into v_property from public.properties where id = v_booking.property_id;
  end if;

  v_before := v_booking.status;
  v_manages := public.is_admin() or public.is_property_admin(v_booking.property_id);

  select count(*) into v_rivals from public.bookings b
   where b.property_id = v_booking.property_id and b.status = 'pending'
     and b.id is distinct from v_booking.id
     and b.start_date < v_booking.end_date and b.end_date > v_booking.start_date;

  case p_action
  when 'request' then
    if v_property.status = 'maintenance' then
      v_waits_for := v_waits_for || 'maintenance'::text;
    end if;
    if public.booking_touches_peak(v_booking.property_id, v_booking.start_date, v_booking.end_date) then
      v_waits_for := v_waits_for || 'peak_dates'::text;
    end if;
    if v_rivals > 0 then
      v_waits_for := v_waits_for || 'overlapping_request'::text;
    end if;
    v_after := case when v_waits_for = '{}' then 'approved' else 'pending' end;

  when 'cancel' then
    if v_booking.requested_by <> v_uid and (v_by_agent or not v_manages) then
      return jsonb_build_object('ok', false, 'message',
        case when v_by_agent then 'That isn''t this member''s own stay, so it can''t be cancelled here.'
             else 'Not authorized.' end);
    end if;
    if v_before = 'cancelled' then
      return jsonb_build_object('ok', false, 'message', 'Already cancelled.');
    end if;
    if v_before = 'declined' then
      return jsonb_build_object('ok', false, 'message', 'A declined booking can''t be cancelled.');
    end if;
    -- An admin cancelling someone else's stay says why.
    if v_booking.requested_by <> v_uid and v_note is null then
      return jsonb_build_object('ok', false, 'message',
        'Please add a short note explaining why so the requester has context.');
    end if;
    v_after := 'cancelled';

  when 'approve', 'decline' then
    if not v_manages then
      return jsonb_build_object('ok', false, 'message', 'Not authorized.');
    end if;
    if v_before <> 'pending' then
      return jsonb_build_object('ok', false, 'message', format('Already %s.', v_before));
    end if;
    if p_action = 'approve' then
      if v_property.status = 'inactive' then
        return jsonb_build_object('ok', false, 'message',
          'This property is retired, so its requests can''t be approved. You can still decline this one.');
      end if;
      if exists (
        select 1 from public.bookings b
         where b.property_id = v_booking.property_id and b.status = 'approved'
           and b.id <> v_booking.id
           and b.start_date < v_booking.end_date and b.end_date > v_booking.start_date
      ) then
        return jsonb_build_object('ok', false, 'message',
          'Another approved booking now conflicts with these dates. Refresh the queue.');
      end if;
      v_note := null;
      v_after := 'approved';
    else
      v_after := 'declined';
    end if;
  else
    raise exception 'unknown booking action' using errcode = '22023';
  end case;

  if p_apply then
    begin
      if p_action = 'request' then
        insert into public.bookings
          (property_id, requested_by, start_date, end_date, guest_count, notes, status, approved_by, approved_at)
        values (
          v_booking.property_id, v_uid, v_booking.start_date, v_booking.end_date,
          v_booking.guest_count, v_booking.notes, v_after,
          -- An automatic approval records the person who booked as the approver.
          case when v_after = 'approved' then v_uid end,
          case when v_after = 'approved' then now() end
        )
        returning id into v_booking.id;
        v_diff := jsonb_build_object(
          'start_date', jsonb_build_object('after', v_booking.start_date),
          'end_date', jsonb_build_object('after', v_booking.end_date),
          'guest_count', jsonb_build_object('after', v_booking.guest_count),
          'notes', jsonb_build_object('after', v_booking.notes),
          'status', jsonb_build_object('after', v_after)
        );
      elsif p_action = 'cancel' then
        update public.bookings
           set status = v_after, cancellation_notes = v_note
         where id = v_booking.id;
        v_diff := jsonb_build_object('status', jsonb_build_object('before', v_before, 'after', v_after));
        if v_note is not null then
          v_diff := v_diff || jsonb_build_object('cancellation_notes',
            jsonb_build_object('before', null, 'after', v_note));
        end if;
      else
        update public.bookings
           set status = v_after, approved_by = v_uid, approved_at = now(),
               decline_note = v_note
         where id = v_booking.id;
        v_diff := jsonb_build_object('status', jsonb_build_object('before', v_before, 'after', v_after));
        if v_note is not null then
          v_diff := v_diff || jsonb_build_object('decline_note',
            jsonb_build_object('before', null, 'after', v_note));
        end if;
      end if;
    exception when exclusion_violation then
      -- Someone else's approval landed first.
      return jsonb_build_object('ok', false, 'message',
        'These dates conflict with an approved booking. Pick a different range.');
    end;
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('booking', v_booking.id, v_uid, v_diff);
  end if;

  return jsonb_build_object(
    'ok', true,
    'action', p_action,
    'booking_id', v_booking.id,
    'property', jsonb_build_object(
      'id', v_property.id, 'slug', v_property.slug, 'name', v_property.name, 'status', v_property.status),
    'start_date', v_booking.start_date,
    'end_date', v_booking.end_date,
    'guest_count', v_booking.guest_count,
    'requested_by', v_booking.requested_by,
    'own', v_booking.requested_by = v_uid,
    'asked', jsonb_build_object(
      'name', (select p.full_name from public.profiles p where p.id = v_booking.requested_by),
      'notes', v_booking.notes),
    'status_before', v_before,
    'status_after', v_after,
    'waits_for', to_jsonb(v_waits_for),
    'overlapping_requests', v_rivals,
    'note', v_note,
    'version', v_booking.updated_at
  );
end;
$$;
revoke all on function public.change_booking(text, jsonb, boolean) from public, anon, authenticated;

-- The site's own way in: a signed-in browser session, one step.
create or replace function public.save_booking(p_action text, p_args jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if public.agent_client_id() is not null then
    raise exception 'Agents change bookings through the connector' using errcode = '42501';
  end if;
  return public.change_booking(p_action, p_args, true);
end;
$$;
revoke all on function public.save_booking(text, jsonb) from public, anon;
grant execute on function public.save_booking(text, jsonb) to authenticated;

-- An agent's way in. Without a confirmation: a preview and a confirmation. With
-- one: the change, if the request is the one previewed, nothing it was based on
-- has changed, and it hasn't expired. Used again: the first answer, and nothing
-- else happens. Every outcome is logged in the same transaction.
--
-- Answers {outcome: 'preview' | 'done' | 'repeat' | 'refused', ...}.
create or replace function public.agent_booking(p_tool text, p_args jsonb, p_confirm_token text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_action text := case p_tool
    when 'request_booking' then 'request'
    when 'cancel_my_booking' then 'cancel'
    when 'approve_booking' then 'approve'
    when 'decline_booking' then 'decline' end;
  v_conf public.agent_confirmations%rowtype;
  v_plan jsonb;
  v_done jsonb;
begin
  if not public.agent_token_live() then
    raise exception 'A connected agent only' using errcode = '42501';
  end if;
  if v_action is null then
    raise exception 'unknown tool' using errcode = '22023';
  end if;

  if p_confirm_token is not null then
    select * into v_conf from public.agent_confirmation_find(p_confirm_token, p_tool, p_args);
    if v_conf.id is null then
      perform public.agent_log(p_tool, p_args, 'refused');
      return jsonb_build_object('outcome', 'refused', 'message',
        'That confirmation doesn''t match this request. Leave out confirm_token to get a new preview.');
    end if;
    if v_conf.used_at is not null then
      perform public.agent_log(p_tool, p_args, 'repeat');
      return v_conf.result || '{"outcome": "repeat"}'::jsonb;
    end if;
    if v_conf.expires_at <= now() then
      perform public.agent_log(p_tool, p_args, 'refused');
      return jsonb_build_object('outcome', 'refused', 'message',
        'That confirmation has expired. Leave out confirm_token to get a new preview.');
    end if;
  end if;

  v_plan := public.change_booking(v_action, p_args, false);
  if not (v_plan ->> 'ok')::boolean then
    perform public.agent_log(p_tool, p_args, 'refused');
    return v_plan || '{"outcome": "refused"}'::jsonb;
  end if;

  if p_confirm_token is null then
    perform public.agent_log(p_tool, p_args, 'preview');
    return v_plan || jsonb_build_object(
      'outcome', 'preview',
      'confirm_token', public.agent_confirmation_issue(p_tool, p_args, v_plan),
      'expires_at', now() + interval '10 minutes'
    );
  end if;

  if v_conf.state_hash <> encode(sha256(convert_to(v_plan::text, 'UTF8')), 'hex') then
    perform public.agent_log(p_tool, p_args, 'refused');
    return jsonb_build_object('outcome', 'refused', 'message',
      'Something changed since the preview, so nothing was done. Leave out confirm_token to get a new preview.');
  end if;

  v_done := public.change_booking(v_action, p_args, true);
  if not (v_done ->> 'ok')::boolean then
    perform public.agent_log(p_tool, p_args, 'refused');
    return v_done || '{"outcome": "refused"}'::jsonb;
  end if;
  update public.agent_confirmations
     set used_at = now(),
         -- Kept to answer a repeat: ids, dates and outcome, no one's words.
         result = v_done - 'asked' - 'note'
   where id = v_conf.id;
  perform public.agent_log(p_tool, p_args, 'ok');
  return v_done || '{"outcome": "done"}'::jsonb;
end;
$$;
revoke all on function public.agent_booking(text, jsonb, text) from public, anon;
grant execute on function public.agent_booking(text, jsonb, text) to authenticated;

-- ============================================================================
-- 5. The table's own rules
--    enforce_booking_transitions() checks every write to bookings, whichever way
--    it comes. This is 20260702000004's version plus the two rules for a home
--    that is closed.
-- ============================================================================
create or replace function public.enforce_booking_transitions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_admin boolean := public.is_admin()
    or public.is_property_admin(new.property_id);
  v_home text := (select p.status::text from public.properties p where p.id = new.property_id);
begin
  -- Everyone, admins included: no new, moved or newly approved stay at a retired
  -- home. Stays already there can still be cancelled, declined or edited.
  if v_home = 'inactive' and new.status in ('pending', 'approved') and (
    tg_op = 'INSERT'
    or new.property_id is distinct from old.property_id
    or (new.status = 'approved' and old.status <> 'approved')
  ) then
    raise exception 'This property is retired, so it can''t be booked.'
      using errcode = 'check_violation';
  end if;

  if v_is_admin then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.status not in ('pending', 'approved') then
      raise exception 'bookings: requester cannot insert with status %', new.status
        using errcode = 'check_violation';
    end if;
    if new.status = 'approved'
      and new.approved_by is distinct from new.requested_by then
      raise exception 'bookings: requester cannot approve as another user'
        using errcode = 'check_violation';
    end if;
    if new.status = 'approved'
      and public.booking_touches_peak(new.property_id, new.start_date, new.end_date) then
      raise exception 'bookings: peak-period dates require admin approval'
        using errcode = 'check_violation';
    end if;
    if new.status = 'approved' and v_home = 'maintenance' then
      raise exception 'This property is in maintenance, so an admin has to approve stays there.'
        using errcode = 'check_violation';
    end if;
    if new.status = 'pending'
      and (new.approved_by is not null or new.approved_at is not null) then
      raise exception 'bookings: pending insert cannot carry approval columns'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  -- UPDATE path (OLD is bound).
  if old.status not in ('pending', 'approved') then
    raise exception 'bookings: status % is final and cannot be edited by the requester', old.status
      using errcode = 'check_violation';
  end if;
  if new.status not in ('pending', 'cancelled') then
    raise exception 'bookings: only admins can set status to %', new.status
      using errcode = 'check_violation';
  end if;
  if new.approved_by is distinct from old.approved_by then
    raise exception 'bookings: requester cannot modify approved_by'
      using errcode = 'check_violation';
  end if;
  if new.approved_at is distinct from old.approved_at then
    raise exception 'bookings: requester cannot modify approved_at'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;
revoke all on function public.enforce_booking_transitions() from public, anon, authenticated;

-- ============================================================================
-- 6. No other way in for an agent's token
--    The functions above run as their owner, so these don't apply to them.
-- ============================================================================
create policy "bookings: agents add through the connector" on public.bookings
  as restrictive for insert to authenticated
  with check ((select public.agent_client_id()) is null);
create policy "bookings: agents change through the connector" on public.bookings
  as restrictive for update to authenticated
  using ((select public.agent_client_id()) is null)
  with check ((select public.agent_client_id()) is null);
create policy "bookings: agents delete nothing" on public.bookings
  as restrictive for delete to authenticated
  using ((select public.agent_client_id()) is null);
create policy "revisions: agents write through the connector" on public.revisions
  as restrictive for insert to authenticated
  with check ((select public.agent_client_id()) is null);

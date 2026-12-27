-- Family Trust Portal: closed homes and simultaneous requests (PRD 43 s2a)
--
-- 1. change_booking(): a request at a retired home can't be approved, only
--    declined, and requests for one property take turns.
-- 2. enforce_booking_transitions(): the bookings table holds to the closed-home
--    rules, whatever writes to it. Nothing new at a retired home; at a home in
--    maintenance, an admin approves.
--
-- Follows 20261227000001. Apply it after the deploy of the app that uses
-- save_booking(): an app from before that can't save a member's request at a
-- home in maintenance once this is in.
-- Verification: supabase/tests/prd43-s2a.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. The booking rules
--    20261227000001's version, plus the lock at the start of a request and the
--    retired check on approve.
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

-- ============================================================================
-- 2. The table's own rules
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

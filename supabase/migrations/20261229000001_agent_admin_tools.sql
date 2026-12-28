-- Family Trust Portal: invitations, guest access and a property's status, by a
-- person or their agent (PRD 43 s3)
--
-- 1. Inviting someone, giving a guest access to a property and setting a
--    property's status have one set of rules, here, for the site and for agents.
--    Each leaves a history entry in the same transaction. The history names no
--    email address: every member can read it.
-- 2. Agents do all three in two steps, through agent_change() (20261228000001).
--    An agent never invites an administrator: the site asks for a strong
--    session for that, and an agent's token isn't one.
-- 3. A named stay must be at the same property, for an invitation as for access
--    given at once.
--
-- The app that was live before this migration keeps working after it; the app
-- that follows needs it, so apply it ahead of the deploy.
-- Verification: supabase/tests/prd43-s3.sql

set search_path = public, extensions;

create or replace function public.is_agent_write_tool(p_tool text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_tool in (
    'request_booking', 'cancel_my_booking', 'approve_booking', 'decline_booking',
    'add_property_how_to', 'update_property_how_to',
    'add_property_contact', 'update_property_contact',
    'add_reminder', 'submit_feedback',
    'invite_member', 'invite_guest', 'set_property_status'
  );
$$;

-- ============================================================================
-- 1. The rules
--    As in 20261228000001: internal, p_apply false changes nothing, and what
--    people wrote (here, names and addresses too) goes under `words`.
-- ============================================================================

-- A stay's dates and status. Who booked it goes under `words`.
create or replace function public.stay_ref(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', b.id, 'start_date', b.start_date, 'end_date', b.end_date, 'status', b.status)
    from public.bookings b where b.id = p_id;
$$;
revoke all on function public.stay_ref(uuid) from public, anon, authenticated;

-- Inviting someone by email address.
--
-- p_let_in: a guest who already has an account gets access at once instead of
-- an invitation. The property page and agents do that; the invitation form on
-- /invite and /admin always makes an invitation.
--
-- Someone "already has an account" by the address they sign in with, in
-- auth.users, the one an invitation is matched to.
create or replace function public.change_invitation(p_let_in boolean, p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_by_agent boolean := public.agent_client_id() is not null;
  v_email text := lower(public.tidy_text(p_args ->> 'email'));
  v_role text := case when p_let_in then 'guest' else public.tidy_text(p_args ->> 'role') end;
  v_property jsonb;
  v_stay public.bookings%rowtype;
  v_booker text;
  v_relation text;
  v_note text;
  v_person public.profiles%rowtype;
  v_pending public.invitations%rowtype;
  v_already boolean;
  v_id uuid;
  v_refused jsonb := public.refuse_property_edit(
    case when p_let_in then 'Guests cannot grant access' else 'Members only' end);
begin
  if v_refused is not null then
    return v_refused;
  end if;

  -- 1. What was asked.
  if v_email is null or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    return jsonb_build_object('ok', false, 'message', 'Please enter a valid email.');
  end if;
  if v_role is null or v_role not in ('admin', 'member', 'guest') then
    return jsonb_build_object('ok', false, 'message', 'Pick a role.');
  end if;
  if v_by_agent and v_role = 'admin' then
    return jsonb_build_object('ok', false, 'message',
      'An agent can''t invite an administrator. An administrator does that on the site.');
  end if;
  if v_by_agent and v_role = 'guest' and not p_let_in then
    return jsonb_build_object('ok', false, 'message', 'Use invite_guest to invite a guest.');
  end if;
  if v_role = 'admin' then
    if not public.is_admin() then
      return jsonb_build_object('ok', false, 'message', 'Only an admin can invite a new admin.');
    end if;
    if not public.is_strong_session() then
      return jsonb_build_object('ok', false, 'needs_strong', true, 'message',
        'Inviting an administrator needs a check that it''s really you. Confirm below, then create the invitation again.');
    end if;
  end if;

  if v_role = 'guest' then
    if public.tidy_text(p_args ->> 'property_id') is null then
      return jsonb_build_object('ok', false, 'message', 'Pick a property to grant the guest access to.');
    end if;
    v_property := public.property_ref((p_args ->> 'property_id')::uuid);
    if v_property is null then
      return jsonb_build_object('ok', false, 'message', 'Property not found.');
    end if;
    if public.tidy_text(p_args ->> 'booking_id') is not null then
      -- Held to the end of the transaction, so the stay can't be cancelled
      -- between the check and the write.
      select * into v_stay from public.bookings b
       where b.id = (p_args ->> 'booking_id')::uuid
         and b.property_id = (v_property ->> 'id')::uuid
         for share;
      if not found then
        return jsonb_build_object('ok', false, 'message', 'That stay isn''t at this property.');
      end if;
      if v_by_agent and (
        v_stay.status not in ('approved', 'pending')
        or v_stay.end_date <= (now() at time zone 'America/Los_Angeles')::date
      ) then
        return jsonb_build_object('ok', false, 'message',
          'That stay is over, cancelled or declined. Name a current or upcoming one, or leave the stay out.');
      end if;
      select p.full_name into v_booker from public.profiles p where p.id = v_stay.requested_by;
    end if;
  else
    v_relation := public.tidy_text(p_args ->> 'relation');
    if v_relation not in ('parent', 'child', 'sibling', 'spouse', 'other') then
      v_relation := null;
    end if;
    v_note := public.tidy_text(p_args ->> 'relation_note');
  end if;

  -- 2. Who they are already. Invitations to one address take turns, page and
  --    agent alike, so each sees the ones before it. Taken for a preview too.
  --    (`on conflict`, below, is for a row written any other way.)
  perform pg_advisory_xact_lock(hashtextextended('invitation:' || v_email, 0));

  select p.* into v_person
    from auth.users u join public.profiles p on p.id = u.id
   where lower(u.email) = v_email
   order by u.created_at
   limit 1;

  if v_by_agent and v_person.id is not null then
    if v_person.deactivated_at is not null then
      return jsonb_build_object('ok', false, 'message',
        'That person''s account is turned off. A site administrator can turn it back on, on the site.');
    end if;
    if v_person.role <> 'guest' then
      return jsonb_build_object('ok', false, 'message', case when v_role = 'guest'
        then 'That person is already a member, so they can see every property without being a guest.'
        else 'That person is already a member.' end);
    end if;
    if v_role = 'member' then
      return jsonb_build_object('ok', false, 'message',
        'That person already has a guest account. A site administrator can make them a member, on the site.');
    end if;
  end if;

  -- 3a. Access at once.
  if p_let_in and v_person.id is not null then
    v_already := exists (
      select 1 from public.property_guests g
       where g.property_id = (v_property ->> 'id')::uuid and g.profile_id = v_person.id);
    if p_apply and not v_already then
      insert into public.property_guests (property_id, profile_id, granted_by, booking_id)
      values ((v_property ->> 'id')::uuid, v_person.id, v_uid, v_stay.id)
      on conflict do nothing;
      v_already := not found;
    end if;
    if v_already then
      return jsonb_build_object('ok', false, 'message', case when v_by_agent
        then 'That person is already on this property''s guest list. Which stay they''re on is changed on the property''s page.'
        else format('%s already has access to this property. To link them to a stay, use the button beside their name.', v_email)
      end);
    end if;
    if p_apply then
      insert into public.revisions (entity_type, entity_id, changed_by, diff)
      values ('property', (v_property ->> 'id')::uuid, v_uid, jsonb_build_object(
        'guest', jsonb_build_object('after', v_person.id),
        'guest_stay', jsonb_build_object('after', v_stay.id)));
    end if;
    return jsonb_build_object(
      'ok', true, 'gives', 'access', 'id', v_person.id, 'role', 'guest', 'property', v_property,
      'stay', public.stay_ref(v_stay.id),
      'words', jsonb_build_object('email', v_email, 'name', v_person.full_name, 'stay_booked_by', v_booker));
  end if;

  -- 3b. An invitation.
  select * into v_pending from public.invitations i
   where lower(i.email) = v_email and i.status = 'pending';
  v_already := found;
  if p_apply and not v_already then
    insert into public.invitations (
      email, role, invited_by, status, token, expires_at,
      grant_property_id, grant_booking_id, relation_to_inviter, relation_note)
    values (
      v_email, v_role, v_uid, 'pending', gen_random_uuid()::text, now() + interval '30 days',
      (v_property ->> 'id')::uuid, v_stay.id, v_relation, v_note)
    on conflict do nothing
    returning id into v_id;
    v_already := v_id is null;
  end if;
  if v_already then
    return jsonb_build_object('ok', false, 'message',
      format('There is already a pending invitation for %s.', v_email)
      || case when v_by_agent and v_pending.expires_at <= now()
           then ' It has run out: whoever sent it, or a site administrator, can revoke it on the site, and then you can send a new one.'
           else '' end);
  end if;

  if p_apply then
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('invitation', v_id, v_uid, jsonb_strip_nulls(jsonb_build_object(
      'role', jsonb_build_object('after', v_role),
      'property', case when v_property is not null
        then jsonb_build_object('after', v_property ->> 'id') end)));
  end if;

  -- Never the invitation's token.
  return jsonb_build_object(
    'ok', true, 'gives', 'invitation', 'id', v_id, 'role', v_role, 'property', v_property,
    'stay', public.stay_ref(v_stay.id), 'relation', v_relation,
    'words', jsonb_build_object('email', v_email, 'relation_note', v_note, 'stay_booked_by', v_booker));
end;
$$;
revoke all on function public.change_invitation(boolean, jsonb, boolean) from public, anon, authenticated;

-- A property's status. What each means for bookings is change_booking()'s
-- (20261227000002); no booking changes here.
create or replace function public.change_property_status(p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid := (p_args ->> 'property_id')::uuid;
  v_after text := p_args ->> 'status';
  v_before text;
  v_today date := (now() at time zone 'America/Los_Angeles')::date;
  v_counts jsonb;
  v_stays jsonb;
  v_refused jsonb := public.refuse_property_edit('Not authorized to change this property''s status');
begin
  if v_refused is not null then
    return v_refused;
  end if;
  if not (public.is_admin() or public.is_property_admin(v_id)) then
    return jsonb_build_object('ok', false, 'message', 'Not authorized to change this property''s status');
  end if;
  if v_after is null or v_after not in ('active', 'maintenance', 'inactive') then
    return jsonb_build_object('ok', false, 'message', 'Pick a status.');
  end if;

  -- The lock a booking request takes, so none slips in under the old status.
  perform pg_advisory_xact_lock(hashtextextended('booking:' || v_id, 0));
  select p.status into v_before from public.properties p where p.id = v_id for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'message', 'Property not found.');
  end if;
  if public.agent_client_id() is not null and v_before = v_after then
    return jsonb_build_object('ok', false, 'message', 'That''s already this property''s status.');
  end if;

  -- What isn't over yet: all of it counted, the first 20 listed.
  select jsonb_build_object(
      'approved', count(*) filter (where b.status = 'approved'),
      'pending', count(*) filter (where b.status = 'pending'))
    into v_counts
    from public.bookings b
   where b.property_id = v_id and b.status in ('approved', 'pending') and b.end_date > v_today;
  select coalesce(jsonb_agg(to_jsonb(s) order by s.start_date, s.id), '[]')
    into v_stays
    from (
      select b.id, b.start_date, b.end_date, b.status, p.full_name as booked_by
        from public.bookings b left join public.profiles p on p.id = b.requested_by
       where b.property_id = v_id and b.status in ('approved', 'pending') and b.end_date > v_today
       order by b.start_date, b.id
       limit 20
    ) s;

  if p_apply and v_before <> v_after then
    update public.properties set status = v_after, updated_by = (select auth.uid()) where id = v_id;
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('property', v_id, (select auth.uid()), jsonb_build_object(
      'status', jsonb_build_object('before', v_before, 'after', v_after)));
  end if;

  return jsonb_build_object(
    'ok', true, 'id', v_id, 'property', public.property_ref(v_id),
    'before', v_before, 'after', v_after, 'upcoming', v_counts,
    'words', jsonb_build_object('stays', v_stays));
end;
$$;
revoke all on function public.change_property_status(jsonb, boolean) from public, anon, authenticated;

-- Internal: a tool's name to its rules. 20261228000001's version, plus three.
create or replace function public.run_change(p_tool text, p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return case p_tool
    when 'add_property_how_to' then public.change_how_to(true, p_args, p_apply)
    when 'update_property_how_to' then public.change_how_to(false, p_args, p_apply)
    when 'add_property_contact' then public.change_property_contact(true, p_args, p_apply)
    when 'update_property_contact' then public.change_property_contact(false, p_args, p_apply)
    when 'add_reminder' then public.add_property_reminder(p_args, p_apply)
    when 'submit_feedback' then public.add_feedback(p_args, p_apply)
    -- The site's invitation form uses this for every role; an agent, only member.
    when 'invite_member' then public.change_invitation(false, p_args, p_apply)
    when 'invite_guest' then public.change_invitation(true, p_args, p_apply)
    when 'set_property_status' then public.change_property_status(p_args, p_apply)
  end;
end;
$$;
revoke all on function public.run_change(text, jsonb, boolean) from public, anon, authenticated;

-- ============================================================================
-- 2. The site's way in: 20261228000001's version, plus three
-- ============================================================================
create or replace function public.save_change(p_tool text, p_args jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if public.agent_client_id() is not null then
    raise exception 'Agents make changes through the connector' using errcode = '42501';
  end if;
  if p_tool not in (
    'add_property_contact', 'update_property_contact', 'add_reminder', 'submit_feedback',
    'invite_member', 'invite_guest', 'set_property_status'
  ) then
    raise exception 'unknown change' using errcode = '22023';
  end if;
  return public.run_change(p_tool, p_args, true);
end;
$$;
revoke all on function public.save_change(text, jsonb) from public, anon;
grant execute on function public.save_change(text, jsonb) to authenticated;

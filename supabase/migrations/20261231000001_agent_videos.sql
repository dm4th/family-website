-- Family Trust Portal: how-to videos by YouTube link, by a person or their agent
-- (PRD 47 s2)
--
-- add_property_video() has the rules for adding a video from its link, for the
-- site's Paste a Link form (through save_change()) and for agents (through
-- agent_change(), 20261228000001: a preview, a confirmation, and one transaction
-- for the change, its history entry and its log row).
--
-- Only the video's id is kept, as before. Checking the video with YouTube is the
-- site's server's job: the database can't ask YouTube. Uploading a clip to the
-- family channel through the site is separate and unchanged.
--
-- It adds functions only: no table, column or policy changes. The app that was
-- live before this migration keeps working after it; the app that follows needs
-- it, so apply it ahead of the deploy.
-- Verification: supabase/tests/prd47-s2.sql, evals/agent-connector/videos.mjs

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
    'invite_member', 'invite_guest', 'set_property_status',
    'request_photo_upload', 'attach_photos',
    'add_property_video'
  );
$$;

-- ============================================================================
-- The rules
--    As in 20261228000001: internal, p_apply false changes nothing, and what
--    people wrote (here, the title and description) goes under `words`.
-- ============================================================================
create or replace function public.add_property_video(p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_per_day constant int := 10;
  v_uid uuid := (select auth.uid());
  v_agent boolean := public.agent_client_id() is not null;
  v_property jsonb;
  v_new public.property_videos%rowtype;
  v_refused jsonb := public.refuse_property_edit('Guests can''t add or change videos.');
begin
  if v_refused is not null then
    return v_refused;
  end if;
  v_new.property_id := (p_args ->> 'property_id')::uuid;
  v_new.youtube_id := p_args ->> 'youtube_id';
  v_new.title := public.tidy_text(p_args ->> 'title');
  v_new.description := public.tidy_text(p_args ->> 'description');

  v_property := public.property_ref(v_new.property_id);
  if v_property is null then
    return jsonb_build_object('ok', false, 'message', 'Property not found.');
  end if;
  -- An agent asking how to add one: there's nothing to add yet, so there's
  -- nothing to confirm either.
  if v_agent and not p_apply and v_new.youtube_id is null then
    return jsonb_build_object('ok', true, 'needs_link', true, 'property', v_property);
  end if;
  if v_new.youtube_id is null or v_new.youtube_id !~ '^[A-Za-z0-9_-]{11}$' then
    return jsonb_build_object('ok', false, 'message',
      'That doesn''t look like a YouTube video link. Copy it from the Share button on YouTube.');
  end if;
  if v_new.title is null then
    return jsonb_build_object('ok', false, 'message',
      'Give the video a short title, like "Cleaning the grill".');
  end if;
  if char_length(v_new.title) > 200 then
    return jsonb_build_object('ok', false, 'message', 'Please keep the title under 200 characters.');
  end if;
  if char_length(v_new.description) > 5000 then
    return jsonb_build_object('ok', false, 'message', 'That description is too long. Please shorten it.');
  end if;

  -- Adds take turns, page and agent alike, so each sees the ones before it. Held to
  -- the end of the transaction, as in change_booking().
  perform pg_advisory_xact_lock(hashtextextended('property_videos:' || v_new.property_id, 0));
  if exists (
    select 1 from public.property_videos v
     where v.property_id = v_new.property_id and v.youtube_id = v_new.youtube_id
  ) then
    return jsonb_build_object('ok', false, 'message', 'That video is already on this page.');
  end if;

  if v_agent then
    -- One person's take turns too, whichever property and agent, for the limit.
    -- It's counted from the log, which nobody can change, so removing a video
    -- doesn't give the place back.
    perform pg_advisory_xact_lock(hashtextextended('agent-videos:' || v_uid, 0));
    if (select count(*) from public.agent_tool_calls c
         where c.profile_id = v_uid and c.tool = 'add_property_video' and c.status = 'ok'
           and c.created_at > now() - interval '1 day') >= c_per_day then
      return jsonb_build_object('ok', false, 'message', format(
        'That''s more than %s videos in a day through agents. Try again tomorrow, or add it on the site.', c_per_day));
    end if;
  end if;

  if p_apply then
    begin
      insert into public.property_videos
        (property_id, youtube_id, title, description, sort_order, processing_status, added_by, updated_by)
      values (
        v_new.property_id, v_new.youtube_id, v_new.title, v_new.description,
        -- At the end of the list.
        (select coalesce(max(v.sort_order), -1) + 1 from public.property_videos v where v.property_id = v_new.property_id),
        -- It's already on YouTube.
        'ready', v_uid, v_uid
      )
      returning id into v_new.id;
    exception when unique_violation then
      -- An upload through the site, which doesn't take the lock, got there first.
      return jsonb_build_object('ok', false, 'message', 'That video is already on this page.');
    end;
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('property_video', v_new.id, v_uid, jsonb_build_object(
      'youtube_id', jsonb_build_object('after', v_new.youtube_id),
      'title', jsonb_build_object('after', v_new.title),
      'description', jsonb_build_object('after', v_new.description)));
  end if;

  return jsonb_build_object(
    'ok', true, 'property', v_property, 'id', v_new.id, 'youtube_id', v_new.youtube_id,
    'words', jsonb_build_object('title', v_new.title, 'description', v_new.description));
end;
$$;
revoke all on function public.add_property_video(jsonb, boolean) from public, anon, authenticated;

-- Internal: a tool's name to its rules. 20261230000001's version, plus one.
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
    -- Agents only: save_change() doesn't list these two.
    when 'request_photo_upload' then public.reserve_photos(p_args, p_apply)
    when 'attach_photos' then public.attach_photos(p_args, p_apply)
    when 'add_property_video' then public.add_property_video(p_args, p_apply)
  end;
end;
$$;
revoke all on function public.run_change(text, jsonb, boolean) from public, anon, authenticated;

-- The site's way in: 20261229000001's version, plus one.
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
    'invite_member', 'invite_guest', 'set_property_status', 'add_property_video'
  ) then
    raise exception 'unknown change' using errcode = '22023';
  end if;
  return public.run_change(p_tool, p_args, true);
end;
$$;
revoke all on function public.save_change(text, jsonb) from public, anon;
grant execute on function public.save_change(text, jsonb) to authenticated;

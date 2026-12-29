-- Family Trust Portal: approved summaries and steps for how-to videos (PRD 41 s2)
--
-- A video's summary, steps, timing tags and equipment are its "steps" here. They
-- start as a draft, written by a person or suggested from the transcript, and
-- show on the page and reach agents once a person approves them.
--
-- The rule, for every caller (property_videos_guard()):
--   * changing the steps always leaves them a draft ('proposed'), whoever does it
--     and whatever else the same update says. No steps means 'none';
--   * approving is a separate update: from 'proposed', with approved_by the person
--     signed in, and not by an agent;
--   * an approval with nobody's name on it goes back to a draft.
--
-- save_video_steps() is the site's way in: it saves exactly what the person was
-- looking at, approves it if asked, and writes the history, in one transaction.
-- Agents have no tool for any of this.
--
-- Rollout: apply it ahead of the deploy. The app that was live before it keeps
-- working after it; the app that follows needs it.
-- Verification: supabase/tests/prd41-s2.sql, evals/agent-connector/how-to.mjs

set search_path = public, extensions;

-- What a reviewer is shown beside a draft: where each step comes from in the
-- transcript, and anything spoken that shouldn't be there, such as a door code.
--   [{"kind": "step", "step": "...", "quote": "..."}, {"kind": "code", "quote": "..."}]
-- Hints only. Nothing is decided from them.
alter table public.property_videos
  add column if not exists review_notes jsonb not null default '[]'::jsonb;

create or replace function public.property_videos_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_steps_changed boolean :=
    (new.summary, new.steps, new.timing_tags, new.equipment)
    is distinct from (old.summary, old.steps, old.timing_tags, old.equipment);
  v_any_steps boolean :=
    coalesce(btrim(new.summary), '') <> '' or jsonb_array_length(new.steps) > 0;
begin
  if new.property_id is distinct from old.property_id
     or new.youtube_id is distinct from old.youtube_id
     or new.added_by is distinct from old.added_by
     or new.created_at is distinct from old.created_at then
    raise exception 'a video''s property, YouTube ID, adder and creation time can''t be changed'
      using errcode = '42501';
  end if;

  if v_steps_changed then
    -- One line each, so a step can't pass for several, and of a sensible size.
    if char_length(new.summary) > 1000
       or jsonb_array_length(new.steps) > 40
       or exists (
         select 1 from jsonb_array_elements(new.steps) s
          where jsonb_typeof(s) <> 'string'
             or char_length(s #>> '{}') not between 1 and 500
             or (s #>> '{}') ~ '[\n\r]'
             or btrim(s #>> '{}') = '')
       or cardinality(new.equipment) > 20
       or exists (
         select 1 from unnest(new.equipment) e
          where e is null or char_length(e) not between 1 and 60 or e ~ '[\n\r]')
       or array_position(new.timing_tags, null) is not null then
      raise exception 'those steps aren''t in a form the site can keep' using errcode = '22023';
    end if;
    new.summary_status := case when v_any_steps then 'proposed' else 'none' end;
    new.approved_by := null;
  elsif new.summary_status is distinct from old.summary_status
        or new.approved_by is distinct from old.approved_by then
    if new.summary_status = 'approved' and new.approved_by is null and old.summary_status = 'approved' then
      -- The approver's name was taken off, for one because their account was removed.
      new.summary_status := 'proposed';
    elsif new.summary_status = 'approved' then
      if old.summary_status <> 'proposed' or not v_any_steps then
        raise exception 'only a draft can be approved' using errcode = '42501';
      end if;
      if (select auth.uid()) is null
         or new.approved_by is distinct from (select auth.uid())
         or public.agent_client_id() is not null then
        raise exception 'steps are approved by the person signed in, in their own name'
          using errcode = '42501';
      end if;
    elsif new.summary_status = 'proposed' and v_any_steps then
      new.approved_by := null;
    else
      raise exception 'a video''s approval can''t be set that way' using errcode = '42501';
    end if;
  end if;

  if new.review_notes is distinct from old.review_notes
     and (jsonb_typeof(new.review_notes) <> 'array' or char_length(new.review_notes::text) > 100000) then
    raise exception 'those review notes aren''t in a form the site can keep' using errcode = '22023';
  end if;
  -- Words taken out of the transcript go from the notes that quote them too.
  if new.transcript is distinct from old.transcript then
    select coalesce(jsonb_agg(n.note order by n.place), '[]'::jsonb) into new.review_notes
      from jsonb_array_elements(new.review_notes) with ordinality n (note, place)
     where position(n.note ->> 'quote' in coalesce(new.transcript, '')) > 0;
  end if;
  return new;
end;
$$;

-- A new video arrives with no steps, so none of the above can be skipped.
create or replace function public.property_videos_insert_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.summary_status <> 'none' or new.approved_by is not null
     or new.summary is not null or new.steps <> '[]'::jsonb
     or new.timing_tags <> '{}' or new.equipment <> '{}' or new.review_notes <> '[]'::jsonb then
    raise exception 'a new video can''t arrive with a summary or steps'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

-- p_was is the steps the person was looking at: if they've changed since, nothing
-- is saved. p_notes comes with a suggestion, and is null when a person wrote them.
-- Runs as the caller, so the table's own policies decide who may.
create or replace function public.save_video_steps(
  p_video uuid, p_was jsonb, p_new jsonb, p_approve boolean, p_notes jsonb default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_old public.property_videos%rowtype;
  v_new public.property_videos%rowtype;
  v_current jsonb;
  v_diff jsonb;
begin
  if public.agent_client_id() is not null then
    raise exception 'Agents make changes through the connector' using errcode = '42501';
  end if;
  if public.is_guest() then
    return jsonb_build_object('ok', false, 'message', 'Guests can''t add or change videos.');
  end if;
  select * into v_old from public.property_videos where id = p_video for update;
  if not found then
    return jsonb_build_object('ok', false, 'message', 'Video not found.');
  end if;
  v_current := jsonb_build_object('summary', v_old.summary, 'steps', v_old.steps,
    'timing_tags', to_jsonb(v_old.timing_tags), 'equipment', to_jsonb(v_old.equipment));
  if v_current is distinct from p_was then
    return jsonb_build_object('ok', false, 'changed', true, 'message',
      'Someone else changed these steps while you had them open. Reload the page to see the latest, then try again.');
  end if;
  if p_approve and coalesce(btrim(p_new ->> 'summary'), '') = '' and jsonb_array_length(p_new -> 'steps') = 0 then
    return jsonb_build_object('ok', false, 'message', 'Write a summary or some steps first.');
  end if;

  update public.property_videos
     set summary = p_new ->> 'summary',
         steps = p_new -> 'steps',
         timing_tags = array(select jsonb_array_elements_text(p_new -> 'timing_tags')),
         equipment = array(select jsonb_array_elements_text(p_new -> 'equipment')),
         review_notes = coalesce(p_notes, review_notes),
         updated_by = v_uid
   where id = p_video
  returning * into v_new;
  if p_approve and v_new.summary_status <> 'approved' then
    update public.property_videos
       set summary_status = 'approved', approved_by = v_uid
     where id = p_video
    returning * into v_new;
  end if;

  select jsonb_object_agg(k.key, jsonb_build_object('before', to_jsonb(v_old) -> k.key, 'after', to_jsonb(v_new) -> k.key))
    into v_diff
    from unnest(array['summary', 'steps', 'timing_tags', 'equipment', 'summary_status']) k (key)
   where to_jsonb(v_old) -> k.key is distinct from to_jsonb(v_new) -> k.key;
  if v_diff is not null then
    if p_notes is not null then
      v_diff := v_diff || jsonb_build_object('suggested_from_transcript', jsonb_build_object('after', true));
    end if;
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('property_video', p_video, v_uid, v_diff);
  end if;
  return jsonb_build_object('ok', true, 'status', v_new.summary_status);
end;
$$;
revoke all on function public.save_video_steps(uuid, jsonb, jsonb, boolean, jsonb) from public, anon;
grant execute on function public.save_video_steps(uuid, jsonb, jsonb, boolean, jsonb) to authenticated;

-- Family Trust Portal: approved summaries and steps for how-to videos (PRD 41 s2)
--
-- A video's summary, steps, timing tags and equipment are its "steps" here. They
-- start as a draft, written by a person or suggested from the transcript, and
-- show on the page and reach agents once a person approves them.
--
-- Two places, so the database itself decides who reads what:
--   * property_video_drafts holds what's being worked on, with the reviewer's
--     notes. Family members read and edit it in a browser. Guests and agents
--     can't read it.
--   * property_videos holds only approved steps, for everyone who can see the
--     video. Nobody writes them there: approving copies them from the draft.
--
-- The rule, for every caller:
--   * changing the draft takes the approved steps down, whoever does it. The
--     video is then 'proposed', or 'none' if nothing is left;
--   * approving is by the person signed in, in their own name, and not by an agent;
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

-- ============================================================================
-- 1. Drafts
-- ============================================================================
create table public.property_video_drafts (
  video_id uuid primary key references public.property_videos (id) on delete cascade,
  summary text,
  steps jsonb not null default '[]'::jsonb,
  timing_tags text[] not null default '{}',
  equipment text[] not null default '{}',
  -- What a reviewer is shown beside a draft: where each step comes from in the
  -- transcript, and anything spoken that shouldn't be there, such as a door code.
  --   [{"kind": "step", "step": "...", "quote": "..."}, {"kind": "code", "quote": "..."}]
  -- Hints only. Nothing is decided from them.
  review_notes jsonb not null default '[]'::jsonb,
  constraint property_video_drafts_steps_is_array check (jsonb_typeof(steps) = 'array'),
  constraint property_video_drafts_notes_is_array check (jsonb_typeof(review_notes) = 'array'),
  constraint property_video_drafts_notes_size check (char_length(review_notes::text) <= 100000),
  constraint property_video_drafts_timing_tags check (
    timing_tags <@ array['arrival', 'departure', 'seasonal-open', 'seasonal-close', 'as-needed', 'safety'])
);

alter table public.property_video_drafts enable row level security;
revoke all on public.property_video_drafts from anon, authenticated;
grant select, insert, update on public.property_video_drafts to authenticated;

create policy "property_video_drafts: members read" on public.property_video_drafts
  for select to authenticated using (not (select public.is_guest()));
create policy "property_video_drafts: members add" on public.property_video_drafts
  for insert to authenticated with check (not (select public.is_guest()));
create policy "property_video_drafts: members change" on public.property_video_drafts
  for update to authenticated using (not (select public.is_guest())) with check (not (select public.is_guest()));
create policy "property_video_drafts: active only" on public.property_video_drafts
  as restrictive for all to authenticated
  using ((select public.is_active())) with check ((select public.is_active()));
create policy "property_video_drafts: agent tokens read nothing" on public.property_video_drafts
  as restrictive for select to authenticated
  using ((select public.agent_client_id()) is null);
create policy "property_video_drafts: agent tokens add nothing" on public.property_video_drafts
  as restrictive for insert to authenticated
  with check ((select public.agent_client_id()) is null);
create policy "property_video_drafts: agent tokens change nothing" on public.property_video_drafts
  as restrictive for update to authenticated
  using ((select public.agent_client_id()) is null)
  with check ((select public.agent_client_id()) is null);
create policy "property_video_drafts: agent tokens delete nothing" on public.property_video_drafts
  as restrictive for delete to authenticated
  using ((select public.agent_client_id()) is null);

create function public.property_video_drafts_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.video_id is distinct from old.video_id then
    raise exception 'a draft stays with its video' using errcode = '42501';
  end if;
  -- One line each, so a step can't pass for several, and of a sensible size.
  if char_length(new.summary) > 1000
     or jsonb_typeof(new.steps) <> 'array'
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
  return new;
end;
$$;
create trigger property_video_drafts_guard
  before insert or update on public.property_video_drafts
  for each row execute function public.property_video_drafts_guard();

-- The approved steps come down as soon as the draft differs from them.
-- property_videos_guard() works out the rest.
create function public.property_video_drafts_changed()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT'
     or (new.summary, new.steps, new.timing_tags, new.equipment)
        is distinct from (old.summary, old.steps, old.timing_tags, old.equipment) then
    update public.property_videos
       set summary_status = case when coalesce(btrim(new.summary), '') <> '' or jsonb_array_length(new.steps) > 0
                                 then 'proposed' else 'none' end,
           approved_by = null
     where id = new.video_id;
  end if;
  return null;
end;
$$;
create trigger property_video_drafts_changed
  after insert or update on public.property_video_drafts
  for each row execute function public.property_video_drafts_changed();

-- ============================================================================
-- 2. Approved steps, on the video
-- ============================================================================
create or replace function public.property_videos_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_draft public.property_video_drafts%rowtype;
  v_any boolean;
  v_unapproved text;
begin
  if new.property_id is distinct from old.property_id
     or new.youtube_id is distinct from old.youtube_id
     or new.added_by is distinct from old.added_by
     or new.created_at is distinct from old.created_at then
    raise exception 'a video''s property, YouTube ID, adder and creation time can''t be changed'
      using errcode = '42501';
  end if;
  if (new.summary, new.steps, new.timing_tags, new.equipment)
     is distinct from (old.summary, old.steps, old.timing_tags, old.equipment) then
    raise exception 'steps are changed in the draft, then approved' using errcode = '42501';
  end if;
  if new.transcript is distinct from old.transcript then
    if char_length(new.transcript) > 200000 then
      raise exception 'that transcript is too long to keep' using errcode = '22023';
    end if;
    -- Words taken out of the transcript go from the notes that quote them too.
    update public.property_video_drafts d
       set review_notes = coalesce((
             select jsonb_agg(n.note order by n.place)
               from jsonb_array_elements(d.review_notes) with ordinality n (note, place)
              where position(n.note ->> 'quote' in coalesce(new.transcript, '')) > 0), '[]'::jsonb)
     where d.video_id = new.id and d.review_notes <> '[]'::jsonb;
  end if;

  select * into v_draft from public.property_video_drafts where video_id = new.id;
  v_any := found and (coalesce(btrim(v_draft.summary), '') <> '' or jsonb_array_length(v_draft.steps) > 0);
  v_unapproved := case when v_any then 'proposed' else 'none' end;

  if new.summary_status = 'approved' and old.summary_status = 'approved' then
    if new.approved_by is null then
      -- The approver's name was taken off, for one because their account was removed.
      new.summary_status := v_unapproved;
    elsif new.approved_by is distinct from old.approved_by then
      raise exception 'only a draft can be approved' using errcode = '42501';
    end if;
  elsif new.summary_status = 'approved' then
    if not v_any then
      raise exception 'only a draft can be approved' using errcode = '42501';
    end if;
    if (select auth.uid()) is null
       or new.approved_by is distinct from (select auth.uid())
       or public.agent_client_id() is not null then
      raise exception 'steps are approved by the person signed in, in their own name'
        using errcode = '42501';
    end if;
    new.summary := v_draft.summary;
    new.steps := v_draft.steps;
    new.timing_tags := v_draft.timing_tags;
    new.equipment := v_draft.equipment;
  elsif new.summary_status is distinct from old.summary_status and new.summary_status <> v_unapproved then
    raise exception 'a video''s approval can''t be set that way' using errcode = '42501';
  end if;

  if new.summary_status <> 'approved' then
    new.summary_status := v_unapproved;
    new.approved_by := null;
    new.summary := null;
    new.steps := '[]'::jsonb;
    new.timing_tags := '{}';
    new.equipment := '{}';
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
     or new.timing_tags <> '{}' or new.equipment <> '{}' then
    raise exception 'a new video can''t arrive with a summary or steps'
      using errcode = '42501';
  end if;
  if char_length(new.transcript) > 200000 then
    raise exception 'that transcript is too long to keep' using errcode = '22023';
  end if;
  return new;
end;
$$;

-- Steps already on a video without an approval become its draft. The new guard
-- clears them from the video.
insert into public.property_video_drafts (video_id, summary, steps, timing_tags, equipment)
select id, summary, steps, timing_tags, equipment from public.property_videos
 where summary is not null or steps <> '[]'::jsonb or timing_tags <> '{}' or equipment <> '{}';

-- ============================================================================
-- 3. The site's way in
-- ============================================================================
-- p_was is the draft the person was looking at: if it's changed since, nothing
-- is saved. p_notes comes with a suggestion, and is null when a person wrote it.
-- Runs as the caller, so the tables' own policies decide who may. The history
-- keeps the words of approved steps only, and otherwise that the draft changed.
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
  v_draft public.property_video_drafts%rowtype;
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
  select * into v_draft from public.property_video_drafts where video_id = p_video;
  v_current := jsonb_build_object('summary', v_draft.summary, 'steps', coalesce(v_draft.steps, '[]'::jsonb),
    'timing_tags', to_jsonb(coalesce(v_draft.timing_tags, '{}')), 'equipment', to_jsonb(coalesce(v_draft.equipment, '{}')));
  if v_current is distinct from p_was then
    return jsonb_build_object('ok', false, 'changed', true, 'message',
      'Someone else changed these steps while you had them open. Reload the page to see the latest, then try again.');
  end if;
  if p_approve and coalesce(btrim(p_new ->> 'summary'), '') = '' and jsonb_array_length(p_new -> 'steps') = 0 then
    return jsonb_build_object('ok', false, 'message', 'Write a summary or some steps first.');
  end if;

  insert into public.property_video_drafts as d (video_id, summary, steps, timing_tags, equipment, review_notes)
  values (p_video, p_new ->> 'summary', p_new -> 'steps',
    array(select jsonb_array_elements_text(p_new -> 'timing_tags')),
    array(select jsonb_array_elements_text(p_new -> 'equipment')), coalesce(p_notes, '[]'::jsonb))
  on conflict (video_id) do update
     set summary = excluded.summary, steps = excluded.steps, timing_tags = excluded.timing_tags,
         equipment = excluded.equipment, review_notes = coalesce(p_notes, d.review_notes);
  select * into v_new from public.property_videos where id = p_video;
  if p_approve and v_new.summary_status <> 'approved' then
    update public.property_videos
       set summary_status = 'approved', approved_by = v_uid, updated_by = v_uid
     where id = p_video
    returning * into v_new;
  end if;

  select jsonb_object_agg(k.key, jsonb_build_object('before', to_jsonb(v_old) -> k.key, 'after', to_jsonb(v_new) -> k.key))
    into v_diff
    from unnest(array['summary', 'steps', 'timing_tags', 'equipment', 'summary_status']) k (key)
   where to_jsonb(v_old) -> k.key is distinct from to_jsonb(v_new) -> k.key;
  if v_current is distinct from p_new then
    v_diff := coalesce(v_diff, '{}') || '{"draft_changed": {"after": true}}';
    if p_notes is not null then
      v_diff := v_diff || '{"suggested_from_transcript": {"after": true}}';
    end if;
  end if;
  if v_diff is not null then
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('property_video', p_video, v_uid, v_diff);
  end if;
  return jsonb_build_object('ok', true, 'status', v_new.summary_status);
end;
$$;
revoke all on function public.save_video_steps(uuid, jsonb, jsonb, boolean, jsonb) from public, anon;
grant execute on function public.save_video_steps(uuid, jsonb, jsonb, boolean, jsonb) to authenticated;

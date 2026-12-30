-- Family Trust Portal: transcripts from YouTube's captions (PRD 41 s2b)
--
-- The site can fetch the captions of a video on the family channel. These
-- columns remember when it last asked and what it found, so it asks seldom.
--
-- A transcript a person pasted, edited or removed is theirs: fetched captions
-- only ever go where nobody has put or taken away a transcript.
--
-- Rollout: after 20270101000001, ahead of the deploy. The app that was live
-- before it keeps working after it; the app that follows needs it.
-- Verification: supabase/tests/prd41-s2b.sql, evals/agent-connector/captions.mjs

set search_path = public, extensions;

alter table public.property_videos
  -- 'waiting': no captions yet. 'review': something in them sounds like a code or
  -- an address, so a person looks first. 'other_channel': not the family channel.
  add column captions_status text check (captions_status in ('waiting', 'review', 'other_channel')),
  add column captions_checks smallint not null default 0 check (captions_checks >= 0),
  add column captions_checked_at timestamptz;

-- transcript_source: 'auto' is captions as fetched, and 'manual' is a person's,
-- including no transcript where a person removed it.
create function public.property_videos_captions()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.transcript is not distinct from old.transcript then
    new.transcript_source := old.transcript_source;
  elsif new.transcript is null or old.transcript_source = 'auto' then
    new.transcript_source := 'manual';
  elsif new.transcript_source = 'auto' and (old.transcript is not null or old.transcript_source is not null) then
    raise exception 'captions don''t replace a person''s transcript' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger property_videos_captions
  before update on public.property_videos
  for each row execute function public.property_videos_captions();

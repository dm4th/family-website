-- How-To Videos (PRD 41, slice 1): short instructional clips on the property
-- page they're about.
--
-- The video itself lives UNLISTED on the family's YouTube Brand channel. This
-- table stores only the YouTube video ID plus our own metadata (title,
-- description, order, and, from slice 2, the transcript / approved summary /
-- steps / timing tags that agents read through PRD 43). There is no storage
-- bucket: thumbnails come from i.ytimg.com and playback is a
-- youtube-nocookie.com embed.
--
-- RLS mirrors `properties` / `property_contacts`:
--   * read:   active members, and guests granted that property;
--   * insert/update: active non-guest members (wiki posture, recordRevision()
--     on edits in the app);
--   * delete: the person who added it, property admins and site admins.
--     Deleting a row UNLINKS the video. It stays on the channel for a manager
--     to remove in YouTube Studio, so the site never needs delete permission.
--
-- RLS protects the transcript and summary. It does NOT protect the video: an
-- unlisted video is viewable by anyone holding the link. The upload screen says
-- so, and PRD 41 records why that's acceptable for how-to clips.

-- ============================================================================
-- property_videos
-- ============================================================================
create table if not exists public.property_videos (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references public.properties(id) on delete cascade,

  -- YouTube video IDs are 11 characters of [A-Za-z0-9_-]. Checked here so a
  -- direct PostgREST write can't store a URL or markup that later lands in an
  -- iframe src or an image URL.
  youtube_id text not null check (youtube_id ~ '^[A-Za-z0-9_-]{11}$'),

  title text not null check (char_length(title) between 1 and 200),
  description text,
  sort_order integer not null default 0,

  -- 'processing' while YouTube transcodes a fresh site upload; 'ready' once it
  -- plays. A pasted link to an existing video starts 'ready'. 'failed' is
  -- YouTube rejecting or failing to process the file.
  processing_status text not null default 'ready'
    check (processing_status in ('processing', 'ready', 'failed')),

  -- Transcript (slice 1: manual paste; slice 2: possibly fetched captions).
  transcript text,
  transcript_source text check (transcript_source in ('auto', 'manual')),

  -- Slice 2 fills these: a Claude-proposed, human-approved summary. Columns
  -- exist now so slice 2 is a code change, not a second table migration.
  summary text,
  steps jsonb not null default '[]'::jsonb
    check (jsonb_typeof(steps) = 'array'),
  timing_tags text[] not null default '{}'
    check (timing_tags <@ array['arrival', 'departure', 'seasonal-open',
                                'seasonal-close', 'as-needed', 'safety']::text[]),
  equipment text[] not null default '{}',
  summary_status text not null default 'none'
    check (summary_status in ('none', 'proposed', 'approved')),
  approved_by uuid references public.profiles(id) on delete set null,

  added_by uuid references public.profiles(id) on delete set null,
  updated_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- The same clip twice on one page is always a mistake.
  unique (property_id, youtube_id)
);

create index if not exists property_videos_property_order_idx
  on public.property_videos (property_id, sort_order, created_at);

create trigger property_videos_set_updated_at
  before update on public.property_videos
  for each row execute function public.set_updated_at();

alter table public.property_videos enable row level security;

-- Predicate order per PRD 15: the cheap, cached is_guest() short-circuits, so
-- only guests pay for the grant lookup.
create policy "property_videos: read"
  on public.property_videos for select
  to authenticated
  using (not public.is_guest() or public.is_property_guest(property_id));

create policy "property_videos: member insert"
  on public.property_videos for insert
  to authenticated
  with check (
    not public.is_guest()
    and added_by = (select auth.uid())
  );

create policy "property_videos: member update"
  on public.property_videos for update
  to authenticated
  using (not public.is_guest())
  with check (not public.is_guest());

create policy "property_videos: adder or admin delete"
  on public.property_videos for delete
  to authenticated
  using (
    not public.is_guest()
    and (
      added_by = (select auth.uid())
      or public.is_admin()
      or public.is_property_admin(property_id)
    )
  );

-- PRD 26: a deactivated account fails every command, whatever the policies
-- above allow.
create policy "property_videos: active only" on public.property_videos
  as restrictive for all to authenticated
  using (public.is_active()) with check (public.is_active());

-- Column guard. The update policy is deliberately broad (any active member may
-- edit, wiki posture), so the columns the OTHER rules depend on are frozen
-- here, for every caller:
--
--   * added_by        is who the delete policy trusts; rewriting it to
--                     yourself would let any member delete anyone's video;
--   * property_id     decides who can read it (guest grants) and which
--                     property admin may delete it;
--   * youtube_id      was checked against the family channel (site upload) or
--                     chosen by the adder (pasted link); swapping it would point
--                     the tile at an unchecked video. To change the clip, remove
--                     it and add the new one;
--   * created_at      is history;
--   * summary_status / approved_by
--                     are the human-approval record that agents trust (PRD 43
--                     serves "approved summaries"). Nothing in slice 1 writes
--                     them, so they are frozen outright. Slice 2 owns the
--                     approval flow and must replace this branch with "moving to
--                     approved requires approved_by = auth.uid(), and editing an
--                     approved summary resets it to proposed".
--
-- Editing title, description, order, transcript and processing state is all
-- the app does, and stays open.
create or replace function public.property_videos_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.property_id is distinct from old.property_id
     or new.youtube_id is distinct from old.youtube_id
     or new.added_by is distinct from old.added_by
     or new.created_at is distinct from old.created_at then
    raise exception 'a video''s property, YouTube ID, adder and creation time can''t be changed'
      using errcode = '42501';
  end if;
  if new.summary_status is distinct from old.summary_status
     or new.approved_by is distinct from old.approved_by then
    raise exception 'summary approval isn''t editable yet (PRD 41 slice 2)'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger property_videos_guard
  before update on public.property_videos
  for each row execute function public.property_videos_guard();

-- The same freeze on insert: a new row can't arrive pre-approved.
create or replace function public.property_videos_insert_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.summary_status <> 'none' or new.approved_by is not null then
    raise exception 'a new video can''t arrive with an approved summary'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger property_videos_insert_guard
  before insert on public.property_videos
  for each row execute function public.property_videos_insert_guard();

-- ============================================================================
-- property_video_uploads: one audit row per site upload (PRD 41 security
-- table: "an audit row per upload (who, when, video ID)").
--
-- Written when the server opens a YouTube upload session, BEFORE any bytes
-- move, so it also backs the per-user daily limit: an abandoned upload still
-- counts. Completed with the video ID when YouTube returns one. Rows are never
-- deleted (no delete policy) and survive unlinking the video from the page.
-- ============================================================================
create table if not exists public.property_video_uploads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  property_id uuid references public.properties(id) on delete set null,
  title text not null,
  file_size bigint not null check (file_size > 0),
  youtube_id text check (youtube_id ~ '^[A-Za-z0-9_-]{11}$'),
  started_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists property_video_uploads_user_started_idx
  on public.property_video_uploads (user_id, started_at desc);

alter table public.property_video_uploads enable row level security;

-- Your own rows, or every row for a site admin (who removes misuse).
create policy "property_video_uploads: own or admin read"
  on public.property_video_uploads for select
  to authenticated
  using (user_id = (select auth.uid()) or public.is_admin());

create policy "property_video_uploads: member insert own"
  on public.property_video_uploads for insert
  to authenticated
  with check (
    not public.is_guest()
    and user_id = (select auth.uid())
    and youtube_id is null
    and completed_at is null
    -- No backdating: the audit log records when the upload really started.
    and started_at = now()
  );

-- Completing your own row is the only update. The column guard below stops it
-- rewriting who/when/what-size, so the audit trail can't be edited after the
-- fact through PostgREST.
create policy "property_video_uploads: complete own"
  on public.property_video_uploads for update
  to authenticated
  using (user_id = (select auth.uid()) and not public.is_guest())
  with check (user_id = (select auth.uid()) and not public.is_guest());

create policy "property_video_uploads: active only" on public.property_video_uploads
  as restrictive for all to authenticated
  using (public.is_active()) with check (public.is_active());

create or replace function public.property_video_uploads_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.user_id is distinct from old.user_id
     or new.property_id is distinct from old.property_id
     or new.title is distinct from old.title
     or new.file_size is distinct from old.file_size
     or new.started_at is distinct from old.started_at then
    raise exception 'upload audit rows are append-only'
      using errcode = '42501';
  end if;
  -- Completion happens once: a recorded video ID can't be swapped later.
  if old.youtube_id is not null
     and new.youtube_id is distinct from old.youtube_id then
    raise exception 'upload audit row already completed'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger property_video_uploads_guard
  before update on public.property_video_uploads
  for each row execute function public.property_video_uploads_guard();

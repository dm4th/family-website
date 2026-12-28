-- Family Trust Portal: photos through a person's agent (PRD 47 s1)
--
-- 1. agent_photo_uploads: one row per photo an agent has reserved a place for,
--    with the three storage paths the site picked for it.
-- 2. photo-staging: a private bucket where the agent's file lands.
-- 3. The storage exception. An agent's token adds, changes and deletes no files
--    (20261227000003), except at the exact paths of its own reservation, as
--    agent_photo_object() says. It never replaces a file.
-- 4. The rules: reserve_photos() and attach_photos(), reached only through
--    agent_change() (20261228000001), so each has a preview, a confirmation,
--    and one transaction for the change, its history entry and its log row.
--
-- What enforces what: Storage and this file enforce who, which paths, sizes and
-- types. Resizing, converting and removing metadata is the site's server, as it
-- is the browser for a photo added on the site.
--
-- What a browser session can do is unchanged. The app that was live before this
-- migration keeps working after it; the app that follows needs it, so apply it
-- ahead of the deploy.
-- Verification: supabase/tests/prd47-s1.sql, evals/agent-connector/media.mjs

set search_path = public, extensions;

-- ============================================================================
-- 1. Reservations
-- ============================================================================
create table public.agent_photo_uploads (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles (id) on delete cascade,
  client_id text not null,
  property_id uuid not null references public.properties (id) on delete cascade,
  file_name text not null,
  content_type text not null
    check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif')),
  byte_size bigint not null check (byte_size between 1 and 26214400),
  caption text,
  staged_path text not null unique,
  display_path text not null unique,
  thumb_path text not null unique,
  status text not null default 'reserved' check (status in ('reserved', 'attached')),
  -- Empty again if the photo is later removed on the site.
  photo_id uuid references public.photos (id) on delete set null,
  expires_at timestamptz not null default now() + interval '30 minutes',
  created_at timestamptz not null default now(),
  -- Set once nothing is left in storage for this row but the photo itself, and
  -- its upload link can no longer be used.
  cleared_at timestamptz
);
create index agent_photo_uploads_profile_created_idx
  on public.agent_photo_uploads (profile_id, created_at desc);
create index agent_photo_uploads_property_idx on public.agent_photo_uploads (property_id);
create index agent_photo_uploads_photo_idx on public.agent_photo_uploads (photo_id);

alter table public.agent_photo_uploads enable row level security;
revoke all on public.agent_photo_uploads from public, anon, authenticated;
grant select on public.agent_photo_uploads to authenticated;
create policy "agent_photo_uploads: active only" on public.agent_photo_uploads
  as restrictive for all to authenticated
  using ((select public.is_active())) with check ((select public.is_active()));
create policy "agent_photo_uploads: own read" on public.agent_photo_uploads
  for select to authenticated
  using ((select auth.uid()) = profile_id);

-- How a photo arrived. Only attach_photos() may say 'agent': for anyone writing
-- the table themselves it stays a value that isn't allowed.
alter table public.photos drop constraint photos_source_check;
alter table public.photos add constraint photos_source_check
  check (source in ('upload', 'google_photos', 'agent'));

create or replace function public.guard_photo_source()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.source = 'agent' and current_user in ('authenticated', 'anon')
     and (tg_op = 'INSERT' or old.source is distinct from 'agent') then
    raise exception 'That photo source is set by the connector' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_photo_source() from public, anon, authenticated;
create trigger photos_guard_source
  before insert or update of source on public.photos
  for each row execute function public.guard_photo_source();

-- ============================================================================
-- 2. The staging bucket. Private, with its own limits.
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photo-staging', 'photo-staging', false, 26214400,
        array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- ============================================================================
-- 3. The storage exception
-- ============================================================================

-- May this agent's token do this with this file? Matches on the person, the
-- agent, the reservation and the exact path. False for a browser session.
--
--   add     while reserved and not expired: a link for the staged file, and an
--           ordinary upload of the two copies. Storage says which operation it
--           is running. A link made with "upsert" could be used again to replace
--           the file, so nothing here may be added with it.
--   read    the staged file. The copies are read as any photo is.
--   delete  the staged file; the copies until the photo is attached.
create or replace function public.agent_photo_object(p_bucket text, p_name text, p_use text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_op text := coalesce(current_setting('storage.operation', true), '');
  v_headers text := coalesce(current_setting('request.headers', true), '');
  v_plain boolean;
begin
  if p_bucket not in ('photo-staging', 'photos')
     or not public.agent_token_live() or public.is_guest() then
    return false;
  end if;
  if p_use = 'add' then
    -- Without the headers there's no telling, so no.
    v_plain := v_headers <> ''
      and coalesce(v_headers::jsonb ->> 'x-upsert', 'false') = 'false';
    if not v_plain then
      return false;
    end if;
  end if;
  return exists (
    select 1
      from public.agent_photo_uploads u
     where u.profile_id = (select auth.uid())
       and u.client_id = public.agent_client_id()
       and case p_use
         when 'add' then
           u.status = 'reserved' and u.expires_at > now()
           and case p_bucket
             when 'photo-staging' then
               p_name = u.staged_path and v_op = 'storage.object.sign_upload_url'
             else
               p_name in (u.display_path, u.thumb_path) and v_op = 'storage.object.upload'
             end
         when 'read' then
           p_bucket = 'photo-staging' and p_name = u.staged_path
         when 'delete' then
           (p_bucket = 'photo-staging' and p_name = u.staged_path)
           or (p_bucket = 'photos' and p_name in (u.display_path, u.thumb_path)
               and u.status = 'reserved')
         else false
       end);
end;
$$;
revoke all on function public.agent_photo_object(text, text, text) from public, anon;
grant execute on function public.agent_photo_object(text, text, text) to authenticated;

-- The rule for every bucket, now with its one exception. "Agent tokens change
-- nothing" stays as it is: no replacing and no moving, anywhere.
drop policy "all buckets: agent tokens add nothing" on storage.objects;
create policy "all buckets: agent tokens add only their reserved photos" on storage.objects
  as restrictive for insert to authenticated
  with check (
    (select public.agent_client_id()) is null
    or public.agent_photo_object(bucket_id, name, 'add')
  );
drop policy "all buckets: agent tokens delete nothing" on storage.objects;
create policy "all buckets: agent tokens delete only their reserved photos" on storage.objects
  as restrictive for delete to authenticated
  using (
    (select public.agent_client_id()) is null
    or public.agent_photo_object(bucket_id, name, 'delete')
  );

-- Who the staging bucket is open to: the reserver, and no browser session.
create policy "photo-staging bucket: reserver insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'photo-staging' and (select auth.uid()) = owner
    and public.agent_photo_object(bucket_id, name, 'add')
  );
create policy "photo-staging bucket: reserver read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'photo-staging' and public.agent_photo_object(bucket_id, name, 'read')
  );
create policy "photo-staging bucket: reserver delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'photo-staging' and public.agent_photo_object(bucket_id, name, 'delete')
  );

-- ============================================================================
-- 4. The rules
--    As in 20261228000001: internal, p_apply false changes nothing, and what
--    people wrote (here, file names and captions) goes under `words`.
-- ============================================================================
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
    'request_photo_upload', 'attach_photos'
  );
$$;

-- What's in storage at a path: its version, size and type, or null.
create or replace function public.stored_file(p_bucket text, p_name text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
      'version', coalesce(o.version, o.id::text),
      'size', (o.metadata ->> 'size')::bigint,
      'type', lower(o.metadata ->> 'mimetype'))
    from storage.objects o
   where o.bucket_id = p_bucket and o.name = p_name;
$$;
revoke all on function public.stored_file(text, text) from public, anon, authenticated;

-- Is this photo, by name and size, already on the property from this person's
-- agents? One since removed on the site doesn't count.
create or replace function public.photo_already_attached(
  p_property uuid, p_file_name text, p_byte_size bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.agent_photo_uploads u
     where u.profile_id = (select auth.uid())
       and u.property_id = p_property
       and u.file_name = p_file_name
       and u.byte_size = p_byte_size
       and u.photo_id is not null);
$$;
revoke all on function public.photo_already_attached(uuid, text, bigint) from public, anon, authenticated;

-- Reserving places for up to 5 photos of one property.
create or replace function public.reserve_photos(p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_per_request constant int := 5;
  c_per_day constant int := 30;
  v_uid uuid := (select auth.uid());
  v_client text := public.agent_client_id();
  v_property jsonb;
  v_photo record;
  v_name text;
  v_type text;
  v_size bigint;
  v_caption text;
  v_seen text[] := '{}';
  v_row public.agent_photo_uploads%rowtype;
  v_new int := 0;
  v_id uuid;
  v_file uuid;
  v_display text;
  v_photos jsonb := '[]';
  v_words jsonb := '[]';
  v_refused jsonb := public.refuse_property_edit('Guests can''t add photos.');
begin
  if v_refused is not null then
    return v_refused;
  end if;
  if v_client is null then
    return jsonb_build_object('ok', false, 'message', 'On the site, add photos from the property''s page.');
  end if;

  v_property := public.property_ref((p_args ->> 'property_id')::uuid);
  if v_property is null then
    return jsonb_build_object('ok', false, 'message', 'Property not found.');
  end if;
  if jsonb_typeof(p_args -> 'photos') is distinct from 'array'
     or jsonb_array_length(p_args -> 'photos') not between 1 and c_per_request then
    return jsonb_build_object('ok', false, 'message',
      format('Ask for 1 to %s photos at a time.', c_per_request));
  end if;

  -- One person's photo requests take turns, whichever agent they come from.
  perform pg_advisory_xact_lock(hashtextextended('agent-photos:' || v_uid, 0));

  -- Every photo is checked before any is reserved.
  for v_photo in
    select e.value as j, e.ordinality as n
      from jsonb_array_elements(p_args -> 'photos') with ordinality e order by e.ordinality
  loop
    -- The name alone: no folders, no control characters.
    v_name := public.tidy_text(regexp_replace(
      regexp_replace(v_photo.j ->> 'file_name', '^.*[/\\]', ''), '[[:cntrl:]]', '', 'g'));
    v_type := lower(public.tidy_text(v_photo.j ->> 'content_type'));
    v_size := (v_photo.j ->> 'byte_size')::numeric::bigint;
    v_caption := public.tidy_text(v_photo.j ->> 'caption');
    if v_name is null or length(v_name) > 200 then
      return jsonb_build_object('ok', false, 'message',
        format('Photo %s needs a file name, up to 200 characters.', v_photo.n));
    end if;
    if v_type is null or v_type not in ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif') then
      return jsonb_build_object('ok', false, 'message',
        format('Photo %s has to be a JPEG, PNG, WebP or HEIC.', v_photo.n));
    end if;
    if v_size is null or v_size < 1 or v_size > 26214400 then
      return jsonb_build_object('ok', false, 'message',
        format('Photo %s has to be 25 MB or smaller. Give its exact size in bytes.', v_photo.n));
    end if;
    if length(v_caption) > 500 then
      return jsonb_build_object('ok', false, 'message',
        format('Photo %s has a caption over 500 characters.', v_photo.n));
    end if;
    if (v_size || ':' || v_name) = any (v_seen) then
      return jsonb_build_object('ok', false, 'message',
        format('Photo %s is in this request twice.', v_photo.n));
    end if;
    v_seen := v_seen || (v_size || ':' || v_name);
    if public.photo_already_attached((v_property ->> 'id')::uuid, v_name, v_size) then
      return jsonb_build_object('ok', false, 'message',
        format('Photo %s is already in this property''s photos.', v_photo.n));
    end if;

    -- This agent already holds a place for it: the same one is given back.
    select * into v_row from public.agent_photo_uploads u
     where u.profile_id = v_uid and u.client_id = v_client
       and u.property_id = (v_property ->> 'id')::uuid
       and u.file_name = v_name and u.byte_size = v_size and u.content_type = v_type
       and u.status = 'reserved' and u.expires_at > now()
     order by u.created_at desc limit 1;
    if not found then
      v_new := v_new + 1;
    end if;
    v_photos := v_photos || jsonb_build_array(jsonb_build_object(
      'upload_id', v_row.id, 'expires_at', v_row.expires_at,
      'content_type', v_type, 'byte_size', v_size));
    v_words := v_words || jsonb_build_array(jsonb_build_object('file_name', v_name, 'caption', v_caption));
  end loop;

  if v_new > 0 and v_new + (
       select count(*) from public.agent_photo_uploads u
        where u.profile_id = v_uid and u.created_at > now() - interval '1 day') > c_per_day then
    return jsonb_build_object('ok', false, 'message', format(
      'That''s more than %s photos in a day through agents. Try again tomorrow, or add them on the site.', c_per_day));
  end if;

  if p_apply then
    for v_photo in
      select e.value as j, w.value as w, e.ordinality as n
        from jsonb_array_elements(v_photos) with ordinality e
        join jsonb_array_elements(v_words) with ordinality w using (ordinality)
       order by e.ordinality
    loop
      v_id := (v_photo.j ->> 'upload_id')::uuid;
      if v_id is not null then
        update public.agent_photo_uploads set caption = v_photo.w ->> 'caption' where id = v_id;
      else
        v_id := gen_random_uuid();
        v_file := gen_random_uuid();
        -- As generatePhotoPath() in src/lib/photo-utils.ts names a photo.
        v_display := left(v_file::text, 2) || '/' || v_file || '.jpg';
        insert into public.agent_photo_uploads (
          id, profile_id, client_id, property_id, file_name, content_type, byte_size, caption,
          staged_path, display_path, thumb_path)
        values (
          v_id, v_uid, v_client, (v_property ->> 'id')::uuid, v_photo.w ->> 'file_name',
          v_photo.j ->> 'content_type', (v_photo.j ->> 'byte_size')::bigint, v_photo.w ->> 'caption',
          v_uid || '/' || v_id, v_display, public.photo_thumb_path(v_display))
        returning * into v_row;
        v_photos := jsonb_set(v_photos, array[(v_photo.n - 1)::text],
          v_photo.j || jsonb_build_object('upload_id', v_id, 'expires_at', v_row.expires_at));
      end if;
    end loop;

    -- Rows with nothing left behind, once their links are long dead. The files
    -- go through Storage first: the site clears them before it calls this.
    update public.agent_photo_uploads u
       set cleared_at = now()
     where u.profile_id = v_uid and u.cleared_at is null
       and u.created_at < now() - interval '1 day'
       and not exists (
         select 1 from storage.objects o
          where (o.bucket_id = 'photo-staging' and o.name = u.staged_path)
             or (o.bucket_id = 'photos' and u.status = 'reserved'
                 and o.name in (u.display_path, u.thumb_path)));
  end if;

  return jsonb_build_object(
    'ok', true, 'property', v_property, 'photos', v_photos,
    'words', jsonb_build_object('photos', v_words));
end;
$$;
revoke all on function public.reserve_photos(jsonb, boolean) from public, anon, authenticated;

-- Adding uploaded photos to their property's gallery.
create or replace function public.attach_photos(p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_client text := public.agent_client_id();
  v_ids uuid[];
  v_id uuid;
  v_n int := 0;
  v_row public.agent_photo_uploads%rowtype;
  v_rows public.agent_photo_uploads[] := '{}';
  v_property_id uuid;
  v_hero text;
  v_cover boolean;
  v_file jsonb;
  v_photo_id uuid;
  v_photos jsonb := '[]';
  v_words jsonb := '[]';
  v_done jsonb := '[]';
  v_refused jsonb := public.refuse_property_edit('Guests can''t add photos.');
begin
  if v_refused is not null then
    return v_refused;
  end if;
  if v_client is null then
    return jsonb_build_object('ok', false, 'message', 'On the site, add photos from the property''s page.');
  end if;
  if jsonb_typeof(p_args -> 'upload_ids') is distinct from 'array' then
    return jsonb_build_object('ok', false, 'message', 'Name 1 to 5 uploads.');
  end if;
  select array_agg(e.value::uuid order by e.ordinality) into v_ids
    from jsonb_array_elements_text(p_args -> 'upload_ids') with ordinality e;
  if coalesce(cardinality(v_ids), 0) not between 1 and 5
     or cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) x) then
    return jsonb_build_object('ok', false, 'message', 'Name 1 to 5 uploads, each once.');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('agent-photos:' || v_uid, 0));

  foreach v_id in array v_ids loop
    v_n := v_n + 1;
    select * into v_row from public.agent_photo_uploads u
     where u.id = v_id and u.profile_id = v_uid and u.client_id = v_client
       for update;
    if not found then
      return jsonb_build_object('ok', false, 'message', format(
        'Upload %s isn''t one this agent asked for. Use the upload_id values request_photo_upload returned.', v_n));
    end if;
    if v_row.status = 'attached' then
      return jsonb_build_object('ok', false, 'message', format('Upload %s has already been added.', v_n));
    end if;
    if v_row.expires_at <= now() then
      return jsonb_build_object('ok', false, 'message', format(
        'Upload %s has expired. Ask for a new one with request_photo_upload.', v_n));
    end if;
    if v_property_id is distinct from v_row.property_id and v_property_id is not null then
      return jsonb_build_object('ok', false, 'message', 'Add photos to one property at a time.');
    end if;
    v_property_id := v_row.property_id;
    if public.photo_already_attached(v_row.property_id, v_row.file_name, v_row.byte_size) then
      return jsonb_build_object('ok', false, 'message',
        format('Upload %s is already in this property''s photos.', v_n));
    end if;

    v_file := public.stored_file('photo-staging', v_row.staged_path);
    if v_file is null then
      return jsonb_build_object('ok', false, 'message',
        format('Upload %s hasn''t arrived yet. Send the file to its upload_url first.', v_n));
    end if;
    if (v_file ->> 'size')::bigint is distinct from v_row.byte_size then
      return jsonb_build_object('ok', false, 'message', format(
        'Upload %s isn''t the size the request said, so it may be cut short or a different file. Ask for a new one with request_photo_upload, giving the exact size.', v_n));
    end if;
    v_rows := v_rows || v_row;
    v_photos := v_photos || jsonb_build_array(jsonb_build_object(
      'upload_id', v_row.id, 'version', v_file ->> 'version', 'expires_at', v_row.expires_at));
    v_words := v_words || jsonb_build_array(jsonb_build_object(
      'file_name', v_row.file_name, 'caption', v_row.caption));
  end loop;

  -- The page's rule (src/lib/properties.ts): a chosen cover that's still one of
  -- the property's photos, otherwise the newest photo. Held, so the choice can't
  -- change between the check and the write.
  select p.hero_image_path into v_hero from public.properties p where p.id = v_property_id for share;
  v_cover := not exists (
    select 1 from public.photos ph where ph.property_id = v_property_id and ph.storage_path = v_hero);

  if p_apply then
    -- Held to the end, so a delete under way waits, then finds them attached.
    perform 1 from storage.objects o
      where o.bucket_id = 'photos'
        and o.name in (select unnest(array[r.display_path, r.thumb_path]) from unnest(v_rows) r)
      order by o.name
        for update;
    foreach v_row in array v_rows loop
      if public.stored_file('photos', v_row.display_path) ->> 'type' is distinct from 'image/jpeg'
         or public.stored_file('photos', v_row.thumb_path) ->> 'type' is distinct from 'image/jpeg' then
        return jsonb_build_object('ok', false, 'message',
          'The site''s copies of these photos aren''t ready. Nothing was added. Try the same call again.');
      end if;
    end loop;
    v_n := 0;
    foreach v_row in array v_rows loop
      insert into public.photos (storage_path, caption, uploaded_by, property_id, source, created_at)
      -- The first one named is the newest, so it's the one that becomes the cover.
      values (v_row.display_path, v_row.caption, v_uid, v_property_id, 'agent',
              now() - v_n * interval '1 millisecond')
      returning id into v_photo_id;
      update public.agent_photo_uploads
         set status = 'attached', photo_id = v_photo_id where id = v_row.id;
      insert into public.revisions (entity_type, entity_id, changed_by, diff)
      values ('photo', v_photo_id, v_uid, jsonb_strip_nulls(jsonb_build_object(
        'property_id', jsonb_build_object('after', v_property_id),
        'caption', case when v_row.caption is not null
          then jsonb_build_object('after', v_row.caption) end)));
      v_done := v_done || jsonb_build_array(jsonb_build_object('upload_id', v_row.id, 'photo_id', v_photo_id));
      v_n := v_n + 1;
    end loop;
    v_photos := v_done;
  end if;

  return jsonb_build_object(
    'ok', true, 'property', public.property_ref(v_property_id), 'photos', v_photos,
    'becomes_cover', v_cover,
    'words', jsonb_build_object('photos', v_words));
end;
$$;
revoke all on function public.attach_photos(jsonb, boolean) from public, anon, authenticated;

-- Internal: a tool's name to its rules. 20261229000001's version, plus two that
-- only an agent reaches: save_change() doesn't list them.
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
    when 'request_photo_upload' then public.reserve_photos(p_args, p_apply)
    when 'attach_photos' then public.attach_photos(p_args, p_apply)
  end;
end;
$$;
revoke all on function public.run_change(text, jsonb, boolean) from public, anon, authenticated;

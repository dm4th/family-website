-- Family Trust Portal: access rules, applied evenly
--
-- 1. Active members only, on every member table and every storage bucket.
-- 2. Photo files follow the same rules as the photos table.
-- 3. Calendar links are read and reset through two owner-only functions, and
--    change when someone is deactivated.
-- 4. An invitation counts while the person who sent it could still send it.
-- 5. Availability and the access helpers answer signed-in, active callers.
--
-- The app that was live before this migration keeps working after it, so it can
-- be applied ahead of the deploy.
-- Verification: supabase/tests/access-rules.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. Active members only (same shape as PRD 26)
-- ============================================================================
create policy "intake_documents: active only" on public.intake_documents
  as restrictive for all to authenticated
  using ((select public.is_active())) with check ((select public.is_active()));

create policy "property_reminders: active only" on public.property_reminders
  as restrictive for all to authenticated
  using ((select public.is_active())) with check ((select public.is_active()));

-- One rule for every bucket, present and future. The `trust` and `personal`
-- buckets keep their own stricter restrictive policies as well.
create policy "all buckets: active only" on storage.objects
  as restrictive for all to authenticated
  using ((select public.is_active())) with check ((select public.is_active()));

drop policy if exists "photos bucket: active only" on storage.objects;

-- ============================================================================
-- 2. Photo files follow the photos table
--    Members read every photo and manage their own. Guests read the photos of a
--    property they hold a current grant on, and change nothing.
-- ============================================================================

-- SQL twin of thumbPathFor() in src/lib/photo-utils.ts: `ab/x.jpg` to
-- `ab/x_thumb.jpg`, or `_thumb` appended when the file name has no extension.
create or replace function public.photo_thumb_path(p_storage_path text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_storage_path ~ '[^/]\.[^./]*$'
      then regexp_replace(p_storage_path, '(\.[^./]*)$', '_thumb\1')
    else p_storage_path || '_thumb'
  end;
$$;

revoke all on function public.photo_thumb_path(text) from public, anon;
grant execute on function public.photo_thumb_path(text) to authenticated;

-- Is this object a photo, or a photo's thumbnail, of a property the caller
-- holds a current grant on? Starts from the caller's own grants, so it only
-- looks at those properties' photos.
create or replace function public.can_guest_read_photo_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.property_guests g
      join public.photos p on p.property_id = g.property_id
     where g.profile_id = (select auth.uid())
       and (g.expires_at is null or g.expires_at > now())
       and p_name in (p.storage_path, public.photo_thumb_path(p.storage_path))
  );
$$;

revoke all on function public.can_guest_read_photo_object(text) from public, anon;
grant execute on function public.can_guest_read_photo_object(text) to authenticated;

drop policy if exists "photos bucket: authenticated read" on storage.objects;
create policy "photos bucket: member read, guest read granted"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'photos'
    and (
      not (select public.is_guest())
      or public.can_guest_read_photo_object(name)
    )
  );

drop policy if exists "photos bucket: authenticated insert" on storage.objects;
create policy "photos bucket: member insert"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'photos'
    and (select auth.uid()) = owner
    and not (select public.is_guest())
  );

drop policy if exists "photos bucket: owner update" on storage.objects;
create policy "photos bucket: member owner update"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'photos'
    and (select auth.uid()) = owner
    and not (select public.is_guest())
  )
  with check (
    bucket_id = 'photos'
    and (select auth.uid()) = owner
    and not (select public.is_guest())
  );

drop policy if exists "photos bucket: owner, admin, or property admin delete"
  on storage.objects;
create policy "photos bucket: owner, admin, or property admin delete"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'photos'
    and not (select public.is_guest())
    and (
      (select auth.uid()) = owner
      or (select public.is_admin())
      or exists (
        select 1
          from public.photos p
         where p.storage_path = storage.objects.name
           and public.is_property_admin(p.property_id)
      )
    )
  );

-- The photos table and its files stay in step: guests are read-only on both.
drop policy if exists "photos: uploader or admin update" on public.photos;
create policy "photos: uploader or admin update"
  on public.photos for update
  to authenticated
  using (
    not (select public.is_guest())
    and ((select auth.uid()) = uploaded_by or (select public.is_admin()))
  )
  with check (
    not (select public.is_guest())
    and ((select auth.uid()) = uploaded_by or (select public.is_admin()))
  );

drop policy if exists "photos: uploader, admin, or property admin delete"
  on public.photos;
create policy "photos: uploader, admin, or property admin delete"
  on public.photos for delete
  to authenticated
  using (
    not (select public.is_guest())
    and (
      (select auth.uid()) = uploaded_by
      or (select public.is_admin())
      or public.is_property_admin(property_id)
    )
  );

-- The bucket takes what the uploader takes: MAX_PHOTO_BYTES and
-- ALLOWED_MIME_TYPES in src/lib/photo-utils.ts. Keep the two in step. Existing
-- files are unaffected.
update storage.buckets
   set file_size_limit = 26214400,  -- 25 MB
       allowed_mime_types = array[
         'image/jpeg', 'image/png', 'image/webp',
         'image/gif', 'image/heic', 'image/heif'
       ]
 where id = 'photos';

-- ============================================================================
-- 3. Calendar links
--    Your link is yours: read it, or replace it, from your own signed-in
--    browser session. An agent acting for you (a token with `client_id`)
--    does neither. The feeds themselves are unchanged, and so is every link.
-- ============================================================================
create or replace function public.my_calendar_token()
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_token uuid;
begin
  if v_uid is null or not public.is_active()
     or coalesce((select auth.jwt()) ->> 'client_id', '') <> '' then
    raise exception 'Calendar links are available from your own sign-in only'
      using errcode = '42501';
  end if;
  select ics_token into v_token from public.profiles where id = v_uid;
  return v_token;
end;
$$;

create or replace function public.reset_my_calendar_token()
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_token uuid;
begin
  if v_uid is null or not public.is_active()
     or coalesce((select auth.jwt()) ->> 'client_id', '') <> '' then
    raise exception 'Calendar links are available from your own sign-in only'
      using errcode = '42501';
  end if;
  update public.profiles
     set ics_token = gen_random_uuid()
   where id = v_uid
  returning ics_token into v_token;
  return v_token;
end;
$$;

revoke all on function public.my_calendar_token() from public, anon;
grant execute on function public.my_calendar_token() to authenticated;
revoke all on function public.reset_my_calendar_token() from public, anon;
grant execute on function public.reset_my_calendar_token() to authenticated;

-- Deactivating someone replaces their calendar link.
create or replace function public.rotate_calendar_token_on_deactivation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.ics_token := gen_random_uuid();
  return new;
end;
$$;

revoke all on function public.rotate_calendar_token_on_deactivation()
  from public, anon, authenticated;

create trigger profiles_rotate_calendar_token
  before update on public.profiles
  for each row
  when (old.deactivated_at is null and new.deactivated_at is not null)
  execute function public.rotate_calendar_token_on_deactivation();

-- ============================================================================
-- 4. Invitations
-- ============================================================================

-- As in 20261222000001, for members and admins.
drop policy if exists "invitations: revoke own or admin" on public.invitations;
create policy "invitations: revoke own or admin"
  on public.invitations for update
  to authenticated
  using (
    not (select public.is_guest())
    and ((select public.is_admin()) or invited_by = (select auth.uid()))
  )
  with check (
    not (select public.is_guest())
    and ((select public.is_admin()) or invited_by = (select auth.uid()))
    and (
      role <> 'admin'
      or (
        (select public.is_admin())
        and (status = 'revoked' or (select public.is_strong_session()))
      )
    )
  );

-- As in 20260701000002, plus the inviter: an invitation counts while the person
-- recorded as sending it is an active member or admin, and an admin invitation
-- while they are an active admin. An invitation with no recorded sender does
-- not count.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.invitations%rowtype;
  v_role text;
  v_full_name text;
  v_avatar_url text;
begin
  select i.*
    into v_invitation
    from public.invitations i
   where lower(i.email) = lower(new.email)
     and i.status = 'pending'
     and (i.expires_at is null or i.expires_at > now())
     and exists (
       select 1
         from public.profiles inviter
        where inviter.id = i.invited_by
          and inviter.deactivated_at is null
          and inviter.role in ('member', 'admin')
          and (i.role <> 'admin' or inviter.role = 'admin')
     )
   order by i.created_at desc
   limit 1;

  -- Invite-only gate (PRD 24). No valid invitation => reject the signup.
  if not found then
    raise exception 'This email address has not been invited to the family site.'
      using errcode = '42501'; -- insufficient_privilege
  end if;

  v_role := v_invitation.role;
  update public.invitations
     set status = 'accepted',
         accepted_at = now()
   where id = v_invitation.id;

  v_full_name :=
    coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name'
    );
  v_avatar_url := new.raw_user_meta_data ->> 'avatar_url';

  insert into public.profiles (id, email, full_name, avatar_url, role)
  values (new.id, new.email, v_full_name, v_avatar_url, v_role)
  on conflict (id) do nothing;

  -- Deferred guest grant: a guest invite carrying a property gets its read grant
  -- now that the profile exists.
  if v_invitation.role = 'guest'
     and v_invitation.grant_property_id is not null then
    insert into public.property_guests (property_id, profile_id, granted_by)
    values (v_invitation.grant_property_id, new.id, v_invitation.invited_by)
    on conflict (property_id, profile_id) do nothing;
  end if;

  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

-- Deactivating someone, or making them a guest, revokes the invitations they
-- have out. An admin who becomes a member keeps their member and guest
-- invitations; their admin invitations are revoked.
create or replace function public.revoke_invitations_on_access_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.invitations
     set status = 'revoked'
   where invited_by = new.id
     and status = 'pending'
     and (
       new.deactivated_at is not null
       or new.role = 'guest'
       or (new.role <> 'admin' and role = 'admin')
     );
  return null;
end;
$$;

revoke all on function public.revoke_invitations_on_access_change()
  from public, anon, authenticated;

create trigger profiles_revoke_invitations
  after update on public.profiles
  for each row
  when (
    (old.deactivated_at is null and new.deactivated_at is not null)
    or old.role is distinct from new.role
  )
  execute function public.revoke_invitations_on_access_change();

-- ============================================================================
-- 5. Availability and the access helpers
-- ============================================================================
create or replace function public.can_view_property(p_property_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_active()
     and (not public.is_guest() or public.is_property_guest(p_property_id));
$$;

create or replace function public.property_busy_ranges(p_property_id uuid)
returns table (start_date date, end_date date)
language sql
stable
security definer
set search_path = ''
as $$
  select b.start_date, b.end_date
    from public.bookings b
   where b.property_id = p_property_id
     and b.status = 'approved'
     and (select public.can_view_property(p_property_id))
   order by b.start_date;
$$;

-- Signed-in callers only. The project's default privileges name `anon`, so it
-- is revoked by name. ics_bookings_for_token() and ics_reminders_for_token()
-- stay open to `anon`: calendar apps call them with the link alone.
revoke all on function
  public.booking_touches_peak(uuid, date, date),
  public.can_read_trust_object(text),
  public.can_view_property(uuid),
  public.is_active(),
  public.is_admin(),
  public.is_guest(),
  public.is_property_admin(uuid),
  public.is_property_guest(uuid),
  public.is_trust_manager(),
  public.property_busy_ranges(uuid),
  public.revoke_user_sessions(uuid)
from public, anon;

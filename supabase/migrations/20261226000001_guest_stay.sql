-- Family Trust Portal: which stay a guest is on (PRD 43 s1c)
--
-- 1. A guest invitation can name a stay, and the grant made from it keeps it.
-- 2. A member can set or change the stay on a guest's existing access.
-- 3. A guest sees their stay's property, dates and status through my_stays(),
--    and nothing else about the booking.
--
-- The app that was live before this migration keeps working after it; the app
-- that follows needs it, so apply it ahead of the deploy, and after
-- 20261225000001. Verification: supabase/tests/prd43-s1c.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. The stay on an invitation
-- ============================================================================
alter table public.invitations
  add column if not exists grant_booking_id uuid
    references public.bookings(id) on delete set null;

-- As in 20261223000001, plus the stay.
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
    insert into public.property_guests (property_id, profile_id, granted_by, booking_id)
    values (
      v_invitation.grant_property_id,
      new.id,
      v_invitation.invited_by,
      -- Only a stay at that same property.
      (select b.id
         from public.bookings b
        where b.id = v_invitation.grant_booking_id
          and b.property_id = v_invitation.grant_property_id)
    )
    on conflict (property_id, profile_id) do nothing;
  end if;

  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

-- ============================================================================
-- 2. The stay on a guest's access. Members and admins set it, and only to a
--    stay at that property. Nothing else on the row can be updated.
-- ============================================================================
drop policy if exists "property_guests: members grant" on public.property_guests;
create policy "property_guests: members grant"
  on public.property_guests for insert
  to authenticated
  with check (
    not (select public.is_guest())
    and granted_by = (select auth.uid())
    and (
      booking_id is null
      or exists (
        select 1
          from public.bookings b
         where b.id = property_guests.booking_id
           and b.property_id = property_guests.property_id
      )
    )
  );

create policy "property_guests: members set the stay"
  on public.property_guests for update
  to authenticated
  using (not (select public.is_guest()))
  with check (
    not (select public.is_guest())
    and (
      booking_id is null
      or exists (
        select 1
          from public.bookings b
         where b.id = property_guests.booking_id
           and b.property_id = property_guests.property_id
      )
    )
  );

revoke update on public.property_guests from anon, authenticated;
grant update (booking_id) on public.property_guests to authenticated;

-- ============================================================================
-- 3. What a guest sees of a stay
-- ============================================================================

-- The caller's stays: those they requested, and the one each current grant of
-- theirs names. Property, dates and status only: a booking also holds the
-- host's name, notes and guest count, which aren't for guests (PRD 15).
create or replace function public.my_stays()
returns table (
  id uuid,
  property_id uuid,
  start_date date,
  end_date date,
  status text
)
language sql
stable
security definer
set search_path = ''
as $$
  select b.id, b.property_id, b.start_date, b.end_date, b.status::text
    from public.bookings b
   where (select public.is_active())
     and b.status in ('approved', 'pending')
     and (
       b.requested_by = (select auth.uid())
       or exists (
         select 1
           from public.property_guests g
          where g.booking_id = b.id
            and g.property_id = b.property_id
            and g.profile_id = (select auth.uid())
            and (g.expires_at is null or g.expires_at > now())
       )
     )
   order by b.start_date;
$$;

revoke all on function public.my_stays() from public, anon;
grant execute on function public.my_stays() to authenticated;

-- So a guest reads a booking's row only if they requested it themselves.
drop policy if exists "bookings: authenticated read" on public.bookings;
create policy "bookings: authenticated read"
  on public.bookings for select
  to authenticated
  using (
    not (select public.is_guest())
    or requested_by = (select auth.uid())
  );

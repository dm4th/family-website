-- Family Trust Portal: calendar links in their own table
--
-- Each person's calendar-link token moves, unchanged, from profiles to
-- calendar_links. Only the calendar functions read or write the table, so
-- every existing subscription keeps working.
--
-- Apply after 20261223000001_access_rules.sql, once the app that reads links
-- through my_calendar_token() is live.
-- Verification: supabase/tests/access-rules.sql

set search_path = public, extensions;

create table public.calendar_links (
  profile_id uuid primary key references public.profiles (id) on delete cascade,
  token uuid not null unique default gen_random_uuid(),
  updated_at timestamptz not null default now()
);

-- No policies and no grants: reached only through the functions below.
alter table public.calendar_links enable row level security;
revoke all on public.calendar_links from public, anon, authenticated, service_role;

-- Hold profiles still until this migration commits, so a link reset meanwhile
-- is carried over too.
do $$
begin
  lock table public.profiles in share row exclusive mode;
  insert into public.calendar_links (profile_id, token)
  select id, ics_token from public.profiles;
end;
$$;

-- As in 20261223000001, from the new table. Someone who joined since has no row
-- yet: the first read makes one.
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
  insert into public.calendar_links (profile_id) values (v_uid)
  on conflict (profile_id) do nothing;
  select token into v_token
    from public.calendar_links where profile_id = v_uid;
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
  insert into public.calendar_links (profile_id) values (v_uid)
  on conflict (profile_id) do update
     set token = gen_random_uuid(), updated_at = now()
  returning token into v_token;
  return v_token;
end;
$$;

create or replace function public.rotate_calendar_token_on_deactivation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.calendar_links
     set token = gen_random_uuid(), updated_at = now()
   where profile_id = new.id;
  return new;
end;
$$;

-- The two feeds, as in 20260702000001 and 20260730000002 apart from where the
-- link is looked up.
create or replace function public.ics_bookings_for_token(
  p_token uuid,
  p_scope text
)
returns table (
  id uuid,
  start_date date,
  end_date date,
  notes text,
  guest_count integer,
  property_name text,
  property_slug text,
  property_location text,
  guest_name text,
  guest_email text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member uuid;
  v_role text;
  v_deactivated boolean;
begin
  select pr.id, pr.role, (pr.deactivated_at is not null)
    into v_member, v_role, v_deactivated
  from public.calendar_links cl
  join public.profiles pr on pr.id = cl.profile_id
  where cl.token = p_token;

  if v_member is null then
    raise exception 'invalid ics token'
      using errcode = '28000';  -- invalid_authorization_specification
  end if;

  -- Deactivation lockout for EVERY role: a removed person's leaked feed URL
  -- must stop working. Route maps 28000 → 401.
  if v_deactivated then
    raise exception 'ics token belongs to a deactivated member'
      using errcode = '28000';
  end if;

  return query
    select
      b.id,
      b.start_date,
      b.end_date,
      b.notes,
      b.guest_count,
      p.name,
      p.slug,
      p.location,
      rq.full_name,
      rq.email
    from public.bookings b
    join public.properties p on p.id = b.property_id
    join public.profiles rq on rq.id = b.requested_by
    where b.status = 'approved'
      and (
        -- Guest: only ever their OWN bookings, at ANY scope. Collapsing every
        -- scope to own rows means a guest can never see another member's
        -- identity (guest_name/guest_email) or a property they weren't granted.
        (v_role = 'guest' and b.requested_by = v_member)
        -- Member/admin: unchanged — full scope resolution as before.
        or (
          v_role <> 'guest'
          and (
            (p_scope = 'me' and b.requested_by = v_member)
            or (p_scope = 'all')
            or (p_scope not in ('me', 'all') and p.slug = p_scope)
          )
        )
      )
    order by b.start_date;
end;
$$;

create or replace function public.ics_reminders_for_token(
  p_token uuid,
  p_scope text
)
returns table (
  id uuid,
  title text,
  notes text,
  due_date date,
  recurrence text,
  property_name text,
  property_slug text,
  property_location text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member uuid;
  v_role text;
  v_deactivated boolean;
begin
  select pr.id, pr.role, (pr.deactivated_at is not null)
    into v_member, v_role, v_deactivated
  from public.calendar_links cl
  join public.profiles pr on pr.id = cl.profile_id
  where cl.token = p_token;

  if v_member is null then
    raise exception 'invalid ics token'
      using errcode = '28000';  -- invalid_authorization_specification
  end if;

  if v_deactivated then
    raise exception 'ics token belongs to a deactivated member'
      using errcode = '28000';
  end if;

  -- Guests see no reminders at any scope. Returning here (rather than filtering)
  -- makes that unconditional and impossible to weaken by editing the where
  -- clause below.
  if v_role = 'guest' then
    return;
  end if;

  return query
    select
      r.id,
      r.title,
      r.notes,
      r.due_date,
      r.recurrence,
      p.name,
      p.slug,
      p.location
    from public.property_reminders r
    join public.properties p on p.id = r.property_id
    where
      -- 'me' is a personal *booking* feed; reminders belong to a property, not
      -- to a person, so that scope carries none. 'all' and a property slug do.
      (p_scope = 'all')
      or (p_scope not in ('me', 'all') and p.slug = p_scope)
    order by r.due_date;
end;
$$;

alter table public.profiles drop column ics_token;

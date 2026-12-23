-- Access rules: run as postgres on a database that has had
-- 20261223000001_access_rules.sql applied.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/access-rules.sql
--
-- Everything happens in ONE transaction that ends in ROLLBACK, so it leaves
-- nothing behind. It checks itself: every line should start with "ok", and the
-- last line counts failures. Run it on a scratch database.
--
-- Who's who: 1 member, 2 admin, 3 guest with a grant on Property One, 4 guest
-- with no grant, 5 guest whose grant has expired, 6 deactivated member,
-- 7 deactivated guest, 8 guest who used to be a member, 9 member who is property
-- admin of Property One, 10 member who sends invitations, 11 admin who does.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.uid(n int) returns uuid language sql immutable as
  $$ select ('ac000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid $$;

-- ---------------------------------------------------------------- fixtures
set local session_replication_role = replica;  -- no triggers for fixtures
insert into auth.users (id, email)
select pg_temp.uid(n), 'ac-' || n || '@test.local' from generate_series(1, 11) n;
insert into public.profiles (id, email, full_name, role, deactivated_at)
select pg_temp.uid(n), 'ac-' || n || '@test.local', 'Person ' || n, role,
       case when n in (6, 7) then now() end
  from (values (1, 'member'), (2, 'admin'), (3, 'guest'), (4, 'guest'),
               (5, 'guest'), (6, 'member'), (7, 'guest'), (8, 'guest'),
               (9, 'member'), (10, 'member'), (11, 'admin')) v(n, role)
on conflict (id) do update
   set role = excluded.role, deactivated_at = excluded.deactivated_at;

\set P1 'ac100000-0000-0000-0000-000000000001'
\set P2 'ac100000-0000-0000-0000-000000000002'
insert into public.properties (id, slug, name) values
  (:'P1', 'ac-one', 'Property One'), (:'P2', 'ac-two', 'Property Two');
insert into public.property_guests (property_id, profile_id, expires_at) values
  (:'P1', pg_temp.uid(3), now() + interval '1 day'),
  (:'P1', pg_temp.uid(5), now() - interval '1 minute'),
  (:'P1', pg_temp.uid(7), null),
  (:'P1', pg_temp.uid(8), null);
insert into public.property_admins (property_id, profile_id) values
  (:'P1', pg_temp.uid(9));
insert into public.bookings (property_id, requested_by, start_date, end_date, status, guest_count)
values (:'P1', pg_temp.uid(1), current_date + 10, current_date + 12, 'approved', 2);
insert into public.property_reminders (property_id, title, due_date)
values (:'P1', 'Reminder', current_date + 5);
insert into public.intake_documents (property_id, storage_path, content_type, byte_size, intent, uploaded_by)
values (:'P1', 'ac/bill.pdf', 'application/pdf', 1, 'contact', pg_temp.uid(1));

-- one.jpg, noext and own.jpg belong to Property One, two.jpg to Property Two,
-- family.jpg to no property; loose.jpg has no photos row at all.
insert into public.photos (storage_path, uploaded_by, property_id) values
  ('ac/one.jpg', pg_temp.uid(1), :'P1'),
  ('ac/noext', pg_temp.uid(1), :'P1'),
  ('ac/own.jpg', pg_temp.uid(8), :'P1'),
  ('ac/two.jpg', pg_temp.uid(1), :'P2'),
  ('ac/family.jpg', pg_temp.uid(1), null);
insert into storage.objects (bucket_id, name, owner)
select 'photos', n, case when n like 'ac/own%' then pg_temp.uid(8) else pg_temp.uid(1) end
  from unnest(array['ac/one.jpg', 'ac/one_thumb.jpg', 'ac/noext', 'ac/noext_thumb',
                    'ac/own.jpg', 'ac/two.jpg', 'ac/two_thumb.jpg',
                    'ac/family.jpg', 'ac/family_thumb.jpg', 'ac/loose.jpg']) n;
insert into storage.objects (bucket_id, name, owner)
values ('intake', 'ac/bill.pdf', pg_temp.uid(1));
insert into storage.buckets (id, name) values ('ac-later', 'ac-later');
insert into storage.objects (bucket_id, name, owner) values ('ac-later', 'ac/x', pg_temp.uid(1));
set local session_replication_role = origin;
-- A bucket added later, with an open policy of its own.
create policy "ac: later bucket" on storage.objects for all to authenticated
  using (bucket_id = 'ac-later') with check (bucket_id = 'ac-later');
-- Let the suite delete storage rows with SQL; the Storage API is what does it
-- for real.
set local storage.allow_delete_query = 'true';

-- ---------------------------------------------------------------- harness
create temp table results (n serial, ok boolean, label text) on commit drop;
grant all on results to authenticated, anon;
grant usage on sequence results_n_seq to authenticated, anon;
create temp table tokens (name text primary key, token uuid) on commit drop;
grant all on tokens to authenticated, anon;

-- Become person p_n with an email-link, authenticator or agent session.
create function pg_temp.be(p_n int, p_kind text default 'email') returns void
language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', (
    jsonb_build_object(
      'sub', pg_temp.uid(p_n), 'role', 'authenticated',
      'iat', extract(epoch from now())::bigint + 60,
      'aal', case when p_kind = 'email' then 'aal1' else 'aal2' end,
      'amr', jsonb_build_array(jsonb_build_object(
        'method', case when p_kind = 'email' then 'magiclink' else 'totp' end,
        'timestamp', extract(epoch from now())::bigint + 60)))
    || case when p_kind = 'agent'
            then jsonb_build_object('client_id', 'some-agent') else '{}'::jsonb end
  )::text, true);
end $$;
create function pg_temp.be_nobody() returns void language plpgsql as $$
begin
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
end $$;

create function pg_temp.t(p_label text, p_ok boolean) returns void
language sql as $$ insert into results (ok, label) values (coalesce(p_ok, false), p_label) $$;

-- Expect a statement to be refused outright.
create function pg_temp.refused(p_label text, p_sql text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
    raise exception using errcode = 'ZZ001';  -- it worked: undo it, and fail
  exception
    when sqlstate 'ZZ001' then perform pg_temp.t(p_label, false);
    when insufficient_privilege or invalid_authorization_specification then
      perform pg_temp.t(p_label, true);
    when others then
      perform pg_temp.t(p_label || ' [unexpected ' || sqlstate || ' ' || sqlerrm || ']', false);
  end;
end $$;

-- Expect a statement to touch exactly p_n rows. The effect is kept.
create function pg_temp.touches(p_label text, p_n int, p_sql text) returns void
language plpgsql as $$
declare v int;
begin
  execute p_sql;
  get diagnostics v = row_count;
  perform pg_temp.t(p_label || case when v = p_n then '' else ' [' || v || ' rows]' end, v = p_n);
exception when others then
  perform pg_temp.t(p_label || ' [' || sqlstate || ' ' || sqlerrm || ']', false);
end $$;

-- Expect a query to return this text.
create function pg_temp.says(p_label text, p_want text, p_sql text) returns void
language plpgsql as $$
declare v text;
begin
  execute p_sql into v;
  perform pg_temp.t(p_label || case when v is not distinct from p_want then ''
                                    else ' [' || coalesce(v, 'null') || ']' end,
                    v is not distinct from p_want);
exception when others then
  perform pg_temp.t(p_label || ' [' || sqlstate || ' ' || sqlerrm || ']', false);
end $$;

-- The suite's photo files the caller can read.
create function pg_temp.files() returns text language sql as $$
  select coalesce(string_agg(substr(name, 4), ' ' order by name collate "C"), 'none')
    from storage.objects where bucket_id = 'photos' and name like 'ac/%'
$$;
create function pg_temp.put(p_name text, p_n int, p_bucket text default 'photos') returns text
language sql as $$
  select format('insert into storage.objects (bucket_id, name, owner) values (%L, %L, %L)',
                p_bucket, p_name, pg_temp.uid(p_n))
$$;
create function pg_temp.invite(p_email text, p_role text, p_by int, p_property uuid default null) returns text
language sql as $$
  select format('insert into public.invitations (email, role, invited_by, token, expires_at, grant_property_id)
                 values (%L, %L, %L, %L, now() + interval ''30 days'', %L)',
                p_email, p_role, pg_temp.uid(p_by), gen_random_uuid(), p_property)
$$;
-- Sign up with this address, as Auth does: the role given, or 'refused'.
create function pg_temp.signup(p_email text) returns text language plpgsql as $$
declare v_id uuid := gen_random_uuid(); v_role text;
begin
  insert into auth.users (id, email) values (v_id, p_email);
  select role into v_role from public.profiles where id = v_id;
  return coalesce(v_role, 'no profile');
exception when insufficient_privilege then return 'refused';
end $$;
create function pg_temp.feed(p_name text, p_scope text default 'all') returns text
language sql as $$
  select format('select count(*)::text from public.ics_bookings_for_token(%L, %L)
                  where property_slug like ''ac-%%''',
                (select token from tokens where name = p_name), p_scope)
$$;

\o /dev/null

-- ------------------------------------------------ 1. active members only
select pg_temp.be(1);
select pg_temp.says('member reads intake records', '1',
  $$select count(*) from public.intake_documents where storage_path like 'ac/%'$$);
select pg_temp.says('member reads reminders', '1',
  $$select count(*) from public.property_reminders where title = 'Reminder'$$);
select pg_temp.touches('member edits a reminder', 1,
  $$update public.property_reminders set notes = 'x' where title = 'Reminder'$$);
select pg_temp.says('member reads intake files', '1',
  $$select count(*) from storage.objects where bucket_id = 'intake' and name like 'ac/%'$$);
select pg_temp.says('member reads a later bucket', '1',
  $$select count(*) from storage.objects where bucket_id = 'ac-later'$$);

select pg_temp.be(6);
select pg_temp.says('deactivated member: no intake records', '0', 'select count(*) from public.intake_documents');
select pg_temp.says('deactivated member: no reminders', '0', 'select count(*) from public.property_reminders');
select pg_temp.says('deactivated member: no files in any bucket', '0', 'select count(*) from storage.objects');
select pg_temp.refused('deactivated member: cannot add a reminder',
  format('insert into public.property_reminders (property_id, title, due_date) values (%L, ''n'', current_date)', :'P1'));
select pg_temp.refused('deactivated member: cannot add an intake record',
  format('insert into public.intake_documents (property_id, storage_path, content_type, byte_size, intent, uploaded_by)
          values (%L, ''ac/n'', ''x'', 1, ''contact'', %L)', :'P1', pg_temp.uid(6)));
select pg_temp.refused('deactivated member: cannot add a photo file', pg_temp.put('ac/n6.jpg', 6));
select pg_temp.refused('deactivated member: cannot add an intake file', pg_temp.put('ac/n6.pdf', 6, 'intake'));
select pg_temp.refused('deactivated member: cannot add to a later bucket', pg_temp.put('ac/n6', 6, 'ac-later'));
select pg_temp.be(7);
select pg_temp.says('deactivated guest: no files in any bucket', '0', 'select count(*) from storage.objects');

-- ------------------------------------------------ 2. photo files
select pg_temp.be(1);
select pg_temp.says('member reads every photo file',
  'family.jpg family_thumb.jpg loose.jpg noext noext_thumb one.jpg one_thumb.jpg own.jpg two.jpg two_thumb.jpg',
  'select pg_temp.files()');
select pg_temp.touches('member uploads a photo', 1, pg_temp.put('ac/new.jpg', 1));
select pg_temp.touches('member uploads its thumbnail', 1, pg_temp.put('ac/new_thumb.jpg', 1));
select pg_temp.touches('member records the photo', 1,
  format('insert into public.photos (storage_path, uploaded_by, property_id) values (''ac/new.jpg'', %L, %L)', pg_temp.uid(1), :'P1'));
select pg_temp.touches('member captions their photo', 1,
  $$update public.photos set caption = 'x' where storage_path = 'ac/new.jpg'$$);
select pg_temp.refused('member cannot upload as someone else', pg_temp.put('ac/n1.jpg', 2));

select pg_temp.be(3);
select pg_temp.says('guest with a grant: that property''s photos and thumbnails only',
  'new.jpg new_thumb.jpg noext noext_thumb one.jpg one_thumb.jpg own.jpg', 'select pg_temp.files()');
select pg_temp.says('guest with a grant: the files match the photo rows they see', '0',
  $$select count(*) from public.photos p where storage_path like 'ac/%'
      and not exists (select 1 from storage.objects o where o.bucket_id = 'photos' and o.name = p.storage_path)$$);
select pg_temp.says('guest: no intake files', '0', $$select count(*) from storage.objects where bucket_id = 'intake'$$);
select pg_temp.refused('guest cannot upload a photo file', pg_temp.put('ac/n3.jpg', 3));

select pg_temp.be(8);
select pg_temp.touches('guest who was a member: cannot change a file they uploaded', 0,
  $$update storage.objects set metadata = '{}' where bucket_id = 'photos' and name = 'ac/own.jpg'$$);
select pg_temp.touches('guest who was a member: cannot delete a file they uploaded', 0,
  $$delete from storage.objects where bucket_id = 'photos' and name = 'ac/own.jpg'$$);
select pg_temp.touches('guest who was a member: cannot change a photo they uploaded', 0,
  $$update public.photos set storage_path = 'ac/two.jpg' where storage_path = 'ac/own.jpg'$$);
select pg_temp.touches('guest who was a member: cannot delete a photo they uploaded', 0,
  $$delete from public.photos where storage_path = 'ac/own.jpg'$$);
select pg_temp.says('guest who was a member: still reads only the granted property',
  'new.jpg new_thumb.jpg noext noext_thumb one.jpg one_thumb.jpg own.jpg', 'select pg_temp.files()');

select pg_temp.be(4);
select pg_temp.says('guest without a grant: no photo files', 'none', 'select pg_temp.files()');
select pg_temp.refused('guest without a grant: cannot upload a photo file', pg_temp.put('ac/n4.jpg', 4));
select pg_temp.be(5);
select pg_temp.says('guest whose grant expired: no photo files', 'none', 'select pg_temp.files()');

select pg_temp.be(1);
select pg_temp.touches('member deletes their photo files', 2,
  $$delete from storage.objects where bucket_id = 'photos' and name in ('ac/new.jpg', 'ac/new_thumb.jpg')$$);
select pg_temp.touches('member deletes their photo', 1, $$delete from public.photos where storage_path = 'ac/new.jpg'$$);
select pg_temp.touches('member cannot delete another person''s photo file', 0,
  $$delete from storage.objects where bucket_id = 'photos' and name = 'ac/own.jpg'$$);
select pg_temp.be(9);
select pg_temp.touches('property admin deletes a photo file of their property', 1,
  $$delete from storage.objects where bucket_id = 'photos' and name = 'ac/own.jpg'$$);
select pg_temp.touches('property admin deletes that photo', 1, $$delete from public.photos where storage_path = 'ac/own.jpg'$$);
select pg_temp.touches('property admin cannot delete another property''s', 0,
  $$delete from storage.objects where bucket_id = 'photos' and name = 'ac/two.jpg'$$);
select pg_temp.be(2);
select pg_temp.touches('admin deletes any photo file', 1,
  $$delete from storage.objects where bucket_id = 'photos' and name = 'ac/two.jpg'$$);

reset role;
select pg_temp.says('the bucket takes 25 MB images only',
  'private 26214400 image/gif,image/heic,image/heif,image/jpeg,image/png,image/webp',
  $$select case when public then 'public' else 'private' end || ' ' || file_size_limit || ' ' ||
           (select string_agg(m, ',' order by m) from unnest(allowed_mime_types) m)
      from storage.buckets where id = 'photos'$$);
-- The same cases as thumbPathFor() in src/lib/photo-utils.ts.
select pg_temp.says('thumbnail names match the app''s', 'true', $$
  select bool_and(public.photo_thumb_path(a) = b) from (values
    ('ab/x.jpg', 'ab/x_thumb.jpg'), ('google/ab/x.jpg', 'google/ab/x_thumb.jpg'),
    ('ab/x', 'ab/x_thumb'), ('x.jpg', 'x_thumb.jpg'), ('ab/.jpg', 'ab/.jpg_thumb'),
    ('.jpg', '.jpg_thumb'), ('a.b/x', 'a.b/x_thumb'), ('ab/x.y.png', 'ab/x.y_thumb.png'),
    ('ab/x.', 'ab/x_thumb.')) v(a, b)$$);

-- ------------------------------------------------ 3. calendar links
select pg_temp.be(1);
select pg_temp.touches('member reads their calendar link', 1,
  $$insert into tokens select 'first', public.my_calendar_token()$$);
select pg_temp.says('reading it again gives the same link', 'true',
  $$select (public.my_calendar_token() = token)::text from tokens where name = 'first'$$);
select pg_temp.be(10);
select pg_temp.touches('another member reads theirs', 1,
  $$insert into tokens select 'ten', public.my_calendar_token()$$);
select pg_temp.says('every member''s link is their own', '2', 'select count(distinct token) from tokens');
select pg_temp.be(1, 'agent');
select pg_temp.refused('an agent cannot read the link', 'select public.my_calendar_token()');
select pg_temp.refused('an agent cannot reset the link', 'select public.reset_my_calendar_token()');
select pg_temp.be(6);
select pg_temp.refused('deactivated member cannot read a link', 'select public.my_calendar_token()');
select pg_temp.refused('deactivated member cannot reset a link', 'select public.reset_my_calendar_token()');
select pg_temp.be_nobody();
select pg_temp.refused('signed out: cannot read a link', 'select public.my_calendar_token()');
select pg_temp.refused('signed out: cannot reset a link', 'select public.reset_my_calendar_token()');
select pg_temp.says('a calendar app reads the bookings feed', '1', pg_temp.feed('first'));
select pg_temp.says('a calendar app reads one property''s feed', '1', pg_temp.feed('first', 'ac-one'));
select pg_temp.says('a calendar app reads the reminders feed', '1',
  format('select count(*) from public.ics_reminders_for_token(%L, ''all'') where title = ''Reminder''',
         (select token from tokens where name = 'first')));
select pg_temp.refused('an unknown link is refused',
  $$select * from public.ics_bookings_for_token(gen_random_uuid(), 'all')$$);
select pg_temp.be(1);
select pg_temp.touches('member resets their link', 1,
  $$insert into tokens select 'second', public.reset_my_calendar_token()$$);
select pg_temp.says('the new link is what they now read', 'true',
  $$select (public.my_calendar_token() = token)::text from tokens where name = 'second'$$);
select pg_temp.be_nobody();
select pg_temp.refused('the old link stops working', pg_temp.feed('first'));
select pg_temp.says('the new link works', '1', pg_temp.feed('second'));
select pg_temp.says('nobody else''s link changed', '1', pg_temp.feed('ten'));

-- After 20261223000002 the links live in a table only the functions use.
reset role;
select to_regclass('public.calendar_links') is not null as links_table \gset
\if :links_table
select pg_temp.says('links are kept in calendar_links alone', '0', $$
  select count(*) from information_schema.columns
   where table_schema = 'public' and table_name = 'profiles' and column_name = 'ics_token'$$);
select pg_temp.be(1);
select pg_temp.refused('member cannot read the links table', 'select * from public.calendar_links');
select pg_temp.refused('member cannot change the links table', 'update public.calendar_links set token = gen_random_uuid()');
select pg_temp.be(2, 'totp');
select pg_temp.refused('admin cannot read the links table', 'select * from public.calendar_links');
select pg_temp.be(3);
select pg_temp.refused('guest cannot read the links table', 'select * from public.calendar_links');
select pg_temp.be(1, 'agent');
select pg_temp.refused('an agent cannot read the links table', 'select * from public.calendar_links');
select pg_temp.be_nobody();
select pg_temp.refused('signed out: cannot read the links table', 'select * from public.calendar_links');
\endif

-- ------------------------------------------------ 4. invitations
select pg_temp.be(10);
select pg_temp.touches('member invites a member', 1, pg_temp.invite('ac-m@test.local', 'member', 10));
select pg_temp.touches('member invites a guest', 1, pg_temp.invite('ac-g@test.local', 'guest', 10, :'P1'));
select pg_temp.touches('member invites two more', 1, pg_temp.invite('ac-m2@test.local', 'member', 10));
select pg_temp.touches('member invites two more', 1, pg_temp.invite('ac-m3@test.local', 'member', 10));
select pg_temp.touches('member revokes one of theirs', 1,
  $$update public.invitations set status = 'revoked' where email = 'ac-m3@test.local'$$);
select pg_temp.refused('member cannot invite an admin', pg_temp.invite('ac-n@test.local', 'admin', 10));
select pg_temp.be(11);
select pg_temp.refused('admin needs a strong session to invite an admin', pg_temp.invite('ac-a@test.local', 'admin', 11));
select pg_temp.be(11, 'totp');
select pg_temp.touches('admin invites an admin from a strong session', 1, pg_temp.invite('ac-a@test.local', 'admin', 11));
select pg_temp.touches('and another', 1, pg_temp.invite('ac-a2@test.local', 'admin', 11));
select pg_temp.touches('and another', 1, pg_temp.invite('ac-a3@test.local', 'admin', 11));
select pg_temp.touches('and a member', 1, pg_temp.invite('ac-a4@test.local', 'member', 11));
select pg_temp.be(2);
select pg_temp.touches('any admin revokes an admin invitation from an ordinary session', 1,
  $$update public.invitations set status = 'revoked' where email = 'ac-a3@test.local'$$);
reset role;
select pg_temp.says('accepting a member invitation', 'member', $$select pg_temp.signup('AC-M@test.local')$$);
select pg_temp.says('accepting a guest invitation', 'guest', $$select pg_temp.signup('ac-g@test.local')$$);
select pg_temp.says('the guest has their property', '1', format(
  $$select count(*) from public.property_guests g join public.profiles p on p.id = g.profile_id
     where p.email = 'ac-g@test.local' and g.property_id = %L$$, :'P1'));
select pg_temp.says('accepting an admin invitation', 'admin', $$select pg_temp.signup('ac-a@test.local')$$);
select pg_temp.says('both show as accepted', '2',
  $$select count(*) from public.invitations where email in ('ac-m@test.local', 'ac-a@test.local') and status = 'accepted'$$);
select pg_temp.says('no invitation: refused', 'refused', $$select pg_temp.signup('ac-none@test.local')$$);
select pg_temp.says('a revoked invitation: refused', 'refused', $$select pg_temp.signup('ac-m3@test.local')$$);

-- Invitations whose sender could no longer send them, placed directly.
set local session_replication_role = replica;
insert into public.invitations (email, role, invited_by, token) values
  ('ac-s1@test.local', 'admin',  pg_temp.uid(6),  'ac-s1'),
  ('ac-s2@test.local', 'member', pg_temp.uid(6),  'ac-s2'),
  ('ac-s3@test.local', 'member', pg_temp.uid(4),  'ac-s3'),
  ('ac-s4@test.local', 'admin',  pg_temp.uid(10), 'ac-s4'),
  ('ac-s5@test.local', 'member', null,            'ac-s5');
set local session_replication_role = origin;
select pg_temp.says('sender deactivated, admin invitation: refused', 'refused', $$select pg_temp.signup('ac-s1@test.local')$$);
select pg_temp.says('sender deactivated, member invitation: refused', 'refused', $$select pg_temp.signup('ac-s2@test.local')$$);
select pg_temp.says('sender is a guest: refused', 'refused', $$select pg_temp.signup('ac-s3@test.local')$$);
select pg_temp.says('admin invitation, sender not an admin: refused', 'refused', $$select pg_temp.signup('ac-s4@test.local')$$);
select pg_temp.says('no sender recorded: refused', 'refused', $$select pg_temp.signup('ac-s5@test.local')$$);
-- The one-pending-per-address index is set aside to put two on one address.
drop index public.invitations_one_pending_per_email;
insert into public.invitations (email, role, invited_by, token, created_at) values
  ('ac-two@test.local', 'member', pg_temp.uid(1), 'ac-t1', now() - interval '2 days'),
  ('ac-two@test.local', 'admin',  pg_temp.uid(6), 'ac-t2', now() - interval '1 day');
select pg_temp.says('an older valid invitation still counts', 'member', $$select pg_temp.signup('ac-two@test.local')$$);

select pg_temp.be(4);
select pg_temp.touches('guest cannot edit an invitation they sent', 0,
  $$update public.invitations set email = 'ac-else@test.local' where token = 'ac-s3'$$);
select pg_temp.touches('guest cannot revoke one either', 0,
  $$update public.invitations set status = 'revoked' where token = 'ac-s3'$$);
select pg_temp.refused('guest cannot invite', pg_temp.invite('ac-n@test.local', 'member', 4));

-- What a change of access does to the invitations someone has out.
select pg_temp.be(2, 'totp');
select pg_temp.touches('an admin becomes a member', 1,
  format('update public.profiles set role = ''member'' where id = %L', pg_temp.uid(11)));
select pg_temp.says('their admin invitation is revoked, their member one stays', 'ac-a2:revoked ac-a4:pending',
  $$select string_agg(split_part(email, '@', 1) || ':' || status, ' ' order by email)
      from public.invitations where email in ('ac-a2@test.local', 'ac-a4@test.local')$$);
select pg_temp.touches('that member becomes a guest', 1,
  format('update public.profiles set role = ''guest'' where id = %L', pg_temp.uid(11)));
select pg_temp.says('and now has none out', '0',
  format('select count(*) from public.invitations where status = ''pending'' and invited_by = %L', pg_temp.uid(11)));
select pg_temp.touches('admin edits a member''s name', 1,
  format('update public.profiles set full_name = ''Ten'' where id = %L', pg_temp.uid(10)));
select pg_temp.says('which leaves their invitations alone', 'pending',
  $$select status from public.invitations where email = 'ac-m2@test.local'$$);
select pg_temp.touches('admin deactivates a member', 1,
  format('update public.profiles set deactivated_at = now() where id = %L', pg_temp.uid(10)));
select pg_temp.says('and they have none out', '0',
  format('select count(*) from public.invitations where status = ''pending'' and invited_by = %L', pg_temp.uid(10)));
select pg_temp.be_nobody();
select pg_temp.refused('their calendar link stops', pg_temp.feed('ten'));
select pg_temp.be(2);
select pg_temp.touches('admin reactivates them', 1,
  format('update public.profiles set deactivated_at = null where id = %L', pg_temp.uid(10)));
select pg_temp.be_nobody();
select pg_temp.refused('the old calendar link stays off', pg_temp.feed('ten'));
select pg_temp.be(10);
select pg_temp.touches('they get a new one', 1, $$insert into tokens select 'ten-new', public.my_calendar_token()$$);
select pg_temp.be_nobody();
select pg_temp.says('which works', '1', pg_temp.feed('ten-new'));

-- ------------------------------------------------ 5. availability and helpers
create function pg_temp.busy(p uuid) returns text language sql as $$
  select format('select count(*) from public.property_busy_ranges(%L)', p) $$;
create function pg_temp.view(p uuid) returns text language sql as $$
  select format('select public.can_view_property(%L)::text', p) $$;
select pg_temp.be(1);
select pg_temp.says('member sees booked dates', '1', pg_temp.busy(:'P1'));
select pg_temp.says('member can view any property', 'true', pg_temp.view(:'P2'));
select pg_temp.be(3);
select pg_temp.says('guest sees booked dates of their property', '1', pg_temp.busy(:'P1'));
select pg_temp.says('guest can view their property', 'true', pg_temp.view(:'P1'));
select pg_temp.says('guest cannot view another', 'false', pg_temp.view(:'P2'));
select pg_temp.be(4);
select pg_temp.says('guest without a grant: no booked dates', '0', pg_temp.busy(:'P1'));
select pg_temp.be(5);
select pg_temp.says('guest whose grant expired: no booked dates', '0', pg_temp.busy(:'P1'));
select pg_temp.be(6);
select pg_temp.says('deactivated member: no booked dates', '0', pg_temp.busy(:'P1'));
select pg_temp.says('deactivated member: can view no property', 'false', pg_temp.view(:'P1'));
select pg_temp.be(7);
select pg_temp.says('deactivated guest: no booked dates', '0', pg_temp.busy(:'P1'));
select pg_temp.be_nobody();
select pg_temp.refused('signed out: no booked dates', pg_temp.busy(:'P1'));
select pg_temp.refused('signed out: cannot ask about a property', pg_temp.view(:'P1'));

reset role;
select pg_temp.says('signed out: the access helpers are closed', null, $$
  select string_agg(f, ', ') from unnest(array[
    'booking_touches_peak(uuid,date,date)', 'can_read_trust_object(text)',
    'can_view_property(uuid)', 'is_active()', 'is_admin()', 'is_guest()',
    'is_property_admin(uuid)', 'is_property_guest(uuid)', 'is_trust_manager()',
    'property_busy_ranges(uuid)', 'revoke_user_sessions(uuid)']) f
   where has_function_privilege('anon', ('public.' || f)::regprocedure, 'execute')$$);
select pg_temp.says('signed in: they all still answer', null, $$
  select string_agg(f, ', ') from unnest(array[
    'can_read_trust_object(text)', 'can_view_property(uuid)', 'is_active()',
    'is_admin()', 'is_guest()', 'is_property_admin(uuid)', 'is_property_guest(uuid)',
    'is_trust_manager()', 'property_busy_ranges(uuid)', 'revoke_user_sessions(uuid)']) f
   where not has_function_privilege('authenticated', ('public.' || f)::regprocedure, 'execute')$$);
select pg_temp.says('the two calendar feeds stay open to calendar apps', 'true', $$
  select (has_function_privilege('anon', 'public.ics_bookings_for_token(uuid,text)', 'execute')
      and has_function_privilege('anon', 'public.ics_reminders_for_token(uuid,text)', 'execute'))::text$$);

\o
select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

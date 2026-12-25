-- PRD 43 s1c: which stay a guest is on. Run as postgres on a SCRATCH database
-- with every migration applied:
--
--   supabase/tests/scratch-db.sh s1c
--   psql -d s1c -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s1c.sql
--
-- One transaction, rolled back. Who's who: prd43-s1b-fixtures.sql.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
grant all on results to authenticated, anon;
grant usage on sequence results_n_seq to authenticated, anon;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql as
  $$ insert into results (ok, label) values (coalesce(p_ok, false), p_label) $$;

-- Become person p_n: 'browser', 'agent', or an agent whose token is off in one
-- way. Browser tokens name their session, as Auth's do.
create function pg_temp.be(p_n int, p_kind text) returns void language plpgsql as $$
declare c jsonb := jsonb_build_object('sub', pg_temp.id('1', p_n), 'role', 'authenticated');
begin
  if p_kind = 'browser' then
    c := c || jsonb_build_object('session_id', pg_temp.id('c', p_n));
  else
    c := c || jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1));
  end if;
  c := case p_kind
    when 'gone' then c || jsonb_build_object('session_id', pg_temp.id('b', 999))
    when 'other client' then c || jsonb_build_object('client_id', pg_temp.id('e', 2))
    when 'other member''s session' then c || jsonb_build_object('session_id', pg_temp.id('b', 2))
    when 'browser session' then c || jsonb_build_object('session_id', pg_temp.id('c', p_n))
    when 'no session' then c - 'session_id'
    when 'malformed' then c || '{"client_id": "some-agent"}'
    else c end;
  perform set_config('request.jwt.claims', c::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
end $$;

-- Run a statement as the current caller: rows changed, or -1 if refused.
create function pg_temp.try(p_sql text) returns int language plpgsql as $$
declare n int;
begin
  execute p_sql; get diagnostics n = row_count; return n;
exception when insufficient_privilege then return -1;
end $$;
create function pg_temp.stays() returns int[] language sql as
  $$ select coalesce(array_agg(right(id::text, 1)::int order by id), '{}') from public.my_stays() $$;

-- ------------------------------------------------------- Invitations
do $$
declare v_booking uuid;
begin
  perform pg_temp.be(1, 'browser');
  insert into public.invitations (email, role, invited_by, status, token, grant_property_id, grant_booking_id) values
    ('p43-20@test.local', 'guest', pg_temp.id('1', 1), 'pending', 't20', pg_temp.id('2', 1), pg_temp.id('3', 1)),
    ('p43-21@test.local', 'guest', pg_temp.id('1', 1), 'pending', 't21', pg_temp.id('2', 1), pg_temp.id('3', 3)),
    ('p43-22@test.local', 'guest', pg_temp.id('1', 1), 'pending', 't22', pg_temp.id('2', 1), null),
    ('p43-23@test.local', 'member', pg_temp.id('1', 1), 'pending', 't23', null, pg_temp.id('3', 1));
  perform pg_temp.off();
  insert into auth.users (id, email)
    select pg_temp.id('1', n), 'p43-' || n || '@test.local' from generate_series(20, 23) n;
  perform pg_temp.t('an invitation''s stay reaches the grant',
    (select booking_id = pg_temp.id('3', 1) and granted_by = pg_temp.id('1', 1) from public.property_guests where profile_id = pg_temp.id('1', 20)));
  perform pg_temp.t('a stay at another property is dropped, the access is kept',
    (select booking_id is null from public.property_guests where profile_id = pg_temp.id('1', 21)));
  perform pg_temp.t('an invitation without a stay works as before',
    (select booking_id is null from public.property_guests where profile_id = pg_temp.id('1', 22)));
  perform pg_temp.t('a member invitation makes no grant',
    not exists (select 1 from public.property_guests where profile_id = pg_temp.id('1', 23)));
  perform pg_temp.be(20, 'browser');
  perform pg_temp.t('the new guest sees that stay', pg_temp.stays() = array[1]);
  perform pg_temp.off();
end $$;

-- ------------------------------------------------------- Setting the stay
do $$
declare k text;
  v_set text := format('update public.property_guests set booking_id = %L where profile_id = %L', pg_temp.id('3', 2), pg_temp.id('1', 3));
  v_other text := format('update public.property_guests set booking_id = %L where profile_id = %L', pg_temp.id('3', 3), pg_temp.id('1', 3));
begin
  perform pg_temp.be(3, 'browser');
  perform pg_temp.t('a guest can''t change their stay', pg_temp.try(v_set) = 0);
  perform pg_temp.t('a guest can''t grant themselves access', pg_temp.try(format(
    'insert into public.property_guests (property_id, profile_id, granted_by, booking_id) values (%L, %L, %L, %L)',
    pg_temp.id('2', 2), pg_temp.id('1', 3), pg_temp.id('1', 3), pg_temp.id('3', 3))) = -1);
  perform pg_temp.be(6, 'browser');
  perform pg_temp.t('a deactivated member can''t set a stay', pg_temp.try(v_set) = 0);
  perform pg_temp.off();
  perform set_config('role', 'anon', true);
  perform pg_temp.t('signed out, neither', pg_temp.try(v_set) = -1);
  perform pg_temp.t('signed out, no my_stays()', pg_temp.try('select * from public.my_stays()') = -1);
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('a member sets the stay', pg_temp.try(v_set) = 1);
  perform pg_temp.t('but not to a stay at another property', pg_temp.try(v_other) = -1);
  perform pg_temp.t('and nothing else on the row', pg_temp.try(format(
    'update public.property_guests set expires_at = null where profile_id = %L', pg_temp.id('1', 5))) = -1);
  perform pg_temp.t('a new grant can''t name a stay at another property', pg_temp.try(format(
    'insert into public.property_guests (property_id, profile_id, granted_by, booking_id) values (%L, %L, %L, %L)',
    pg_temp.id('2', 1), pg_temp.id('1', 4), pg_temp.id('1', 1), pg_temp.id('3', 3))) = -1);
  perform pg_temp.t('a new grant can name one at its own', pg_temp.try(format(
    'insert into public.property_guests (property_id, profile_id, granted_by, booking_id) values (%L, %L, %L, %L)',
    pg_temp.id('2', 2), pg_temp.id('1', 4), pg_temp.id('1', 1), pg_temp.id('3', 3))) = 1);

  -- What the guest now sees.
  foreach k in array array['browser', 'agent'] loop
    perform pg_temp.be(3, k);
    perform pg_temp.t(k || ': the guest sees the new stay, pending', pg_temp.stays() = array[2]
      and (select status = 'pending' from public.my_stays()));
    perform pg_temp.t(k || ': and reads no booking row', not exists (select 1 from public.bookings));
  end loop;
  perform pg_temp.be(3, 'gone');
  perform pg_temp.t('a disconnected agent sees no stay', pg_temp.stays() = '{}');
  perform pg_temp.off();
  update public.bookings set status = 'cancelled' where id = pg_temp.id('3', 2);
  perform pg_temp.be(3, 'browser');
  perform pg_temp.t('a cancelled stay goes away', pg_temp.stays() = '{}');
  perform pg_temp.be(1, 'browser');
  perform pg_temp.t('a member clears the stay', pg_temp.try(format(
    'update public.property_guests set booking_id = null where profile_id = %L', pg_temp.id('1', 3))) = 1);
  perform pg_temp.t('a member''s own list holds only stays they requested',
    not exists (select 1 from public.my_stays() s join public.bookings b using (id) where b.requested_by <> pg_temp.id('1', 1)));
  perform pg_temp.off();
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
rollback;

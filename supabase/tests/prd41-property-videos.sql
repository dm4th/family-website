-- PRD 41 negative suite: property_videos + property_video_uploads RLS.
--
-- Run as postgres against a database with 20261129000001_property_videos.sql
-- applied. Everything happens inside ONE transaction that is rolled back at the
-- end, so it is safe on prod: no fixture row survives.
--
--   psql "$DATABASE_URL" -f supabase/tests/prd41-property-videos.sql
--
-- Each check assumes a user's JWT exactly as PostgREST does (role +
-- request.jwt.claims), runs one statement, and records PASS/FAIL. The final
-- query prints every result and the totals; any FAIL means do not ship.
--
-- Cast (all fixtures, all rolled back):
--   admin   site admin
--   alice   member, adds videos
--   bob     member, not the adder, not a property admin
--   pam     member + property admin of property 1
--   gina    guest granted property 1 only
--   dora    member, deactivated
\set ON_ERROR_STOP on
\set QUIET on

begin;

-- ---------------------------------------------------------------- harness
create temp table prd41_results (n serial, label text, ok boolean, detail text);
grant all on prd41_results to authenticated, anon;
grant usage, select on sequence prd41_results_n_seq to authenticated, anon;

create function pg_temp.act_as(uid uuid) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
           json_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;

-- Run `stmt` as the current role. expect: 'error' | 'rows:N' | 'count:N'
-- ('count:N' runs a SELECT count(*) wrapper and compares the value).
create function pg_temp.check(label text, stmt text, expect text)
returns void language plpgsql as $$
declare
  got bigint;
  outcome text;
begin
  begin
    if expect like 'count:%' then
      execute format('select count(*) from (%s) q', stmt) into got;
      outcome := 'count:' || got;
    else
      execute stmt;
      get diagnostics got = row_count;
      outcome := 'rows:' || got;
    end if;
  exception when others then
    outcome := 'error';
  end;
  insert into prd41_results (label, ok, detail)
  values (label, outcome = expect, format('expected %s, got %s', expect, outcome));
end;
$$;
grant execute on function pg_temp.act_as(uuid) to authenticated;
grant execute on function pg_temp.check(text, text, text) to authenticated, anon;

-- Keep the per-check output quiet; the results table is printed at the end.
\o /dev/null

-- ---------------------------------------------------------------- fixtures
set local session_replication_role = replica;  -- skip handle_new_user etc.

insert into auth.users (id, email) values
  ('41000000-0000-0000-0000-00000000000a', 'prd41-admin@test.local'),
  ('41000000-0000-0000-0000-00000000000b', 'prd41-alice@test.local'),
  ('41000000-0000-0000-0000-00000000000c', 'prd41-bob@test.local'),
  ('41000000-0000-0000-0000-00000000000d', 'prd41-pam@test.local'),
  ('41000000-0000-0000-0000-00000000000e', 'prd41-gina@test.local'),
  ('41000000-0000-0000-0000-00000000000f', 'prd41-dora@test.local');

insert into public.profiles (id, email, full_name, role, deactivated_at) values
  ('41000000-0000-0000-0000-00000000000a', 'prd41-admin@test.local', 'Admin', 'admin', null),
  ('41000000-0000-0000-0000-00000000000b', 'prd41-alice@test.local', 'Alice', 'member', null),
  ('41000000-0000-0000-0000-00000000000c', 'prd41-bob@test.local', 'Bob', 'member', null),
  ('41000000-0000-0000-0000-00000000000d', 'prd41-pam@test.local', 'Pam', 'member', null),
  ('41000000-0000-0000-0000-00000000000e', 'prd41-gina@test.local', 'Gina', 'guest', null),
  ('41000000-0000-0000-0000-00000000000f', 'prd41-dora@test.local', 'Dora', 'member', now());

insert into public.properties (id, slug, name) values
  ('41000000-0000-0000-0000-0000000000a1', 'prd41-one', 'PRD41 One'),
  ('41000000-0000-0000-0000-0000000000a2', 'prd41-two', 'PRD41 Two');

insert into public.property_admins (property_id, profile_id) values
  ('41000000-0000-0000-0000-0000000000a1', '41000000-0000-0000-0000-00000000000d');
insert into public.property_guests (property_id, profile_id) values
  ('41000000-0000-0000-0000-0000000000a1', '41000000-0000-0000-0000-00000000000e');

-- Videos: alice added one on each property; bob added one on property 1.
insert into public.property_videos (id, property_id, youtube_id, title, transcript, added_by) values
  ('41000000-0000-0000-0000-0000000000b1', '41000000-0000-0000-0000-0000000000a1', 'aaaaaaaaaa1', 'Grill', 'Scrape the grates.', '41000000-0000-0000-0000-00000000000b'),
  ('41000000-0000-0000-0000-0000000000b2', '41000000-0000-0000-0000-0000000000a2', 'aaaaaaaaaa2', 'Boat', 'Pull the plug.', '41000000-0000-0000-0000-00000000000b'),
  ('41000000-0000-0000-0000-0000000000b3', '41000000-0000-0000-0000-0000000000a1', 'aaaaaaaaaa3', 'Water', null, '41000000-0000-0000-0000-00000000000c');

insert into public.property_video_uploads (id, user_id, property_id, title, file_size) values
  ('41000000-0000-0000-0000-0000000000c1', '41000000-0000-0000-0000-00000000000b', '41000000-0000-0000-0000-0000000000a1', 'Grill', 1000),
  ('41000000-0000-0000-0000-0000000000c2', '41000000-0000-0000-0000-00000000000c', '41000000-0000-0000-0000-0000000000a1', 'Water', 1000);

set local session_replication_role = origin;

-- ================================================================ GUEST (gina)
select pg_temp.act_as('41000000-0000-0000-0000-00000000000e');
select pg_temp.check('guest reads granted property''s videos (2)',
  $q$select 1 from public.property_videos where property_id = '41000000-0000-0000-0000-0000000000a1'$q$, 'count:2');
select pg_temp.check('guest reads NOTHING of ungranted property',
  $q$select 1 from public.property_videos where property_id = '41000000-0000-0000-0000-0000000000a2'$q$, 'count:0');
select pg_temp.check('guest can''t read ungranted transcript by id',
  $q$select transcript from public.property_videos where id = '41000000-0000-0000-0000-0000000000b2'$q$, 'count:0');
select pg_temp.check('guest can''t insert a video, even on granted property',
  $q$insert into public.property_videos (property_id, youtube_id, title, added_by) values ('41000000-0000-0000-0000-0000000000a1', 'ggggggggggg', 'x', '41000000-0000-0000-0000-00000000000e')$q$, 'error');
select pg_temp.check('guest can''t update a video',
  $q$update public.property_videos set title = 'pwned' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:0');
select pg_temp.check('guest can''t delete a video',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:0');
select pg_temp.check('guest can''t open an upload audit row',
  $q$insert into public.property_video_uploads (user_id, property_id, title, file_size) values ('41000000-0000-0000-0000-00000000000e', '41000000-0000-0000-0000-0000000000a1', 'x', 1)$q$, 'error');
select pg_temp.check('guest reads no upload audit rows',
  $q$select 1 from public.property_video_uploads$q$, 'count:0');

-- ============================================================ DEACTIVATED (dora)
select pg_temp.act_as('41000000-0000-0000-0000-00000000000f');
select pg_temp.check('deactivated member reads no videos',
  $q$select 1 from public.property_videos$q$, 'count:0');
select pg_temp.check('deactivated member can''t insert a video',
  $q$insert into public.property_videos (property_id, youtube_id, title, added_by) values ('41000000-0000-0000-0000-0000000000a1', 'ddddddddddd', 'x', '41000000-0000-0000-0000-00000000000f')$q$, 'error');
select pg_temp.check('deactivated member can''t open an upload audit row',
  $q$insert into public.property_video_uploads (user_id, property_id, title, file_size) values ('41000000-0000-0000-0000-00000000000f', '41000000-0000-0000-0000-0000000000a1', 'x', 1)$q$, 'error');

-- ================================================================ MEMBER (bob)
select pg_temp.act_as('41000000-0000-0000-0000-00000000000c');
select pg_temp.check('member reads every property''s videos (3)',
  $q$select 1 from public.property_videos where property_id in ('41000000-0000-0000-0000-0000000000a1','41000000-0000-0000-0000-0000000000a2')$q$, 'count:3');
select pg_temp.check('member can''t delete someone else''s video',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:0');
select pg_temp.check('member CAN delete their own video',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b3'$q$, 'rows:1');
select pg_temp.check('member CAN edit any video (wiki posture)',
  $q$update public.property_videos set title = 'Grill, properly' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:1');
select pg_temp.check('member can''t insert a video attributed to someone else',
  $q$insert into public.property_videos (property_id, youtube_id, title, added_by) values ('41000000-0000-0000-0000-0000000000a1', 'bbbbbbbbbbb', 'x', '41000000-0000-0000-0000-00000000000b')$q$, 'error');
select pg_temp.check('member CAN insert their own video',
  $q$insert into public.property_videos (property_id, youtube_id, title, added_by) values ('41000000-0000-0000-0000-0000000000a1', 'bbbbbbbbbbb', 'Mine', '41000000-0000-0000-0000-00000000000c')$q$, 'rows:1');
select pg_temp.check('a youtube_id that isn''t an ID is refused (no URLs/markup)',
  $q$insert into public.property_videos (property_id, youtube_id, title, added_by) values ('41000000-0000-0000-0000-0000000000a1', '"><script>x', 'x', '41000000-0000-0000-0000-00000000000c')$q$, 'error');
select pg_temp.check('an unknown timing tag is refused',
  $q$update public.property_videos set timing_tags = array['whenever'] where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'error');
-- Column guard (review of ae14598: X1-X6).
select pg_temp.check('X1 member can''t rewrite added_by to themselves',
  $q$update public.property_videos set added_by = '41000000-0000-0000-0000-00000000000c' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'error');
select pg_temp.check('X2 so they still can''t delete someone else''s video',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:0');
select pg_temp.check('X3 member can''t forge a summary approval',
  $q$update public.property_videos set summary_status = 'approved', approved_by = '41000000-0000-0000-0000-00000000000c' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'error');
select pg_temp.check('X3b member can''t set summary_status alone',
  $q$update public.property_videos set summary_status = 'proposed' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'error');
select pg_temp.check('X4 member can''t swap the youtube_id',
  $q$update public.property_videos set youtube_id = 'zzzzzzzzzzz' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'error');
select pg_temp.check('X5 member can''t rewrite created_at',
  $q$update public.property_videos set created_at = now() - interval '1 year' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'error');
select pg_temp.check('a video can''t be inserted pre-approved',
  $q$insert into public.property_videos (property_id, youtube_id, title, added_by, summary_status, approved_by) values ('41000000-0000-0000-0000-0000000000a1', 'yyyyyyyyyyy', 'x', '41000000-0000-0000-0000-00000000000c', 'approved', '41000000-0000-0000-0000-00000000000c')$q$, 'error');
select pg_temp.check('member CAN still edit order and transcript',
  $q$update public.property_videos set sort_order = 5, transcript = 'Edited.', transcript_source = 'manual' where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:1');
select pg_temp.check('member can''t insert a backdated audit row',
  $q$insert into public.property_video_uploads (user_id, property_id, title, file_size, started_at) values ('41000000-0000-0000-0000-00000000000c', '41000000-0000-0000-0000-0000000000a1', 'x', 1, now() - interval '2 days')$q$, 'error');
select pg_temp.check('member sees only their OWN upload audit rows',
  $q$select 1 from public.property_video_uploads$q$, 'count:1');
select pg_temp.check('member can''t open an audit row for someone else',
  $q$insert into public.property_video_uploads (user_id, property_id, title, file_size) values ('41000000-0000-0000-0000-00000000000b', '41000000-0000-0000-0000-0000000000a1', 'x', 1)$q$, 'error');
select pg_temp.check('member can''t open an audit row pre-completed',
  $q$insert into public.property_video_uploads (user_id, property_id, title, file_size, youtube_id) values ('41000000-0000-0000-0000-00000000000c', '41000000-0000-0000-0000-0000000000a1', 'x', 1, 'ccccccccccc')$q$, 'error');
select pg_temp.check('member can''t complete someone else''s upload',
  $q$update public.property_video_uploads set youtube_id = 'ccccccccccc' where id = '41000000-0000-0000-0000-0000000000c1'$q$, 'rows:0');
select pg_temp.check('member CAN complete their own upload',
  $q$update public.property_video_uploads set youtube_id = 'ccccccccccc', completed_at = now() where id = '41000000-0000-0000-0000-0000000000c2'$q$, 'rows:1');
select pg_temp.check('a completed upload''s video ID can''t be swapped',
  $q$update public.property_video_uploads set youtube_id = 'eeeeeeeeeee' where id = '41000000-0000-0000-0000-0000000000c2'$q$, 'error');
select pg_temp.check('audit row''s who/when/size can''t be rewritten',
  $q$update public.property_video_uploads set file_size = 1, started_at = now() - interval '2 days' where id = '41000000-0000-0000-0000-0000000000c2'$q$, 'error');
select pg_temp.check('audit rows can''t be deleted (daily limit can''t be reset)',
  $q$delete from public.property_video_uploads where id = '41000000-0000-0000-0000-0000000000c2'$q$, 'rows:0');

-- ===================================================== PROPERTY ADMIN (pam)
select pg_temp.act_as('41000000-0000-0000-0000-00000000000d');
select pg_temp.check('X6 property admin can''t move a video onto their property',
  $q$update public.property_videos set property_id = '41000000-0000-0000-0000-0000000000a1' where id = '41000000-0000-0000-0000-0000000000b2'$q$, 'error');
select pg_temp.check('property admin can''t delete on a property they don''t admin',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b2'$q$, 'rows:0');
select pg_temp.check('property admin CAN delete another member''s video on their property',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b1'$q$, 'rows:1');
select pg_temp.check('property admin doesn''t see others'' upload audit rows',
  $q$select 1 from public.property_video_uploads$q$, 'count:0');

-- ========================================================= SITE ADMIN (admin)
select pg_temp.act_as('41000000-0000-0000-0000-00000000000a');
select pg_temp.check('site admin reads every upload audit row',
  $q$select 1 from public.property_video_uploads where id in ('41000000-0000-0000-0000-0000000000c1','41000000-0000-0000-0000-0000000000c2')$q$, 'count:2');
select pg_temp.check('site admin CAN delete any video',
  $q$delete from public.property_videos where id = '41000000-0000-0000-0000-0000000000b2'$q$, 'rows:1');
select pg_temp.check('even a site admin can''t delete audit rows',
  $q$delete from public.property_video_uploads$q$, 'rows:0');

-- ================================================================== ANON
select set_config('role', 'anon', true), set_config('request.jwt.claims', '{"role":"anon"}', true);
select pg_temp.check('anon reads no videos',
  $q$select 1 from public.property_videos$q$, 'count:0');

-- ================================================================ results
reset role;
\o
select n, case when ok then 'PASS' else 'FAIL' end as result, label, detail
from prd41_results order by n;
select count(*) filter (where ok) as passed, count(*) filter (where not ok) as failed
from prd41_results;

rollback;

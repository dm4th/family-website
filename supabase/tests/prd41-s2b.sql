-- PRD 41 s2b: fetched captions never replace a person's transcript, or fill in
-- for one a person removed. Run as postgres on a SCRATCH database with every
-- migration applied:
--
--   supabase/tests/scratch-db.sh s41
--   psql -d s41 -v ON_ERROR_STOP=1 -f supabase/tests/prd41-s2b.sql
--
-- One transaction, rolled back. Exits non-zero if anything fails.
\set QUIET on
\pset tuples_only on
\pset format unaligned
\pset pager off
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql security definer as
  $$ insert into pg_temp.results (ok, label) values (coalesce(p_ok, false), p_label) $$;
-- One change to the video as someone: the rows changed, or the error's code.
create function pg_temp.run(p_n int, p_set text, p_agent boolean default false) returns text language plpgsql as $$
declare n int; r text;
begin
  perform set_config('request.jwt.claims', (jsonb_build_object(
      'sub', pg_temp.id('1', p_n), 'role', 'authenticated', 'session_id', pg_temp.id(case when p_agent then 'b' else 'c' end, p_n))
    || case when p_agent then jsonb_build_object('client_id', pg_temp.id('e', 1)) else '{}' end)::text, true);
  perform set_config('role', 'authenticated', true);
  begin
    execute format('update public.property_videos set %s where id = %L', p_set, pg_temp.id('9', 1));
    get diagnostics n = row_count; r := n::text;
  exception when others then r := sqlstate; end;
  perform set_config('role', 'postgres', true); perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
create function pg_temp.now_is() returns text language plpgsql volatile as $$ declare r text; begin
  select coalesce(transcript, '-') || '|' || coalesce(transcript_source, '-') into r from public.property_videos where id = pg_temp.id('9', 1); return r; end $$;
create function pg_temp.put(p_transcript text, p_source text) returns void language plpgsql as $$ begin
  alter table public.property_videos disable trigger property_videos_captions;
  update public.property_videos set transcript = p_transcript, transcript_source = p_source where id = pg_temp.id('9', 1);
  alter table public.property_videos enable trigger property_videos_captions; end $$;

select pg_temp.put(null, null);
select pg_temp.t('captions go where there''s nothing', pg_temp.run(1, 'transcript = ''Heard.'', transcript_source = ''auto''') = '1' and pg_temp.now_is() = 'Heard.|auto');
select pg_temp.t('saved again as it was: still captions', pg_temp.run(1, 'transcript = ''Heard.'', transcript_source = ''manual''') = '1' and pg_temp.now_is() = 'Heard.|auto');
select pg_temp.t('changed by anyone: a person''s from then on', pg_temp.run(1, 'transcript = ''Fixed.''') = '1' and pg_temp.now_is() = 'Fixed.|manual');
select pg_temp.t('captions over a person''s: refused', pg_temp.run(1, 'transcript = ''Heard.'', transcript_source = ''auto''') = '42501' and pg_temp.now_is() = 'Fixed.|manual');
select pg_temp.t('a person''s can''t be relabelled', pg_temp.run(1, 'transcript_source = ''auto''') = '1' and pg_temp.run(1, 'transcript_source = null') = '1' and pg_temp.now_is() = 'Fixed.|manual');
select pg_temp.t('removed: remembered as a person''s choice', pg_temp.run(1, 'transcript = null, transcript_source = null') = '1' and pg_temp.now_is() = '-|manual');
select pg_temp.t('captions after that: refused', pg_temp.run(1, 'transcript = ''Heard.'', transcript_source = ''auto''') = '42501');
select pg_temp.t('and the choice can''t be cleared on its own', pg_temp.run(1, 'transcript_source = null') = '1' and pg_temp.now_is() = '-|manual');
select pg_temp.t('a person can still paste one', pg_temp.run(1, 'transcript = ''Typed.'', transcript_source = ''manual''') = '1' and pg_temp.now_is() = 'Typed.|manual');
select pg_temp.put('Heard.', 'auto');
select pg_temp.t('captions removed: not fetched again either', pg_temp.run(1, 'transcript = null, transcript_source = null') = '1' and pg_temp.now_is() = '-|manual');
select pg_temp.put(null, null);
select pg_temp.t('saving nothing over nothing changes nothing', pg_temp.run(1, 'transcript = null, transcript_source = null') = '1' and pg_temp.now_is() = '-|-');
select pg_temp.t('what was found is one of three words', pg_temp.run(1, 'captions_status = ''done''') = '23514' and pg_temp.run(1, 'captions_status = ''waiting'', captions_checks = 1, captions_checked_at = now()') = '1');
select pg_temp.t(format('%s can''t', who), pg_temp.run(n, 'captions_checks = 0', agent) = '0' and pg_temp.run(n, 'transcript = ''x'', transcript_source = ''auto''', agent) = '0')
  from (values ('a guest', 3, false), ('a guest''s agent', 3, true), ('a member''s agent', 1, true), ('someone deactivated', 6, false)) x (who, n, agent);

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select format('%s checks, %s failed', count(*), count(*) filter (where not ok)) from results;
do $$ begin if exists (select 1 from results where not ok) then raise exception 'FAILED'; end if; end $$;
rollback;

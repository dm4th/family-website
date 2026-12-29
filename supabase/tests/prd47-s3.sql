-- PRD 47 s3: a person's own staged photos. Run as postgres on a SCRATCH database
-- with every migration applied:
--
--   supabase/tests/scratch-db.sh s47s
--   psql -d s47s -v ON_ERROR_STOP=1 -f supabase/tests/prd47-s3.sql
--
-- One transaction, rolled back. Who's who: prd43-s1b-fixtures.sql. The files here
-- are rows only. evals/agent-connector/site-storage.mjs tries the same rules on a
-- real Storage server, and site-photos.mjs the whole thing in a browser.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
\ir prd43-s1b-fixtures.sql

create temp table results (n serial, ok boolean, label text) on commit drop;
create function pg_temp.t(p_label text, p_ok boolean) returns void language sql security definer as
  $$ insert into pg_temp.results (ok, label) values (coalesce(p_ok, false), p_label) $$;
insert into auth.oauth_clients (id, client_name) values (pg_temp.id('e', 1), 'Test Agent');

create function pg_temp.be(p_n int, p_kind text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', case p_kind when 'signed out' then '' else
    (jsonb_build_object('sub', pg_temp.id('1', p_n), 'role', 'authenticated') || case p_kind
      when 'browser' then jsonb_build_object('session_id', pg_temp.id('c', p_n))
      when 'agent' then jsonb_build_object('session_id', pg_temp.id('b', p_n), 'client_id', pg_temp.id('e', 1)) end)::text end, true);
  perform set_config('role', case p_kind when 'signed out' then 'anon' else 'authenticated' end, true);
end $$;
create function pg_temp.off() returns void language plpgsql as $$
begin
  perform set_config('role', 'postgres', true), set_config('request.jwt.claims', '', true);
end $$;
-- Did it change (or find) a row? Undone either way.
create function pg_temp.may(p_n int, p_kind text, p_sql text) returns boolean language plpgsql as $$
declare n int;
begin
  begin
    -- What Storage says for an ordinary upload, which is the most an agent may use.
    perform set_config('storage.operation', 'storage.object.upload', true), set_config('request.headers', '{}', true);
    perform pg_temp.be(p_n, p_kind);
    execute p_sql; get diagnostics n = row_count;
    raise exception using errcode = 'P0999', message = n::text;
  exception
    when sqlstate 'P0999' then perform pg_temp.off(); return sqlerrm <> '0';
    when insufficient_privilege then perform pg_temp.off(); return false;
  end;
end $$;

create temp table persons (n int, who text, may boolean) on commit drop;
insert into persons values (1, 'member', true), (9, 'property admin', true), (2, 'site admin', true),
  (3, 'guest', false), (4, 'guest with no grant', false), (6, 'deactivated member', false);

-- Every person's staged file, tried by everyone, each way they might be signed in.
do $$
declare
  o record; w record; k text; f record; c_uuid constant text := '0a1b2c3d-0000-4000-8000-00000000000a';
  v_path text; v_want boolean; v_bad int; v_n int; v_got boolean;
begin
  for o in select * from persons loop
    v_bad := 0; v_n := 0;
    v_path := pg_temp.id('1', o.n) || '/site/' || c_uuid;
    for w in select * from persons loop
      foreach k in array array['browser', 'agent', 'signed out'] loop
        for f in select * from (values
          ('photo-staging', v_path, true),
          ('photo-staging', v_path || 'x', false), ('photo-staging', v_path || '/x', false), ('photo-staging', v_path || E'\n', false),
          ('photo-staging', v_path || '.heic', false), ('photo-staging', upper(v_path), false), ('photo-staging', 'x/' || v_path, false),
          ('photo-staging', E'x\n' || v_path, false), ('photo-staging', pg_temp.id('1', o.n) || '/site/', false),
          ('photo-staging', pg_temp.id('1', o.n) || '/site/photo', false), ('photo-staging', pg_temp.id('1', o.n) || '/' || c_uuid, false),
          ('photo-staging', pg_temp.id('1', o.n) || '/other/' || c_uuid, false), ('photo-staging', 'site/' || c_uuid, false),
          ('photo-staging', c_uuid, false), ('intake', v_path, null), ('trust', v_path, null), ('personal', v_path, false)) x(bucket, path, ours)
        loop
          -- Intake and the vault have rules of their own for files of any name, so
          -- only agents are tried there.
          continue when f.ours is null and k = 'browser';
          v_want := coalesce(f.ours, false) and k = 'browser' and w.may and w.n = o.n;
          v_got := pg_temp.may(w.n, k, format('insert into storage.objects (bucket_id, name, owner) values (%L, %L, auth.uid())', f.bucket, f.path));
          if v_got <> v_want then v_bad := v_bad + 1; perform pg_temp.t(format('%s''s %s adds %s/%s: %s', w.who, k, f.bucket, f.path, v_got), false); end if;
          insert into storage.objects (bucket_id, name, owner) values (f.bucket, f.path, pg_temp.id('1', o.n));
          v_got := pg_temp.may(w.n, k, format('update storage.objects set name = name || ''2'' where bucket_id = %L and name = %L', f.bucket, f.path));
          if v_got then v_bad := v_bad + 1; perform pg_temp.t(format('%s''s %s changes %s/%s', w.who, k, f.bucket, f.path), false); end if;
          v_got := pg_temp.may(w.n, k, format('delete from storage.objects where bucket_id = %L and name = %L', f.bucket, f.path));
          if v_got <> v_want then v_bad := v_bad + 1; perform pg_temp.t(format('%s''s %s deletes %s/%s: %s', w.who, k, f.bucket, f.path, v_got), false); end if;
          v_n := v_n + 3;
          if f.bucket = 'photo-staging' then
            v_n := v_n + 1;
            v_got := pg_temp.may(w.n, k, format('select from storage.objects where bucket_id = %L and name = %L', f.bucket, f.path));
            if v_got <> v_want then v_bad := v_bad + 1; perform pg_temp.t(format('%s''s %s reads %s/%s: %s', w.who, k, f.bucket, f.path, v_got), false); end if;
          end if;
          delete from storage.objects where bucket_id = f.bucket and name = f.path;
        end loop;
      end loop;
    end loop;
    perform pg_temp.t(format('%s''s staged file: %s attempts by everyone, %s', o.who, v_n,
      case when o.may then 'and only their own browser gets anywhere' else 'and nobody gets anywhere' end), v_bad = 0 and v_n > 1000);
  end loop;
end $$;

-- The same, said one at a time for the cases that matter most.
do $$
declare v_mine text := pg_temp.id('1', 1) || '/site/0a1b2c3d-0000-4000-8000-00000000000b'; v_add text;
begin
  v_add := format('insert into storage.objects (bucket_id, name, owner) values (''photo-staging'', %L, %%s)', v_mine);
  perform pg_temp.t('a member adds their own staged file', pg_temp.may(1, 'browser', format(v_add, 'auth.uid()')));
  perform pg_temp.t('but not in someone else''s name', not pg_temp.may(1, 'browser', format(v_add, quote_literal(pg_temp.id('1', 2)))));
  perform pg_temp.t('or in nobody''s', not pg_temp.may(1, 'browser', format(v_add, 'null')));
  insert into storage.objects (bucket_id, name, owner) values ('photo-staging', v_mine, pg_temp.id('1', 1));
  perform pg_temp.t('they read it', pg_temp.may(1, 'browser', format('select from storage.objects where name = %L', v_mine)));
  perform pg_temp.t('their agent doesn''t', not pg_temp.may(1, 'agent', format('select from storage.objects where name = %L', v_mine)));
  perform pg_temp.t('nor does a site admin', not pg_temp.may(2, 'browser', format('select from storage.objects where name = %L', v_mine)));
  perform pg_temp.t('it can''t be moved out, or a photo moved over it',
    not pg_temp.may(1, 'browser', format('update storage.objects set bucket_id = ''photos'' where name = %L', v_mine))
    and not pg_temp.may(1, 'browser', format('update storage.objects set bucket_id = ''photo-staging'', name = %L where bucket_id = ''photos'' and owner = auth.uid()', v_mine || '1')));
  -- Past the trigger that keeps this to admins.
  set local session_replication_role = replica;
  update public.profiles set deactivated_at = now() where id = pg_temp.id('1', 1);
  perform pg_temp.t('deactivated, they can''t read, delete or add one', not pg_temp.may(1, 'browser', format('select from storage.objects where name = %L', v_mine))
    and not pg_temp.may(1, 'browser', format('delete from storage.objects where name = %L', v_mine))
    and not pg_temp.may(1, 'browser', replace(format(v_add, 'auth.uid()'), '00000000000b', '00000000000c')));
  update public.profiles set deactivated_at = null, role = 'guest' where id = pg_temp.id('1', 1);
  perform pg_temp.t('nor as a guest', not pg_temp.may(1, 'browser', format('select from storage.objects where name = %L', v_mine)));
  update public.profiles set role = 'member' where id = pg_temp.id('1', 1);
  perform pg_temp.t('(and as a member again, they can)', pg_temp.may(1, 'browser', format('delete from storage.objects where name = %L', v_mine)));

  perform pg_temp.t('signed out, the rule can''t even be asked', not has_function_privilege('anon', 'public.is_own_staged_photo(text)', 'execute'));
  perform pg_temp.t('it''s never undecided', public.is_own_staged_photo(v_mine) is false and public.is_own_staged_photo(null) is false);
  perform pg_temp.t('the bucket is private, with the limits it had', (select not public and file_size_limit = 26214400
    and allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] from storage.buckets where id = 'photo-staging'));
end $$;

select case when ok then 'ok   ' else 'FAIL ' end || label from results order by n;
select count(*) || ' checks, ' || count(*) filter (where not ok) || ' failed' from results;
do $$ begin
  if exists (select 1 from results where not ok) then raise exception 'FAILED: see above'; end if;
end $$;
rollback;

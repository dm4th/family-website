-- PRD 43 s1a: agent tokens are refused by every trust table and the trust
-- bucket, and nothing else changes. One transaction, rolled back.
begin;
create function pg_temp.as_token(p_client text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
    'sub', 'aaaaaaaa-0000-0000-0000-000000000001', 'role', 'authenticated',
    'client_id', p_client))::text, true);
  execute 'set local role authenticated';
end $$;
grant execute on all functions in schema pg_temp to authenticated;

do $$
declare
  t text; n int;
  tables text[] := array['trust_managers','trust_categories','trust_documents','trust_document_access','trust_document_pages','trust_document_events','trust_annotations'];
begin
  -- Browser session (no client_id): unchanged.
  perform pg_temp.as_token(null);
  foreach t in array tables loop
    execute format('select count(*) from public.%I', t) into n;
    if n <> 1 then raise exception 'FAIL: browser lost read on %', t; end if;
    execute format('insert into public.%I (note) values (''browser'')', t);
  end loop;
  select count(*) into n from storage.objects;
  if n <> 2 then raise exception 'FAIL: browser lost storage read'; end if;
  raise notice 'ok   browser session: all 7 tables + both buckets readable and writable';
  reset role;

  -- Agent token: nothing in the vault.
  perform pg_temp.as_token('cccccccc-0000-0000-0000-000000000001');
  foreach t in array tables loop
    execute format('select count(*) from public.%I', t) into n;
    if n <> 0 then raise exception 'FAIL: agent read % (% rows)', t, n; end if;
    begin
      execute format('insert into public.%I (note) values (''agent'')', t);
      raise exception 'FAIL: agent inserted into %', t;
    exception when insufficient_privilege then null; end;
    execute format('update public.%I set note = ''x''', t);
    get diagnostics n = row_count;
    if n <> 0 then raise exception 'FAIL: agent updated %', t; end if;
    execute format('delete from public.%I', t);
    get diagnostics n = row_count;
    if n <> 0 then raise exception 'FAIL: agent deleted from %', t; end if;
  end loop;
  raise notice 'ok   agent token: no read, insert, update or delete on any of the 7 trust tables';

  select count(*) into n from storage.objects where bucket_id = 'trust';
  if n <> 0 then raise exception 'FAIL: agent read the trust bucket'; end if;
  begin
    insert into storage.objects (bucket_id, name) values ('trust', 'x.pdf');
    raise exception 'FAIL: agent wrote to the trust bucket';
  exception when insufficient_privilege then null; end;
  raise notice 'ok   agent token: trust bucket unreadable and unwritable';

  select count(*) into n from storage.objects where bucket_id = 'photos';
  if n <> 1 then raise exception 'FAIL: agent lost the photos bucket'; end if;
  insert into storage.objects (bucket_id, name) values ('photos', 'agent.jpg');
  raise notice 'ok   agent token: other buckets unaffected';

  -- An empty client_id counts as a browser token, like the hook and helpers.
  perform pg_temp.as_token('');
  select count(*) into n from public.trust_documents;
  if n < 1 then raise exception 'FAIL: empty client_id treated as agent'; end if;
  raise notice 'ok   empty client_id treated as a browser session';
  reset role;
end $$;

select 'ALL PASSED' as result;
rollback;

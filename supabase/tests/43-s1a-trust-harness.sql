-- Stub trust tables and storage.objects for the no-agent-tokens suite. NOT a
-- migration. Run after 43-s1a-harness.sql. Each table gets a deliberately
-- PERMISSIVE base policy (everyone reads and writes), so the only thing that
-- can refuse an agent is the restrictive policy under test.
create schema if not exists storage;
grant usage on schema storage to authenticated;
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text not null, name text not null);
alter table storage.objects enable row level security;
create policy "stub: open" on storage.objects for all to authenticated using (true) with check (true);
grant select, insert, update, delete on storage.objects to authenticated;

do $$
declare t text;
begin
  foreach t in array array['trust_managers','trust_categories','trust_documents','trust_document_access','trust_document_pages','trust_document_events','trust_annotations'] loop
    execute format('create table public.%I (id uuid primary key default gen_random_uuid(), note text)', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy "stub: open" on public.%I for all to authenticated using (true) with check (true)', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('insert into public.%I (note) values (''seed'')', t);
  end loop;
end $$;
insert into storage.objects (bucket_id, name) values ('trust', 'will.pdf'), ('photos', 'cabin.jpg');

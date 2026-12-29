-- Family Trust Portal: statements in My Finances (PRD 42, slice 2)
--
-- A balance sheet, and income and expenses, kept line by line. The access
-- rule is slice 1's, unchanged (20261221000002): the owner, plus people they
-- share that section with, to view only, and always with a strong session.
-- Nothing here mentions is_admin() or is_trust_manager(). Agent tokens are
-- never strong, so they read and change nothing.
--
--   * CIPHERTEXT ONLY. A line's name, kind, category, amounts, the dates those
--     amounts are for, and its note are one encrypted value. Each saved
--     version has its own data key, wrapped by the master key and bound to the
--     line, owner, section and version.
--     Stored in the clear: whose line it is, which section it is in (sharing
--     works by section), the version number, and when each version was saved.
--
--   * HISTORY. Saving a change keeps the version it replaced, still encrypted.
--     Only the owner can read earlier versions, and nobody can edit them.
--     Removing a line removes its versions and their keys.
--
--   * ONE WAY TO SAVE. save_personal_finance_item() writes the line, its
--     history and the audit log in one transaction. There is no INSERT or
--     UPDATE grant, so the REST API can't skip the history or the log.
--
-- The app that was live before this migration keeps working after it.
-- Verification: supabase/tests/prd42-statements.sql

set search_path = public, extensions;

-- ============================================================================
-- 1. Tables
-- ============================================================================

create table public.personal_finance_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  section text not null check (section in ('income', 'expenses', 'balance_sheet')),
  version integer not null default 1 check (version > 0),
  -- AES-256-GCM under this version's data key (base64), padded so its length
  -- says little about what is in it.
  payload_ciphertext text not null
    check (length(payload_ciphertext) between 40 and 60000),
  wrapped_dek text not null check (length(wrapped_dek) between 40 and 200),
  kek_version integer not null check (kek_version > 0),
  created_at timestamptz not null default now(),
  -- When the current version was saved.
  updated_at timestamptz not null default now()
);

create index personal_finance_items_owner_idx
  on public.personal_finance_items (owner_id, section);

-- The versions a line has had before its current one.
create table public.personal_finance_item_versions (
  item_id uuid not null
    references public.personal_finance_items (id) on delete cascade,
  version integer not null,
  owner_id uuid not null references public.profiles (id) on delete cascade,
  payload_ciphertext text not null,
  wrapped_dek text not null,
  kek_version integer not null,
  -- When this version was saved, and when the next one replaced it.
  saved_at timestamptz not null,
  replaced_at timestamptz not null default now(),
  primary key (item_id, version)
);

create index personal_finance_item_versions_owner_idx
  on public.personal_finance_item_versions (owner_id);

-- ============================================================================
-- 2. The audit log learns about statements
-- ============================================================================

alter table public.personal_finance_events
  add column item_id uuid
    references public.personal_finance_items (id) on delete set null,
  drop constraint personal_finance_events_event_check,
  add constraint personal_finance_events_event_check check (event in (
    'uploaded', 'replaced', 'viewed', 'document_deleted',
    'share_added', 'share_revoked', 'new_device',
    'item_added', 'item_changed', 'item_removed', 'statement_viewed'
  ));

create index personal_finance_events_item_idx
  on public.personal_finance_events (item_id);

-- ============================================================================
-- 3. RLS
-- ============================================================================

alter table public.personal_finance_items enable row level security;
alter table public.personal_finance_item_versions enable row level security;

revoke all on public.personal_finance_items from anon, authenticated;
revoke all on public.personal_finance_item_versions from anon, authenticated;
grant select, delete on public.personal_finance_items to authenticated;
grant select on public.personal_finance_item_versions to authenticated;

create policy "personal_finance_items: active and strong"
  on public.personal_finance_items as restrictive for all to authenticated
  using ((select public.is_active()) and (select public.is_strong_session()))
  with check ((select public.is_active()) and (select public.is_strong_session()));
create policy "personal_finance_item_versions: active and strong"
  on public.personal_finance_item_versions as restrictive for all to authenticated
  using ((select public.is_active()) and (select public.is_strong_session()))
  with check ((select public.is_active()) and (select public.is_strong_session()));

create policy "personal_finance_items: owner or shared read"
  on public.personal_finance_items for select to authenticated
  using (
    owner_id = (select auth.uid())
    or public.can_read_personal_finance(owner_id, section)
  );
create policy "personal_finance_items: owner delete"
  on public.personal_finance_items for delete to authenticated
  using (owner_id = (select auth.uid()));

create policy "personal_finance_item_versions: owner read"
  on public.personal_finance_item_versions for select to authenticated
  using (owner_id = (select auth.uid()));

-- "I opened this person's statement", as oneself, about a section the caller
-- can read. The server logs it before it decrypts anything.
create policy "personal_finance_events: reader logs a statement view"
  on public.personal_finance_events for insert to authenticated
  with check (
    event = 'statement_viewed'
    and actor_id = (select auth.uid())
    and document_id is null
    and section in ('income', 'expenses', 'balance_sheet')
    and public.can_read_personal_finance(owner_id, section)
  );

-- ============================================================================
-- 4. Saving and removing
-- ============================================================================

-- Add a line (p_base_version = 0) or save a change to one. A change names the
-- version it started from, so two open windows can't overwrite each other.
-- 500 lines per person is far more than a household needs, and keeps every
-- statement within one page of API results, so a total is never cut short.
create or replace function public.save_personal_finance_item(
  p_id uuid,
  p_section text,
  p_base_version integer,
  p_payload_ciphertext text,
  p_wrapped_dek text,
  p_kek_version integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_item public.personal_finance_items%rowtype;
begin
  if v_uid is null or not public.is_active() or not public.is_strong_session()
     or public.is_guest() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  if p_base_version = 0 then
    -- One at a time per person, so parallel calls can't slip past the limit.
    perform pg_advisory_xact_lock(hashtextextended('finance-items:' || v_uid, 0));
    if (select count(*) from public.personal_finance_items
         where owner_id = v_uid) >= 500 then
      raise exception 'Too many lines' using errcode = '54000';
    end if;
    insert into public.personal_finance_items
      (id, owner_id, section, payload_ciphertext, wrapped_dek, kek_version)
    values
      (p_id, v_uid, p_section, p_payload_ciphertext, p_wrapped_dek, p_kek_version);
  else
    select * into v_item
      from public.personal_finance_items
     where id = p_id and owner_id = v_uid and section = p_section
       for update;
    if not found then
      raise exception 'No such line' using errcode = 'P0002';
    end if;
    if v_item.version is distinct from p_base_version then
      raise exception 'Changed since it was opened' using errcode = 'PT409';
    end if;

    insert into public.personal_finance_item_versions
      (item_id, version, owner_id, payload_ciphertext, wrapped_dek, kek_version, saved_at)
    values
      (v_item.id, v_item.version, v_uid, v_item.payload_ciphertext,
       v_item.wrapped_dek, v_item.kek_version, v_item.updated_at);
    update public.personal_finance_items
       set version = v_item.version + 1,
           payload_ciphertext = p_payload_ciphertext,
           wrapped_dek = p_wrapped_dek,
           kek_version = p_kek_version,
           updated_at = now()
     where id = v_item.id;
  end if;

  insert into public.personal_finance_events
    (owner_id, actor_id, event, item_id, section)
  values (
    v_uid, v_uid,
    case when p_base_version = 0 then 'item_added' else 'item_changed' end,
    p_id, p_section
  );
end;
$$;

revoke all on function
  public.save_personal_finance_item(uuid, text, integer, text, text, integer)
from public, anon;
grant execute on function
  public.save_personal_finance_item(uuid, text, integer, text, text, integer)
to authenticated;

-- Removing a line always logs. When a whole account is deleted there is no
-- owner left to keep a log for.
create or replace function public.log_personal_finance_item_removed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.profiles where id = old.owner_id) then
    -- item_id stays null: the row it would point at is gone.
    insert into public.personal_finance_events (owner_id, actor_id, event, section)
    values (old.owner_id, (select auth.uid()), 'item_removed', old.section);
  end if;
  return null;
end;
$$;

revoke all on function public.log_personal_finance_item_removed()
from public, anon, authenticated;

create trigger personal_finance_items_log
  after delete on public.personal_finance_items
  for each row execute function public.log_personal_finance_item_removed();

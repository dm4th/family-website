-- Family Trust Portal — Personal Finance Vault, "My Finances" (PRD 42, slice 1)
--
-- One private vault per person: their own estate plan, income, expenses and
-- balance sheet. Stricter than the trust vault (PRD 40) in four ways:
--
--   * OWNER ONLY. No policy or function here mentions is_admin() or
--     is_trust_manager(). Running the site, or stewarding the trust, gives
--     nobody a way in. The only other readers are people the owner names in
--     personal_finance_shares.
--
--   * A STRONG SESSION, on every table and on the bucket (PRD 44). An
--     email-link session reads zero rows of its own vault. Agent tokens are
--     never strong, so agents (43) stay out until 43 slice 4 adds its opt-in.
--
--   * CIPHERTEXT ONLY. File bytes and file names are encrypted before they
--     reach Supabase. Each document has its own data key, stored here only
--     wrapped by a master key that lives in Vercel's Production env. So a
--     dump, a backup or a dashboard session shows no names and no contents.
--     Section, type, size and dates are stored in the clear.
--
--   * AN AUDIT LOG THE DATABASE WRITES. Uploads, removals and share changes
--     are logged by triggers and definer functions in the same transaction,
--     so there is no path (REST included) that skips the log. Opening a file
--     needs the server's master key, and the server logs the view first.
--
-- PRD 44's prod walk must be recorded before this is applied (it was,
-- 2026-12-13).
--
-- NOTE: prod's default privileges grant anon and authenticated everything on
-- new public tables and EXECUTE on new functions, so each object below revokes
-- first and grants back exactly what it needs.

set search_path = public, extensions;

-- ============================================================================
-- 1. Tables
-- ============================================================================

create table public.personal_finance_documents (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  section text not null check (section in (
    'estate_plan', 'income', 'expenses', 'balance_sheet', 'other'
  )),
  -- AES-256-GCM under this document's data key (base64).
  name_ciphertext text not null check (length(name_ciphertext) between 40 and 4000),
  -- The data key, wrapped by the master key. The wrap is bound to this id,
  -- owner and section, so a copied key opens nothing in another row.
  wrapped_dek text not null check (length(wrapped_dek) between 40 and 200),
  kek_version integer not null check (kek_version > 0),
  -- A bare UUID in the `personal` bucket. Says nothing about the file.
  storage_path text not null unique check (
    storage_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  mime_type text not null check (length(mime_type) <= 150),
  -- Size of the original file, before encryption.
  size_bytes bigint not null check (size_bytes > 0),
  -- The earlier version this one replaced, if any.
  replaces_id uuid references public.personal_finance_documents (id) on delete set null,
  created_at timestamptz not null default now(),
  -- Null while the browser is still sending the encrypted file. Only
  -- finish_personal_finance_upload() sets it.
  uploaded_at timestamptz,
  -- Set when a newer version is finished. Earlier versions stay readable by
  -- the owner and drop out of every share.
  superseded_at timestamptz
);

create index personal_finance_documents_owner_idx
  on public.personal_finance_documents (owner_id, section, created_at desc);
create index personal_finance_documents_replaces_idx
  on public.personal_finance_documents (replaces_id);

create table public.personal_finance_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  grantee_id uuid not null references public.profiles (id) on delete cascade,
  -- Null means every section.
  section text check (section in (
    'estate_plan', 'income', 'expenses', 'balance_sheet', 'other'
  )),
  -- HMAC over (owner, grantee, section) with a key derived from the master
  -- key. The server refuses to decrypt for a share whose seal doesn't check
  -- out, so a row written straight into this table opens nothing.
  seal text not null check (length(seal) between 40 and 100),
  kek_version integer not null check (kek_version > 0),
  created_at timestamptz not null default now(),
  check (owner_id <> grantee_id)
);

-- One row per (owner, grantee, section), counting "everything" as a section.
create unique index personal_finance_shares_section_uniq
  on public.personal_finance_shares (owner_id, grantee_id, section)
  where section is not null;
create unique index personal_finance_shares_all_uniq
  on public.personal_finance_shares (owner_id, grantee_id)
  where section is null;
create index personal_finance_shares_grantee_idx
  on public.personal_finance_shares (grantee_id);

-- Append-only. There is no UPDATE or DELETE policy or grant for anyone.
-- Rows hold no document names: those are encrypted, and a removed document's
-- key is gone with it.
create table public.personal_finance_events (
  id uuid primary key default gen_random_uuid(),
  -- Whose vault this happened in.
  owner_id uuid not null references public.profiles (id) on delete cascade,
  actor_id uuid references public.profiles (id) on delete set null,
  event text not null check (event in (
    'uploaded', 'replaced', 'viewed', 'document_deleted',
    'share_added', 'share_revoked', 'new_device'
  )),
  document_id uuid references public.personal_finance_documents (id) on delete set null,
  section text,
  -- The other person in a share event.
  grantee_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index personal_finance_events_owner_idx
  on public.personal_finance_events (owner_id, created_at desc);
create index personal_finance_events_document_idx
  on public.personal_finance_events (document_id);

-- Browsers that have opened a vault. The hash is an HMAC the server makes
-- from a cookie, so a row can't be planted to pass a stolen session off as a
-- browser we already know.
create table public.personal_finance_devices (
  user_id uuid not null references public.profiles (id) on delete cascade,
  device_hash text not null check (length(device_hash) between 40 and 100),
  created_at timestamptz not null default now(),
  -- The "new browser" email: when it went out, and tries so far. Unsent, it is
  -- tried again on later visits (claim_personal_finance_device_notice).
  notice_sent_at timestamptz,
  notice_tried_at timestamptz,
  notice_attempts integer not null default 0,
  primary key (user_id, device_hash)
);

-- ============================================================================
-- 2. The access rule
-- ============================================================================

-- May the caller read this section of this person's vault? True only for a
-- strong session of an active account that is the owner, or that holds a share
-- covering the section. A deactivated owner's vault is closed to everyone.
create or replace function public.can_read_personal_finance(
  p_owner uuid,
  p_section text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_strong_session()
     and public.is_active()
     and exists (
       select 1 from public.profiles p
        where p.id = p_owner and p.deactivated_at is null
     )
     and (
       p_owner = (select auth.uid())
       or exists (
         select 1 from public.personal_finance_shares s
          where s.owner_id = p_owner
            and s.grantee_id = (select auth.uid())
            and (s.section is null or s.section = p_section)
       )
     );
$$;

revoke all on function public.can_read_personal_finance(uuid, text) from public, anon;
grant execute on function public.can_read_personal_finance(uuid, text) to authenticated;

-- ============================================================================
-- 3. RLS
-- ============================================================================

alter table public.personal_finance_documents enable row level security;
alter table public.personal_finance_shares enable row level security;
alter table public.personal_finance_events enable row level security;
alter table public.personal_finance_devices enable row level security;

revoke all on public.personal_finance_documents from anon, authenticated;
revoke all on public.personal_finance_shares from anon, authenticated;
revoke all on public.personal_finance_events from anon, authenticated;
revoke all on public.personal_finance_devices from anon, authenticated;

-- Column-level inserts: nobody can backdate a row or mark an upload finished.
grant select, delete on public.personal_finance_documents to authenticated;
grant insert (
  id, owner_id, section, name_ciphertext, wrapped_dek, kek_version,
  storage_path, mime_type, size_bytes, replaces_id
) on public.personal_finance_documents to authenticated;
grant select, delete on public.personal_finance_shares to authenticated;
grant insert (owner_id, grantee_id, section, seal, kek_version)
  on public.personal_finance_shares to authenticated;
grant select on public.personal_finance_events to authenticated;
grant insert (owner_id, actor_id, event, document_id, section)
  on public.personal_finance_events to authenticated;
-- Not device_hash: whoever knows a browser's hash could mark its email as sent.
grant select (user_id, created_at) on public.personal_finance_devices to authenticated;

-- ---- the gate every table shares: active AND strong ------------------------
create policy "personal_finance_documents: active and strong"
  on public.personal_finance_documents as restrictive for all to authenticated
  using ((select public.is_active()) and (select public.is_strong_session()))
  with check ((select public.is_active()) and (select public.is_strong_session()));
create policy "personal_finance_shares: active and strong"
  on public.personal_finance_shares as restrictive for all to authenticated
  using ((select public.is_active()) and (select public.is_strong_session()))
  with check ((select public.is_active()) and (select public.is_strong_session()));
create policy "personal_finance_events: active and strong"
  on public.personal_finance_events as restrictive for all to authenticated
  using ((select public.is_active()) and (select public.is_strong_session()))
  with check ((select public.is_active()) and (select public.is_strong_session()));
create policy "personal_finance_devices: active and strong"
  on public.personal_finance_devices as restrictive for all to authenticated
  using ((select public.is_active()) and (select public.is_strong_session()))
  with check ((select public.is_active()) and (select public.is_strong_session()));

-- ---- documents -------------------------------------------------------------
-- The owner sees everything of their own. A person shared with sees finished,
-- current versions only.
create policy "personal_finance_documents: owner or shared read"
  on public.personal_finance_documents for select to authenticated
  using (
    owner_id = (select auth.uid())
    or (
      uploaded_at is not null
      and superseded_at is null
      and public.can_read_personal_finance(owner_id, section)
    )
  );

-- Guests (an outside accountant) can be shared with, but have no vault.
create policy "personal_finance_documents: owner insert"
  on public.personal_finance_documents for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and not (select public.is_guest())
  );

create policy "personal_finance_documents: owner delete"
  on public.personal_finance_documents for delete to authenticated
  using (owner_id = (select auth.uid()));

-- ---- shares ----------------------------------------------------------------
create policy "personal_finance_shares: owner or grantee read"
  on public.personal_finance_shares for select to authenticated
  using (
    owner_id = (select auth.uid())
    or grantee_id = (select auth.uid())
  );

create policy "personal_finance_shares: owner insert"
  on public.personal_finance_shares for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and not (select public.is_guest())
  );

create policy "personal_finance_shares: owner delete"
  on public.personal_finance_shares for delete to authenticated
  using (owner_id = (select auth.uid()));

-- ---- events ----------------------------------------------------------------
create policy "personal_finance_events: owner read"
  on public.personal_finance_events for select to authenticated
  using (owner_id = (select auth.uid()));

-- The one event a person writes directly: "I opened this document", as
-- themself, about a document they can read. The subquery runs under the
-- caller's own RLS. Everything else is written by the functions below.
create policy "personal_finance_events: reader logs a view"
  on public.personal_finance_events for insert to authenticated
  with check (
    event = 'viewed'
    and actor_id = (select auth.uid())
    and exists (
      select 1 from public.personal_finance_documents d
       where d.id = personal_finance_events.document_id
         and d.owner_id = personal_finance_events.owner_id
         and d.section = personal_finance_events.section
    )
  );

-- ---- devices ---------------------------------------------------------------
create policy "personal_finance_devices: own read"
  on public.personal_finance_devices for select to authenticated
  using (user_id = (select auth.uid()));

-- ============================================================================
-- 4. The audit log's own writers
-- ============================================================================

-- Removing a finished document, or adding or removing a share, always logs.
-- When a whole account is deleted its vault cascades away; there is no owner
-- left to keep a log for, so those rows are skipped.
create or replace function public.log_personal_finance_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'personal_finance_documents' then
    -- document_id stays null: the row it would point at is gone.
    if old.uploaded_at is not null
       and exists (select 1 from public.profiles where id = old.owner_id) then
      insert into public.personal_finance_events (owner_id, actor_id, event, section)
      values (old.owner_id, (select auth.uid()), 'document_deleted', old.section);
    end if;
    return null;
  end if;

  if tg_op = 'INSERT' then
    insert into public.personal_finance_events
      (owner_id, actor_id, event, section, grantee_id)
    values (new.owner_id, (select auth.uid()), 'share_added', new.section, new.grantee_id);
  elsif exists (select 1 from public.profiles where id = old.owner_id) then
    insert into public.personal_finance_events
      (owner_id, actor_id, event, section, grantee_id)
    values (
      old.owner_id, (select auth.uid()), 'share_revoked', old.section,
      (select id from public.profiles where id = old.grantee_id)
    );
  end if;
  return null;
end;
$$;

revoke all on function public.log_personal_finance_change() from public, anon, authenticated;

create trigger personal_finance_documents_log
  after delete on public.personal_finance_documents
  for each row execute function public.log_personal_finance_change();
create trigger personal_finance_shares_log
  after insert or delete on public.personal_finance_shares
  for each row execute function public.log_personal_finance_change();

-- Mark an upload finished, retire the version it replaces, and log it, all or
-- nothing. The object must already be in the bucket.
create or replace function public.finish_personal_finance_upload(p_document_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_doc public.personal_finance_documents%rowtype;
begin
  if v_uid is null or not public.is_active() or not public.is_strong_session() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select * into v_doc
    from public.personal_finance_documents
   where id = p_document_id and owner_id = v_uid and uploaded_at is null
     for update;
  if not found then
    raise exception 'No upload to finish' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from storage.objects
     where bucket_id = 'personal' and name = v_doc.storage_path
  ) then
    raise exception 'The file has not arrived' using errcode = 'P0002';
  end if;

  if v_doc.replaces_id is not null then
    update public.personal_finance_documents
       set superseded_at = now()
     where id = v_doc.replaces_id
       and owner_id = v_uid
       and section = v_doc.section
       and uploaded_at is not null
       and superseded_at is null;
    if not found then
      raise exception 'That version can no longer be replaced' using errcode = 'P0002';
    end if;
  end if;

  update public.personal_finance_documents
     set uploaded_at = now()
   where id = v_doc.id;

  insert into public.personal_finance_events
    (owner_id, actor_id, event, document_id, section)
  values (
    v_uid, v_uid,
    case when v_doc.replaces_id is null then 'uploaded' else 'replaced' end,
    v_doc.id, v_doc.section
  );
end;
$$;

revoke all on function public.finish_personal_finance_upload(uuid) from public, anon;
grant execute on function public.finish_personal_finance_upload(uuid) to authenticated;

-- Remember this browser for the caller. When it is new, log it in the caller's
-- vault and in every vault shared with them. Ten new browsers a day is plenty
-- for a person, and stops anyone flooding the log of someone who shares with
-- them. Browsers already known are not affected by the limit.
create or replace function public.register_personal_finance_device(p_device_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null or not public.is_active() or not public.is_strong_session() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- One at a time per person, so parallel calls can't slip past the limit.
  perform pg_advisory_xact_lock(hashtextextended('finance-device:' || v_uid, 0));

  if exists (
    select 1 from public.personal_finance_devices
     where user_id = v_uid and device_hash = p_device_hash
  ) then
    return;
  end if;
  if (
    select count(*) from public.personal_finance_devices
     where user_id = v_uid and created_at > now() - interval '1 day'
  ) >= 10 then
    raise exception 'Too many new browsers today' using errcode = '54000';
  end if;

  insert into public.personal_finance_devices (user_id, device_hash)
  values (v_uid, p_device_hash);

  insert into public.personal_finance_events (owner_id, actor_id, event)
  select v_uid, v_uid, 'new_device'
  union
  select s.owner_id, v_uid, 'new_device'
    from public.personal_finance_shares s
   where s.grantee_id = v_uid;
end;
$$;

revoke all on function public.register_personal_finance_device(text) from public, anon;
grant execute on function public.register_personal_finance_device(text) to authenticated;

-- Is this browser known, and is its "new browser" email due? The server asks
-- on every page load and action, before it decrypts anything. A due email is
-- claimed by asking, so two requests don't both send it; if it isn't then
-- confirmed, it comes due again after 5 minutes, then 10, 20 and so on.
--
-- When due, this returns the sign-in addresses of the other owners to tell.
-- (An owner's address only ever goes to someone that owner shares with.)
create or replace function public.claim_personal_finance_device_notice(p_device_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null or not public.is_active() or not public.is_strong_session()
     or not exists (
       select 1 from public.personal_finance_devices
        where user_id = v_uid and device_hash = p_device_hash
     ) then
    return jsonb_build_object('known', false, 'due', false, 'owner_emails', '[]'::jsonb);
  end if;

  update public.personal_finance_devices
     set notice_tried_at = now(), notice_attempts = notice_attempts + 1
   where user_id = v_uid
     and device_hash = p_device_hash
     and notice_sent_at is null
     and (
       notice_tried_at is null
       or notice_tried_at
          < now() - interval '5 minutes' * power(2, least(notice_attempts, 10) - 1)
     );
  if not found then
    return jsonb_build_object('known', true, 'due', false, 'owner_emails', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'known', true,
    'due', true,
    'owner_emails', (
      select coalesce(jsonb_agg(distinct u.email), '[]'::jsonb)
        from public.personal_finance_shares s
        join public.profiles p on p.id = s.owner_id and p.deactivated_at is null
        join auth.users u on u.id = s.owner_id
       where s.grantee_id = v_uid
         and u.email is not null
    )
  );
end;
$$;

revoke all on function public.claim_personal_finance_device_notice(text) from public, anon;
grant execute on function public.claim_personal_finance_device_notice(text) to authenticated;

-- The email went out. Needs the browser's hash, which only the server can make
-- and nobody can read back.
create or replace function public.confirm_personal_finance_device_notice(p_device_hash text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.personal_finance_devices
     set notice_sent_at = now()
   where user_id = (select auth.uid())
     and device_hash = p_device_hash
     and notice_sent_at is null
     and public.is_active()
     and public.is_strong_session();
$$;

revoke all on function public.confirm_personal_finance_device_notice(text) from public, anon;
grant execute on function public.confirm_personal_finance_device_notice(text) to authenticated;

-- Names of the people who share with the caller. A guest can't read other
-- profiles, so without this an accountant would see "someone's" finances.
create or replace function public.personal_finance_shared_owners()
returns table (owner_id uuid, full_name text)
language sql
stable
security definer
set search_path = ''
as $$
  select distinct p.id, p.full_name
    from public.personal_finance_shares s
    join public.profiles p on p.id = s.owner_id
   where s.grantee_id = (select auth.uid())
     and p.deactivated_at is null
     and public.is_active()
     and public.is_strong_session();
$$;

revoke all on function public.personal_finance_shared_owners() from public, anon;
grant execute on function public.personal_finance_shared_owners() to authenticated;

-- ============================================================================
-- 5. Storage: the private `personal` bucket
--
-- Holds ciphertext only, so the one accepted type is octet-stream. Access is
-- decided by the document row that names the object.
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('personal', 'personal', false, 52428800, array['application/octet-stream'])
on conflict (id) do nothing;

create or replace function public.can_access_personal_object(
  p_name text,
  p_action text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_strong_session()
     and public.is_active()
     and exists (
       select 1
         from public.personal_finance_documents d
        where d.storage_path = p_name
          and case p_action
                -- Bytes go in once, while the row is waiting for them.
                when 'insert' then
                  d.owner_id = (select auth.uid()) and d.uploaded_at is null
                when 'delete' then
                  d.owner_id = (select auth.uid())
                when 'select' then
                  d.owner_id = (select auth.uid())
                  or (
                    d.uploaded_at is not null
                    and d.superseded_at is null
                    and public.can_read_personal_finance(d.owner_id, d.section)
                  )
                else false
              end
     );
$$;

revoke all on function public.can_access_personal_object(text, text) from public, anon;
grant execute on function public.can_access_personal_object(text, text) to authenticated;

create policy "personal bucket: owner insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'personal'
    and public.can_access_personal_object(name, 'insert')
  );
create policy "personal bucket: owner or shared read"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'personal'
    and public.can_access_personal_object(name, 'select')
  );
create policy "personal bucket: owner delete"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'personal'
    and public.can_access_personal_object(name, 'delete')
  );

-- No update policy: an encrypted file is never overwritten in place. Same
-- shape as "photos bucket: active only" (PRD 26), plus the strong session: a
-- no-op for every other bucket, an AND-ed requirement for this one.
create policy "personal bucket: active and strong"
  on storage.objects as restrictive for all to authenticated
  using (
    bucket_id <> 'personal'
    or ((select public.is_active()) and (select public.is_strong_session()))
  )
  with check (
    bucket_id <> 'personal'
    or ((select public.is_active()) and (select public.is_strong_session()))
  );

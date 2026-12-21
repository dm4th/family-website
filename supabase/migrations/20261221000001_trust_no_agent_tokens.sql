-- Family Trust Portal — keep agent tokens out of the trust vault (PRD 43 s1a,
-- requested in review of PR #73, 2026-12-21)
--
-- An agent's access token (PRD 43) is an ordinary Supabase user JWT that
-- carries `client_id`. Whoever holds it can call Supabase's REST and Storage
-- APIs directly, not only /api/mcp, so on its own it would reach everything
-- its member can, the trust vault included. PRD 43 says agents get NO trust
-- access until slice 5's explicit per-agent opt-in, and PRD 40 s4's strong-
-- session policies (which agent tokens can never satisfy) aren't live yet.
-- This closes the gap now, in the database, for every trust table and the
-- trust bucket.
--
-- Shape: one RESTRICTIVE policy per table, AND-ed with every existing policy,
-- that is true only for a token WITHOUT client_id. Browser sessions are
-- untouched. No authenticator app is involved, so it doesn't wait on anyone's
-- enrollment. 43 s5 will replace these with "no client_id, OR an opted-in
-- agent".
--
-- The definer helpers is_trust_manager() and can_read_trust_object() return
-- booleans only, so they leak nothing to an agent token; every row and object
-- read still passes through the policies below.
--
-- ORDER: apply this BEFORE turning on dynamic client registration (owner
-- step 3 in PRD 43 → Implementation). Once registration is on, any app can
-- ask a member for consent.

set search_path = public, extensions;

-- True unless the caller's token was issued to an OAuth client.
-- Inlined in each policy (not a helper function) so it is one cheap,
-- per-statement evaluation with no new function to grant.

create policy "trust_managers: no agent tokens" on public.trust_managers
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

create policy "trust_categories: no agent tokens" on public.trust_categories
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

create policy "trust_documents: no agent tokens" on public.trust_documents
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

create policy "trust_document_access: no agent tokens" on public.trust_document_access
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

create policy "trust_document_pages: no agent tokens" on public.trust_document_pages
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

create policy "trust_document_events: no agent tokens" on public.trust_document_events
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

create policy "trust_annotations: no agent tokens" on public.trust_annotations
  as restrictive for all to authenticated
  using (coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (coalesce((select auth.jwt()) ->> 'client_id', '') = '');

-- The trust bucket only. Same shape as "trust bucket: active only": a no-op
-- for every other bucket, so photos, intake and the rest are unaffected.
create policy "trust bucket: no agent tokens"
  on storage.objects
  as restrictive for all to authenticated
  using (bucket_id <> 'trust' or coalesce((select auth.jwt()) ->> 'client_id', '') = '')
  with check (bucket_id <> 'trust' or coalesce((select auth.jwt()) ->> 'client_id', '') = '');

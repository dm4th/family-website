-- Family Trust Portal: a person's own staged photos (PRD 47 s3)
--
-- A HEIC photo added on the site is converted to JPEG on the server. It's too
-- big for a request to the server, so the browser puts it in the private
-- `photo-staging` bucket (20261230000001) and the server converts it from there,
-- as that person, then deletes it.
--
-- The rule: a signed-in member or admin adds, reads and deletes files at
-- <their id>/site/<a new uuid> in that bucket, and nowhere else in it. Nothing
-- there is ever replaced or moved. An uploaded file can hold a location, so
-- nobody else reads it: no other person, no admin, no guest, and no agent, the
-- person's own included. "All buckets: active only" (20261223000001) applies too.
--
-- An agent's reserved photos are at <person's id>/<reservation>, which this
-- doesn't match, and the rules for them are unchanged.
--
-- It adds one function and three policies and changes nothing that exists. The
-- app that was live before it keeps working after it; the app that follows needs
-- it to add HEIC photos, so apply it ahead of the deploy.
-- Verification: supabase/tests/prd47-s3.sql, evals/agent-connector/site-storage.mjs

set search_path = public, extensions;

-- Is this the name of a file the caller staged on the site? Its twin is
-- stagedPhotoPath() in src/lib/photo-utils.ts. Change them together.
create or replace function public.is_own_staged_photo(p_name text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select public.agent_client_id()) is null
    and not (select public.is_guest())
    and p_name ~ ('^' || (select auth.uid())::text
      || '/site/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    false);
$$;
revoke all on function public.is_own_staged_photo(text) from public, anon;
grant execute on function public.is_own_staged_photo(text) to authenticated;

create policy "photo-staging bucket: own site upload insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'photo-staging' and (select auth.uid()) = owner
    and public.is_own_staged_photo(name)
  );
create policy "photo-staging bucket: own site upload read" on storage.objects
  for select to authenticated
  using (bucket_id = 'photo-staging' and public.is_own_staged_photo(name));
create policy "photo-staging bucket: own site upload delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photo-staging' and public.is_own_staged_photo(name));

-- Family Trust Portal — Agent Connector, slice 1a (PRD 43)
--
-- A member's own AI agent (Claude, Duet, Muse, ...) connects to the site's
-- MCP endpoint (/api/mcp) through Supabase Auth's OAuth 2.1 server. The agent
-- receives an ordinary Supabase user JWT for that member, so every existing
-- RLS policy applies unchanged: the agent has exactly its user's permissions.
-- Auth stamps `client_id` (the OAuth client's UUID) on every such token.
--
-- What this migration adds:
--
--   1. agent_tool_calls: append-only audit of every MCP tool call. Insert and
--      owner-select only. Only an agent token can write a row, and only for
--      its own user and its own client_id.
--   2. agent_call_counts(): site admins see calls per day, nothing more.
--   3. agent_token_live(): the MCP server's per-request check that the
--      token's session still exists (not disconnected, not signed out) and
--      that the member is active. Closes the up-to-one-hour window an access
--      token would otherwise outlive a Disconnect or a deactivation.
--   4. agent_access_token_hook(): a Custom Access Token Hook that adds the
--      connector audience to tokens issued to OAuth clients. The MCP server
--      requires it, so a member's ordinary browser token (no client_id, no
--      connector audience) can't be replayed against /api/mcp.
--      OWNER ACTION after applying: enable it in the dashboard
--      (Authentication -> Hooks -> Customize Access Token -> Postgres,
--      public.agent_access_token_hook). Until then /api/mcp refuses every
--      token (fails closed).
--
-- It changes NO existing policy. In particular it does nothing for the trust
-- or finance vaults: is_strong_session() (PRD 44) is already false for any
-- token carrying client_id, and the per-agent vault opt-ins are slices 4–5.
--
-- GRANTS: every function is revoked from `public` AND `anon` (this project's
-- default privileges grant EXECUTE to anon by name; see PRD 44's migration).

set search_path = public, extensions;

-- The audience value the hook adds and /api/mcp requires. Mirrored in
-- src/lib/mcp/constants.ts (CONNECTOR_AUDIENCE). A plain string, not a URL,
-- so preview deployments and the apex/www split share one value.
--   mathieson-family-connector

-- ============================================================================
-- 1. agent_tool_calls
-- ============================================================================
create table public.agent_tool_calls (
  id uuid primary key default gen_random_uuid(),
  -- The member the agent acts for.
  profile_id uuid not null default auth.uid()
    references public.profiles (id) on delete cascade,
  -- The OAuth client (agent app) that made the call: the token's client_id.
  client_id text not null check (char_length(client_id) between 1 and 64),
  tool text not null check (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- SHA-256 of the canonical JSON arguments. Never the arguments themselves:
  -- a search term or a note can be personal, and the hash still lets a
  -- member see that two calls asked the same thing.
  args_hash text check (args_hash ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('ok', 'error', 'refused')),
  created_at timestamptz not null default now()
);

create index agent_tool_calls_profile_created_idx
  on public.agent_tool_calls (profile_id, created_at desc);
create index agent_tool_calls_profile_client_created_idx
  on public.agent_tool_calls (profile_id, client_id, created_at desc);

alter table public.agent_tool_calls enable row level security;

-- Only an agent token writes, only for itself, only "now". A browser session
-- has no client_id, so it can never forge an agent's history.
create policy "agent_tool_calls: agent inserts own" on public.agent_tool_calls
  for insert to authenticated
  with check (
    profile_id = (select auth.uid())
    and client_id = coalesce((select auth.jwt()) ->> 'client_id', '')
    and created_at = now()
  );

-- The details stay with the member. Admins get counts via the function below.
create policy "agent_tool_calls: read own" on public.agent_tool_calls
  for select to authenticated
  using (profile_id = (select auth.uid()));

create policy "agent_tool_calls: active only" on public.agent_tool_calls
  as restrictive for all to authenticated
  using (public.is_active()) with check (public.is_active());

-- Append-only: no update or delete privilege for anyone but the owner role.
revoke all on public.agent_tool_calls from anon, authenticated;
grant select, insert on public.agent_tool_calls to authenticated;

-- ============================================================================
-- 2. agent_call_counts(): calls per day across all members, admins only.
--    Counts, never who or what.
-- ============================================================================
create or replace function public.agent_call_counts(p_days integer default 30)
returns table (day date, calls bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null or not public.is_active()
     or not public.is_admin() then
    raise exception 'Admin only' using errcode = '42501';
  end if;

  return query
    select (c.created_at at time zone 'UTC')::date as day,
           count(*) as calls
      from public.agent_tool_calls c
     where c.created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 366)))
     group by 1
     order by 1 desc;
end;
$$;

revoke all on function public.agent_call_counts(integer) from public, anon;
grant execute on function public.agent_call_counts(integer) to authenticated;

-- ============================================================================
-- 3. agent_token_live(): is the CALLER's agent token still good?
--
--    True only when the token carries client_id AND its session row still
--    exists for this user AND for this same OAuth client AND hasn't passed
--    not_after AND the member is active. A Disconnect (revokeGrant) deletes
--    the client's sessions; deactivation deletes all sessions (PRD 26) and
--    flips is_active(). Either way the very next MCP call is refused.
--
--    Security definer because auth.sessions isn't readable by
--    `authenticated`. Takes no argument and answers only about the caller's
--    own JWT, so it leaks nothing. Fails closed on a malformed claim.
-- ============================================================================
create or replace function public.agent_token_live()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_claims jsonb := coalesce((select auth.jwt()), '{}'::jsonb);
  v_uid uuid := (select auth.uid());
  v_session uuid;
  v_client uuid;
begin
  if v_uid is null then
    return false;
  end if;
  begin
    v_session := (v_claims ->> 'session_id')::uuid;
    v_client := (v_claims ->> 'client_id')::uuid;
  exception when others then
    return false;
  end;
  if v_session is null or v_client is null then
    return false;
  end if;

  return public.is_active() and exists (
    select 1
      from auth.sessions s
     where s.id = v_session
       and s.user_id = v_uid
       and s.oauth_client_id = v_client
       and (s.not_after is null or s.not_after > now())
  );
end;
$$;

revoke all on function public.agent_token_live() from public, anon;
grant execute on function public.agent_token_live() to authenticated;

-- ============================================================================
-- 4. Custom Access Token Hook: add the connector audience to OAuth tokens.
--
--    Runs for every token Auth issues (sign-in and refresh). Tokens without
--    client_id (the website's own sessions) pass through untouched. For an
--    OAuth client's token, `aud` becomes an array that KEEPS 'authenticated'
--    (so PostgREST and Storage accept it exactly as before) and adds
--    'mathieson-family-connector'. Nothing else changes: role, aal, amr,
--    client_id and session_id are Auth's own values.
--
--    Note: Auth's dynamic client registration lets any app register as an
--    OAuth client, so the audience marks "issued through the connector's
--    OAuth flow, with this member's consent", not "issued to an app we
--    vetted". The member sees the app's name and where it sends them on the
--    consent page, and can disconnect it on Connected Agents.
-- ============================================================================
create or replace function public.agent_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_claims jsonb := coalesce(event -> 'claims', '{}'::jsonb);
  v_aud jsonb;
begin
  if coalesce(v_claims ->> 'client_id', '') = '' then
    return event;
  end if;

  v_aud := case jsonb_typeof(v_claims -> 'aud')
             when 'array' then v_claims -> 'aud'
             when 'string' then jsonb_build_array(v_claims -> 'aud')
             else '["authenticated"]'::jsonb
           end;
  if not (v_aud ? 'mathieson-family-connector') then
    v_aud := v_aud || '["mathieson-family-connector"]'::jsonb;
  end if;

  return jsonb_set(event, '{claims,aud}', v_aud);
end;
$$;

-- Supabase's documented hook setup: Auth's role needs the schema as well as
-- the function. Harmless where it already has it.
grant usage on schema public to supabase_auth_admin;
revoke all on function public.agent_access_token_hook(jsonb) from public, anon, authenticated;
grant execute on function public.agent_access_token_hook(jsonb) to supabase_auth_admin;

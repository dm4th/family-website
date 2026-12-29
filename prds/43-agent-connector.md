# 43 — Family Agent Connector (MCP)

**Phase**: 3 · **Depends on**: nothing to build for slices 1–3. Slice 4 needs [42](42-personal-finance-vault.md) slices 1–3; slice 5 needs [40](40-trust-document-vault.md) slices 4–5; the opt-ins need [44](44-strong-sign-in.md). **Owner actions before slice 1a:** enable Supabase's OAuth 2.1 server (dashboard); later, apply to Meta's developer-connector program.
**Status**: 🟢 **ready to build: signed off by Dan (PR #63 merged 2026-11-28).** Follow the master plan's Build sequence for slice order (Dad's request 2026-11-17 "work with Muse on the website"; scoped by Dan 2026-11-27). **Slice 1a built 2026-12-13 (PR #73)**: plumbing, `whoami`, consent page, Connected Agents. It's live on prod, and Claude and Muse have both connected. **Slice 1b built 2026-12-25 (PR #81)**: the read tools, the guest's stay, and Disconnect everywhere. **Slice 1c built 2026-12-25 (PR #82)**: which stay a guest is on. **Slice 2a built 2026-12-26 (PR #83)**: booking tools. **Slice 2b built 2026-12-27 (PR #84)**: property edits, reminders and feedback. **Slice 2c built 2026-12-27 (PR #85)**: agents change things only through the connector. **Slice 3 built 2026-12-27 (PR #86)**: site-admin tools. Slices 4 and 5 are still to build; see Implementation.
**Parallel-safe with**: most PRDs. It adds a new route (`/api/mcp`), an OAuth consent page, an audit table and one guest-booking RLS change.

---

## Why this exists

Family members are starting to use **personal AI agents**: Dad uses **Muse** (Meta), and Dan uses **Claude / Duet**. Dan wants those agents to work with the site on the user's behalf:
- check and request bookings;
- for admins, **review and approve family members' requests** (Dan: "let my dad see requests and approve them … with his agents");
- look things up in family history, the directory and property how-tos (including [41](41-how-to-videos.md)'s video summaries);
- eventually work with the user's own finances.

## Principles (decided by Dan, 2026-11-28)

1. **Agents can read what their person can, and change things only through the connector's tools, which follow that person's permissions** (Dan, 2026-12-27; the database enforces it from slice 2c). Every tool call runs as the signed-in user, through that user's own Supabase JWT, under the same RLS that governs their browser session. An admin's agent can do admin things, a guest's agent can do guest things, and a trust-document grantee's agent can open that document. There's **no service-role key** (as ever).
2. **One connector, one sign-in.** It's a single "Mathieson Family" connector covering properties, calendar, family history and, later, finances. The reasoning is under "Monolith vs. separate connectors".
3. **No personal access tokens.** Agents connect only through the OAuth flow. Muse goes through the browser OAuth flow (manual setup by Dad is acceptable) and, in time, Meta's developer-connector program, which Dan will apply to.

**Role changes, deactivation and sign-in resets stay on the site.** No tool does them.

**Because a tool can do what its person can, these become the safety net:**
- **Every call is audited** with the agent's `client_id`.
- **Writes are labelled** so clients prompt before them.
- **Every write is two-step**: a preview, then the same call with a one-time confirmation (widened from destructive acts only; Dan, 2026-12-26).
- Results are **structured data, never prose instructions**, to limit prompt injection from wiki and story text other people wrote.
- The user can see and **disconnect** every agent.

Trust-document opens through an agent go through PRD 40's existing audited path (`recordTrustEvent`, the planned "agent read" event), so the trust audit log still shows every read, attributed to the user *via* the agent.

## Where the intelligence lives (Dan, 2026-11-28)

**The site does AI at import time; the user's own agent does the reasoning.** Documents, videos and statements are turned into clean, structured, human-approved material **when they arrive**:
- trust documents: [40](40-trust-document-vault.md) slice 5;
- finance documents: [42](42-personal-finance-vault.md) intelligent import;
- video transcripts: [41](41-how-to-videos.md).

This connector serves that material through read tools. The site hosts **no Q&A agent of its own**, so PRD 07 is superseded and there's no `ask_*` tool. Better import is what makes the read tools useful.

## Research summary (2026-11-27)

| Agent | How it connects | Plan |
|---|---|---|
| **Muse** (Meta, 2026-09) | Developer-connector program (apply); can build its own MCP client over Streamable HTTP. OAuth from the Muse app is reported untested. | **Test the browser OAuth flow first.** Manual setup by Dad is fine. Dan applies to the connector program. |
| **Claude / Duet** (Anthropic) | Custom connector = remote MCP + OAuth | Both work on prod (see Connection tests). |
| **ChatGPT / Dots** (OpenAI) | Custom plugins = MCP; read+write on Business/Enterprise, read-only on Pro | Works within those plan limits |
| **Instinct** | Remote MCP URL + sign-in flow (vendor pages only) | Probably works |

## Architecture

- **MCP server inside the existing Next.js app**:
  - `src/app/api/mcp/[transport]/route.ts`, using **`mcp-handler` v2** (Streamable HTTP).
  - `withMcpAuth` verifies issuer, audience, expiry and signature (Supabase JWKS).
  - Protected-resource metadata at `/.well-known/oauth-protected-resource`.
- **Authorization server = Supabase Auth's OAuth 2.1 server** (beta, no extra cost):
  - Access tokens are ordinary Supabase user JWTs, so **existing RLS applies unchanged**, which delivers the parity principle with no extra code. Each token carries `client_id` for the audit log.
  - We host the **consent page** (`/oauth/consent`, Advisory styling, older-user bar): "Muse wants to act as you on the Mathieson Family site. It can see what you can see, and make only the changes its tools allow." Plus an unticked **"Also let Muse see my finances"** box (requires the second factor; see Finance tooling scope).
  - Dynamic client registration (Supabase has no Client ID Metadata Documents yet).
  - A Custom Access Token Hook sets `aud` for connector clients, and the server requires it, so tokens minted for other apps can't be replayed here.
- **Tools reuse the site's own logic.** Each tool builds a Supabase client from the caller's bearer JWT and calls the same queries and authorization helpers the pages use (`canManageProperty()`, `requireAdmin()`, …). Shared logic is factored out of `actions.ts` where needed, never reimplemented.
- **The tool list is filtered by role at session start.** Guests see guest tools, members see member tools, admins also see admin tools. That keeps each user's list short and relevant. RLS and the helpers still enforce everything; the filtering is for usability, not security.

## Tools

Every tool is annotated with `readOnlyHint` / `destructiveHint`. **Every tool that changes something returns a preview plus a confirm token, and a second call confirms.** An agent can make both calls itself: the preview gives its person a chance to be asked, and doesn't prove they were. What the site guarantees is that nothing changes on the first call, that the second does only what the first described, once, and that it's logged.

| Group | Tools | Who |
|---|---|---|
| **Account** | `whoami` | everyone |
| **Properties** | `list_properties`, `get_property` (how-to, guidelines, key info, contacts, **video summaries, steps and timing tags** from 41), `search_how_to` | members: all properties. **Guests: properties they have a `property_guests` grant for.** Grants come from a stay or an upcoming reservation and persist, which matches "ever stayed or upcoming". |
| **Calendar** | `get_calendar`, `get_availability`, `request_booking`, `cancel_my_booking` | members. **Guests: `get_calendar` returns only bookings they're on** (see the RLS change). Guests can't request bookings, the same as on the site. |
| **Admin: bookings** | `list_pending_requests`, `approve_booking`, `decline_booking` (with a note) | **property admins and site admins** (`canManageProperty()`), the same people who approve on the site. Dad's agent can review and approve. |
| **Admin: site** | `list_members`, `list_feedback` | site admins |
| **Invitations** | `invite_member`, `invite_guest` (to one property, optionally naming their stay) | members and admins, as on the site. **Never an administrator's invitation**: that stays on the site, with a strong session. Guests: none |
| **A property's status** | `set_property_status` (active, maintenance, retired) | that property's admins and site admins |
| *On the site only* | Changing roles, turning accounts off or on, resetting sign-ins | no tool |
| **Family history** | `search_directory`, `get_person`, `search_family_history` (stories, timeline, tree) | members. **Guests: none**, because the site closes the directory, tree, stories and timeline to guests |
| **Property edits** | `add_property_how_to`, `update_property_how_to`, `add_property_contact`, `update_property_contact`, `add_reminder` | members and admins, attributed "via <agent>". Guests: none |
| **Feedback** | `submit_feedback` | members and admins |
| **Finances** *(slice 4)* | see "Finance tooling scope" | the owner, plus people the owner has shared with, as on the site |
| **Trust documents** *(slice 5, replaces PRD 07)* | `list_trust_documents`, `search_trust`, `get_trust_document_text` (audited, with confirmation). They serve [40](40-trust-document-vault.md) slice 5's approved summaries and facts plus page text. | people with a PRD 40 grant or managers, as on the site. **Agents need a separate, unticked per-agent trust opt-in** at consent (strong session), the same shape as finance. Every read lands in `trust_document_events` |

**Guest calendar rule (built in s1b, finished in s1c).** A guest sees the stays they requested and the stay their own current `property_guests` grant names (`booking_id`), at that same property, through `my_stays()`: property, dates and status. They read no booking row they didn't request.

## Monolith vs. separate connectors

**Recommendation: one connector (agreeing with Dan's instinct).**
- **Common practice:** products with one data model and one login ship **one** connector. Notion, Linear, Asana, and Atlassian (Jira + Confluence in a single connector) all do this. Separate connectors appear where the products are genuinely separate apps with separate accounts, which is why Google ships Gmail, Calendar and Drive as distinct connectors. Our site is one app, one login and one permission system.
- **For users:** every connector is its own "add connector, sign in, approve" ritual, per agent app. Three connectors times two agents is six setups for Dad, versus two.
- **The real cost of a monolith is tool count.** Agents choose tools less reliably when they're shown a long list. Role filtering keeps a member's list to about 15 tools and an admin's to about 22. Write crisp descriptions and avoid near-duplicate tools.
- **Escape hatch:** the same server can expose a section at its own URL later (for example `/api/mcp/finance`) with no new code paths, if a user ever wants to connect *only* their finances to some agent.

## Finance tooling scope (for slice 4, after 42)

Candidate tools, read-mostly. Each acts on the caller's own vault, or a vault section shared with them, exactly as on the site:
- `get_net_worth`: current totals plus a trend from balance-sheet snapshots.
- `get_balance_sheet` / `get_income_statement`: line items for a period.
- `list_finance_documents`: names, sections and dates. Opening a document goes through an audited signed-URL step.
- `search_finances`: searches the caller's approved facts and page text (decrypted in memory), returning cited snippets.
- `get_finance_document_text`: the decrypted page text of one document, for the agent to reason over. This is the "whole document" step: its own audit row and a destructive-style confirmation.

**No `ask_finance_question` tool and no site-side finance agent** (Dan, 2026-11-28). The connector serves data; **the user's own personal agent does the reasoning.** That keeps the site out of the LLM path for finance data (no prompts with figures leaving our server, nothing to log by accident) and avoids building a second agent. Anyone who wants to ask questions about their finances connects their agent.
- *Writes:* `add_balance_sheet_item` / `update_item` (two-step, revision-logged).

**Finance opt-in per agent (decided by Dan, 2026-11-28).** Parity still holds: an agent *can* have its user's finance access. But that's a separate, **unticked-by-default choice on the consent screen** ("Also let Muse see my finances"), and it can be changed later on the Connected Agents page. The user decides per agent; we don't cap it.
- Stored as `agent_finance_access` (owner, `client_id`, granted_at), owner-managed. **Creating it requires a strong session** (`is_strong_session()`: passkey or TOTP, PRD 42 §1).
- **Enforced in RLS**: PRD 42's `can_read_personal_finance()` admits an agent token (one carrying `client_id`) only when a matching `agent_finance_access` row exists. A per-call MFA step-up is impossible for an agent, so the opt-in, made at aal2, stands in for it. **Verify during build** what `aal` Supabase's OAuth server puts in issued tokens, and make sure an agent token never satisfies the aal2 branch by accident.
- **The owner is emailed the first time an agent reads finances**, and agent finance reads appear in PRD 42's weekly digest.
- **Summaries by default**: finance tools return figures and summaries. Fetching a whole document is a separate tool (`get_finance_document_text`) with its own audit row and a destructive-style confirmation prompt.
- Every finance tool call is audited in PRD 42's event log as well as here.

## Audit and control

- **`agent_tool_calls`** is append-only, with insert and owner-select policies only. Each row records the profile, `client_id`, tool, an argument hash, result status and timestamp. The statuses are `ok`, `preview`, `repeat` (already done, nothing changed), `refused` and `error`.
- Site admins can read **summary counts only** (calls per day). The details stay with the user. Writes also appear in `revisions`, with the agent's id and name (`via_client_id`, `via_agent`).
- The **Connected Agents** page (user menu) shows each agent with when it was connected and last used, the user's own call log, and a **Disconnect** button that revokes the agent's sessions.

## Build slices

1. **Slice 1a: plumbing and the connection test (de-risk first).**
   - Supabase OAuth server, the consent page (no opt-in boxes yet), and the `/api/mcp` route with `withMcpAuth`, audience check and protected-resource metadata.
   - **`whoami` only**, plus the audit table and Connected Agents page with Disconnect.
   - **Then connect from Claude, Duet and Muse** before building any more tools. If Muse can't complete OAuth, everything after this is still worth building for the other agents, but Dan should know early.
2. **Slice 1b: read tools.**
   - Property, calendar, family-history and how-to search tools, role-filtered.
   - The guest-calendar RLS change.
   - Shared query logic is factored out of existing `actions.ts`/page files. **This touches the property and calendar pages, so start after 41 slice 1 has merged** (it also edits the property page), or coordinate with it.
   - `get_property` includes video summaries once 41 slice 2 exists. Until then it returns titles and links.
3. **Slice 2: writes and booking approval**, split in two (2026-12-26). **Claude Security plugin scan before each ships.**
   - **Slice 2a: bookings.** `request_booking`, `cancel_my_booking`, `approve_booking`, `decline_booking`.
   - **Slice 2c: agents change things only through the connector.** Ships before 2b.
   - **Slice 2b: property edits, reminders and feedback.** One section of the how-to or house rules at a time, contacts (no deleting), `add_reminder`, `submit_feedback`.
4. **Slice 3: site-admin tools**, after 2a and 2b. Includes inviting a guest to a stay and setting a property's status (Dan, 2026-12-26). Changing roles, deactivating people and resetting sign-ins stay on the site only.
5. **Slice 4: finances**, after 42 slices 1–3 and 44. Adds the consent opt-in box (strong session) and `agent_finance_access`.
6. **Slice 5: trust documents**, after 40 slices 4–5. Adds the trust opt-in box. **Replaces PRD 07** (Dan, 2026-11-28).

## Pre-flight decisions

| Decision | Status |
|---|---|
| Agent permissions = user permissions | ✅ Dan, 2026-11-28; since 2026-12-27, changes only through the connector's tools (principle 1) |
| One connector | ✅ Dan, 2026-11-28 (pending any objection to the reasoning above) |
| No personal access tokens; Muse via OAuth, then the Meta program | ✅ Dan, 2026-11-28 |
| Guests can connect, with the scoped property and calendar reads above | ✅ Dan, 2026-11-28 |
| Finance access is a separate per-agent opt-in at consent (strong session, via 44), enforced in RLS, with first-read email | ✅ Dan, 2026-11-28 |
| Supabase OAuth server (beta) | Recommended. If it breaks, pause the connector rather than add a service key. |
| Guest property reviews | **Separate small PRD (45)** if wanted. It's a new site feature (table, UI, moderation) before it's a tool. See below. |

**On guest reviews:** the site has no reviews today. Reviews would be a `property_reviews` table (stay, rating, text, author) with a page section and an edit/remove policy, plus a `write_review` tool here. Guests can't write anything except feedback today, so this widens guest write access a little. It's worth its own short PRD so the moderation question (who can hide a review?) gets decided.

## Verification recipe

- **Parity suite:** for a guest, a member, a property admin and a site admin, every tool returns exactly what that user sees in the browser (compare row counts and IDs).
  - A guest sees only granted properties and their own bookings.
  - A non-admin can't approve.
  - A wrong `aud` gets 401; a deactivated user is refused.
  - The audit log is append-only.
  - Trust opens via an agent appear in `trust_document_events`.
- **Connection tests:** Claude custom connector, Duet, and Muse, documenting each one's exact setup steps for the family how-to page.
- `tsc`, `eslint` and `next build` must all pass.

## Likely file layout

```
src/app/api/mcp/[transport]/route.ts
src/app/.well-known/oauth-protected-resource/route.ts
src/app/oauth/consent/page.tsx
src/app/(app)/settings/agents/page.tsx
src/lib/mcp/{auth,registry,audit}.ts
src/lib/mcp/tools/{account,properties,calendar,admin,history,wiki,finance}.ts
supabase/migrations/<ts>_agent_connector.sql   # agent_tool_calls, guest booking read widening, token hook
```

New dependencies: `mcp-handler`, `@modelcontextprotocol/server`, Zod 4 (check the repo's current Zod first).

## Out of scope

Personal access tokens, any service-role path, agents acting for someone other than the signed-in user, agent-to-agent messaging, and a public connector directory listing.

## Implementation

### Slice 1a (PR #73, built 2026-12-13)

**What shipped**
- **`/api/mcp`** ([src/app/api/mcp/route.ts](../src/app/api/mcp/route.ts)): `mcp-handler` 2.5 (`createMcpHandler` + `withMcpAuth`, `required: true`). Built per request, because the tool list depends on the caller's role. Every tool gets a Supabase client carrying the agent's own bearer JWT ([src/lib/mcp/auth.ts](../src/lib/mcp/auth.ts) `supabaseForToken`), so RLS is the guarantee. No service-role key.
- **Token verification** (`verifyAgentToken`): signature and expiry through `auth.getClaims()` (Supabase JWKS, cached per instance), then issuer = `<SUPABASE_URL>/auth/v1`, `role = authenticated`, not anonymous, `client_id` and `session_id` present, and **`aud` includes `mathieson-family-connector`**. Then `agent_token_live()` as the agent's own user. Any failure is a generic 401 with `resource_metadata` pointing at the metadata below.
- **Protected-resource metadata** (RFC 9728) at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/api/mcp`, both naming `<origin>/api/mcp` as the resource and Supabase Auth as the authorization server.
- **Registry** ([src/lib/mcp/registry.ts](../src/lib/mcp/registry.ts)): `defineTool` (roles, annotations, Zod input, structured JSON output) and `registerTools` (role filter). Every call that reaches a tool writes one audit row; **if the row can't be written the call answers with an error** (fail closed). An unknown tool name or a malformed `tools/call` is rejected by the SDK before any tool runs, and writes nothing. Slice 2a decided to leave it that way (see there). `openWorldHint: false` on every tool. Server instructions tell the agent results are data, not instructions.
- **`whoami`** ([src/lib/mcp/tools/account.ts](../src/lib/mcp/tools/account.ts)): name, email, role, and the connection's `client_id`, read through RLS.
- **Consent page** `/oauth/consent` ([src/app/(auth)/oauth/consent/](../src/app/(auth)/oauth/consent/page.tsx)), in the calm `(auth)` layout: "<Agent> wants to act as you", what Allow means, that it's recorded and can be disconnected, "only allow this if you started connecting it yourself", and **the host it will send you back to** (because dynamic registration lets any app pick any name). Allow / Don't Allow call `approveAuthorization` / `denyAuthorization` server-side. An already-consented request redirects straight on.
- **Sign-in round trip**: a signed-out member who lands on the consent page goes to `/login`; `proxy.ts` remembers the consent URL in a 15-minute httpOnly cookie (`fam_consent_return`) that only ever accepts `/oauth/consent?authorization_id=<id>` ([src/lib/auth/consent-return.ts](../src/lib/auth/consent-return.ts)). `/auth/callback` (email link, Google) and the login page's passkey path go back there. The consent decision clears it.
- **Connected Agents** `/account/agents` (user menu, members and guests): each agent with connected and last-used dates, a **Disconnect** button (`ConfirmButton`, `revokeGrant`), and the member's last 50 calls in plain English.
- **Migration** [20261213000001_agent_connector.sql](../supabase/migrations/20261213000001_agent_connector.sql): `agent_tool_calls` (append-only; insert only by an agent token for its own user, its own `client_id`, at `now()`; owner-select; restrictive `is_active`), `agent_call_counts()` (admins: calls per UTC day, nothing else), `agent_token_live()`, and `agent_access_token_hook()`.
- **Migration** [20261221000001_trust_no_agent_tokens.sql](../supabase/migrations/20261221000001_trust_no_agent_tokens.sql) (added in review): a restrictive "no agent tokens" policy on all seven trust tables and on `storage.objects` scoped to the `trust` bucket, true only for a token **without** `client_id`. Agent tokens get nothing from the trust vault, whether through `/api/mcp` or by calling Supabase directly; browser sessions are unchanged; other buckets are unaffected. It needs no authenticator app, so it doesn't wait on anyone's enrollment. 43 s5 replaces it with "no `client_id`, or an opted-in agent". The consent page tells people with trust access that the documents stay closed to agents.

**Decisions made during build**
- **What the OAuth server actually issues** (read from Supabase Auth's source, since its docs host is blocked from the build container): agent tokens are ordinary user JWTs with `client_id`, `scope`, Auth's usual `aal`/`amr` (method `oauth_provider/authorization_code`) and **`aud = "authenticated"`**. The RFC 8707 `resource` parameter is stored but does **not** change `aud`. The Custom Access Token Hook runs for OAuth tokens (sign-in and refresh) and may rewrite `aud`. So the hook makes `aud` an **array that keeps `authenticated`** (PostgREST and Storage behave exactly as before) and adds the connector audience. Most Auth endpoints already refuse OAuth-client tokens (only `GET /user` and `/oauth/userinfo` accept them), so an agent can't change the member's email or factors.
- **`aal` for agent tokens:** the agent gets a new session of its own, whose `amr` is `oauth_provider/authorization_code`, so it should read `aal1` whatever the member's browser session had (confirm by decoding the first real token in the connection test). Either way, PRD 44's `is_strong_session()` is already false for any token with `client_id`, so no agent can satisfy a strong-session policy by accident (answers the "verify during build" note in Finance tooling scope).
- **Live-session check on every request** (`agent_token_live()`): the token's session must still exist, belong to this user and this same OAuth client, not be past `not_after`, and the member must be active. So **Disconnect and deactivation take effect on the next call**, not when the access token expires up to an hour later.
- **The audience means "issued through the connector's OAuth flow with this member's consent"**, not "an app we vetted": dynamic registration lets anyone register a client. The consent page's return host is the defense there.
- **A failed role lookup refuses the request (503)** rather than defaulting to "member", which would have shown a guest the member tool list (found in re-review, 2026-12-21).
- **Arguments are hashed, never stored** (SHA-256 of canonical JSON). A member still sees that two calls asked the same thing.
- **Paths differ from "Likely file layout"**: `mcp-handler` v2 is stateless and route-agnostic, so the route is `src/app/api/mcp/route.ts` (no `[transport]`); Connected Agents sits beside Sign-In Security at `/account/agents` (already guest-allowed) rather than `/settings/agents`; the consent page uses the `(auth)` layout.
- **New dependencies:** `mcp-handler@2.5`, `@modelcontextprotocol/server@2.5`, `zod@4` (now a direct dependency; it was already in the tree).

**Verification**
- `tsc`, `eslint .` and `next build` pass.
- Trust no-agent-tokens suite (`supabase/tests/43-s1a-trust-suite.sql`): browser sessions keep read and write on all seven tables and both stub buckets; an agent token gets no read, insert, update or delete on any trust table and can't touch the trust bucket; other buckets are unaffected. All pass.
- Database negative suite, 30 checks, all pass on Postgres 16 with a stub `auth` schema ([evals/agent-connector/README.md](../evals/agent-connector/README.md)).
- End-to-end through `next start` with a mock Supabase and real ES256 tokens, 22 checks, all pass: every bad-token case gets 401, a failed role lookup gets 503 with no tool list, a valid token sees exactly `[whoami]`, one audit row is written, both metadata documents are right, and the consent sign-in round trip sets the cookie only for the consent page.
- On prod (Dan, 2026-12-25): Claude and Muse each completed sign-in and answered "who am I". Steps and what's still unconfirmed are under Connection tests below.

**Owner steps before the connection tests** (in this order; all dashboard, no secrets in the repo)
1. Apply `20261213000001_agent_connector.sql` **and `20261221000001_trust_no_agent_tokens.sql`** to prod. The trust one must be live **before step 3**: once dynamic registration is on, any app can ask a member for consent. While in the dashboard, check Settings → JWT Keys: the **current signing key should be asymmetric** (ECC or RSA). With the legacy HS256 secret, `getClaims()` can't verify locally and falls back to Auth's `GET /user`, which Supabase accepts OAuth tokens on only *temporarily*; when that changes, every agent call would start failing (closed, but broken).
2. Authentication → Hooks → **Customize Access Token** → Postgres function `public.agent_access_token_hook`. Until this is on, `/api/mcp` refuses every token (fails closed).
3. Authentication → OAuth Server: authorization path **`/oauth/consent`** (Site URL must be `https://www.mathiesonfamily.app`), and **dynamic client registration on**.
4. Add the connector in Claude (Settings → Connectors → Add custom connector → `https://www.mathiesonfamily.app/api/mcp`), sign in, Allow, ask "who am I on the family site?". Check the call on Connected Agents, Disconnect, and confirm the next call fails. Then Duet, then Muse. Record each app's exact steps here for the family how-to page.

**Open follow-ups**
- ~~The vaults before 40 s4.~~ **Closed in review (2026-12-21)** by `20261221000001_trust_no_agent_tokens.sql` above, in the database rather than by asking trust managers not to connect an agent. The finance vault (42) starts with `is_strong_session()` in its policies, which agent tokens never satisfy.
- ~~Disconnect and direct REST access.~~ **Closed in s1b**: `is_active()` requires a live session for any agent token, so Disconnect applies everywhere at once.
- **Copy honesty (review, 2026-12-21).** The consent page and Connected Agents say what's actually true: the site lists what an agent does *through its connection*, not everything a token's holder could do. Agent names are clamped to 60 characters ([src/lib/mcp/client-name.ts](../src/lib/mcp/client-name.ts)), since any app picks its own name (up to 1,024 characters). A failed activity-log load now says so instead of "Nothing yet".
- ~~Writes should record the audit row before acting, or in the same transaction.~~ **Closed in s2a**: same transaction. Read tools keep recording after.
- **CSP `form-action`** ([next.config.ts](../next.config.ts), PRD 28, still report-only): Allow and Don't Allow are a server-action form whose redirect goes to the agent's own site. With JavaScript on, that's a client navigation and `form-action` doesn't apply. A no-JavaScript submit is a real form POST whose redirect chain Chrome checks against `form-action`, so it would be blocked once enforcement flips. Decide at the flip: accept it (JS is required site-wide in practice) or render the consent buttons as plain links.
- An admin view of `agent_call_counts()` (the function exists; no page shows it yet).

### Connection tests (prod)

| App | Result | Steps |
|---|---|---|
| **Claude** | ✅ connected, answered "who am I" (Dan, 2026-12-25) | claude.ai/customize/connectors → **+ Add** → **Add custom connector** → `https://www.mathiesonfamily.app/api/mcp` → OAuth with **Automatic** registration → sign in → **Allow** on our consent page |
| **Muse** | ✅ connected, answered "who am I" (Dan, 2026-12-25) | In a chat, ask it to add a custom connector and give it the same address. It shows a "Secure credentials store / Add custom connector" sheet with the hosts filled in → **Add** → sign in → **Allow** |
| **Duet** | ✅ works with the connector (Dan, recorded 2026-12-29) | None: it picks up the connector already added in Claude |

**Disconnect:** ✅ confirmed on prod. After disconnecting an agent on Connected Agents, its next request was refused (Dan, recorded 2026-12-29).

**Longer connections:** ✅ confirmed on prod. An agent still worked more than an hour after connecting, without signing in again (Dan, recorded 2026-12-29).

### Slice 1b (PR #81, built 2026-12-25)

**What shipped**
- **Nine read tools**, all `readOnlyHint`, each audited through the same registry as `whoami`:

| Tool | Reads what this page reads | Who |
|---|---|---|
| `list_properties` | Properties | everyone |
| `get_property` (slug, id or name) | the property page: notes, Wi-Fi, key info, how-to, guidelines, contacts, how-to videos as title and link, with approved steps (41 s2) | everyone |
| `search_how_to` | the same, searched across properties, with videos' approved steps and transcripts (41 s2) | everyone |
| `get_video_transcript` | a video's transcript, a part at a time (41 s2) | everyone |
| `get_calendar` | Calendar, plus reminder notes from each property's calendar page (Dan, 2026-12-25). Guests: only the stay they're on, as property and dates | everyone |
| `get_availability` | the property's calendar. Guests: booked dates only | everyone |
| `list_pending_requests` | the requests waiting for approval, with their notes: the Admin page for a site admin, their properties' calendar pages for a property admin | site and property admins; anyone else is refused |
| `search_directory`, `get_person` | the directory, a person's page, their tree page | members, admins |
| `search_family_history` | stories, timeline, tree | members, admins |

- **One set of queries for pages and tools.** The property-page refactor this line owned: [src/lib/properties.ts](../src/lib/properties.ts), [src/lib/calendar.ts](../src/lib/calendar.ts) and [src/lib/family-data.ts](../src/lib/family-data.ts) hold the reads and visibility rules, and both the pages and [src/lib/mcp/tools/](../src/lib/mcp/tools/) call them. A tool uses the caller's own token, never a service-role key.
- **Migration** [20261225000001_agent_disconnect_and_guest_stays.sql](../supabase/migrations/20261225000001_agent_disconnect_and_guest_stays.sql):
  - `agent_session_ok()`: true for a token with no `client_id`; for an agent's, true only while its session exists for that member and client. `is_active()` and `is_admin()` require it, and `agent_token_live()` is now "has a `client_id`, and is active". **Disconnect and deactivation therefore apply to every table and storage bucket at once.**
  - The older "active only" policies call `(select is_active())`, as the newer ones do, so it runs once per statement.
  - The guest calendar rule, since replaced by s1c's `my_stays()`.

**Decisions made during build**
- **Wi-Fi passwords and door, gate and alarm codes go to the agent** (Dan, 2026-12-25). `get_property` and `search_how_to` return the page's text in full.
- **People's contact details stay on the site** (Dan, 2026-12-25). Directory tools return no phone number or email, only `page_url` and whether the page has a phone number. Searching for a number or email finds no one. A *property's* contacts (caretaker, plumber) do come with phone and email, as on its page.
- **Pending requests moved here from slice 2** (Dan, 2026-12-25), read-only, for the people who approve them on the site. Their notes come with them. Property admins have the member role, so members see the tool listed and are refused. Approving and declining stay in slice 2.
- **Narrower than the page on purpose:** no notes on stays in `get_calendar`, no full birth or death dates (years only), no photo files or signed links, no list of who has access to a property, no video descriptions. Calendar tools refuse dates outside the site's own window of six months either way.
- **No recursion:** `agent_session_ok()` reads only the JWT and `auth.sessions`, and calls none of the functions that call it.
- **Cost**, on 20,000 photo rows: 133 ms on the old policies, 68 ms (browser) and 73 ms (agent) on the new ones. The extra check is about 10 to 20 µs per call, and the subselect makes it one call per statement.
- **Still answers a disconnected token:** a few `security definer` functions that only tell a caller about themselves (such as `has_verified_authenticator()`). Signed file links already handed out run to their own expiry.

**How guest invites tie to bookings.** `property_guests.booking_id` names the stay. Hosts set it from s1c on (below). A grant is one row per guest per property, so it names one stay at a time.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint .` and `next build` pass.
- **Parity: 220 checks, all pass**, for a guest, a member, a property admin and a site admin. Real PostgREST and every migration on Postgres 16, with the built site in front. Each tool's ids are compared with the page rendered for the same person. Also covered: wrong audience, browser token, deactivated person, disconnected agent, agent tokens used directly against the database (trust and My Finances tables are empty), one audit row per call.
- **Database suite** (`supabase/tests/prd43-s1b.sql`): 50 checks, all pass.
- Slice 1a's suites still pass, and the other suites in `supabase/tests` print the same results with and without the migration.

**Rollout:** apply the migration, then deploy. The live app keeps working in between: it calls the same functions, and browser sessions get the same answers. The new Disconnect wording ("Its access ends right away") relies on the migration.

**Open follow-ups**
- ~~Let a host pick the stay when inviting a guest.~~ Built in s1c.
- ~~`get_availability` should return the property's status.~~ **Closed in s2a.**
- Arguments the MCP SDK rejects (a malformed id, say) never reach a tool, so they aren't audited. **Decided in s2a:** they stay that way.

### Slice 1c (PR #82, built 2026-12-25): which stay a guest is on

**What shipped**
- **"Which stay?"**, optional, wherever a guest is invited: the property page's Add a Guest form, `/invite` and `/admin`. It lists that property's current and upcoming stays, approved or awaiting approval, by dates and who booked. One control: [stay-select.tsx](../src/components/stay-select.tsx); one list: `fetchStayOptions()`.
- **Pick a Stay / Change Stay** beside each guest on the property page, so a returning guest can be moved to their next stay.
- **"Your stay"** on the guest's calendar page: arrive and leave dates, and whether they're still waiting for approval. The connector's `get_calendar` gives a guest the same.
- **Migration** [20261226000001_guest_stay.sql](../supabase/migrations/20261226000001_guest_stay.sql): `invitations.grant_booking_id`, which `handle_new_user()` carries to the grant; members and admins may update `booking_id` on a grant and nothing else; a stay must be at the grant's own property; `my_stays()`.

**Decisions made during build**
- **A guest never reads the booking row.** It also holds the host's name, notes and guest count, which PRD 15 keeps from guests. `my_stays()` returns property, dates and status, the same approach as `property_busy_ranges()`.
- **Any member can link a guest to any stay at the property**, the same trust as adding the guest.
- A cancelled or declined stay disappears for the guest. Their access to the property stays until someone revokes it.

**Verification:** `supabase/tests/prd43-s1c.sql` (23 checks), `prd43-s1b.sql` (52) and the parity run (222) pass; the other suites print the same results as before; the picker, the invite forms and the guest's page were walked in a browser on desktop and phone sizes against a scratch database.

**Rollout:** after s1b. Apply the migration, then deploy: the new pages need the new column and `my_stays()`.

**Open follow-ups**
- One stay per guest per property. A guest with two upcoming stays sees only the one picked.
- The invitation email doesn't mention the dates.

### Slice 2a (PR #83, built 2026-12-26): booking tools

**What shipped**

| Tool | Does what this does on the site | Who |
|---|---|---|
| `request_booking` | the request form on a property's calendar page | members, admins |
| `cancel_my_booking` | Cancel on your own stay | the person who booked it |
| `approve_booking` | Approve | site admins, and admins of that property |
| `decline_booking` | Decline, with an optional note | the same |

- Guests get none of them. A member sees the approve and decline tools listed (property admins have the member role) and is refused.
- **One set of rules for pages and tools.** `change_booking()` in the database decides who may do what, conflicts, peak dates and closed homes, and writes the booking and its history entry. The page reaches it through `save_booking()`, an agent through `agent_booking()`. The emails and page refreshes that follow are one function too: [src/lib/booking-changes.ts](../src/lib/booking-changes.ts).
- **Two steps**, for all four ([src/lib/mcp/two-step.ts](../src/lib/mcp/two-step.ts)). The first call returns a preview and a `confirm_token`. The same call with the token makes the change.
- **`get_availability` returns the property's status.** A retired home has no free dates.
- **A decline can carry a note**, from the page or an agent. It's saved in `bookings.decline_note` and shown in the email as the reason.
- **"via <agent>"** is recorded on every history entry an agent makes, by a trigger that reads the agent from the token. Approvals and declines have a history entry too, so that's where who did it, and through what, is found.
- **Connected Agents** has plain labels for the four tools, and for "Preview only, nothing changed" and "Already done, nothing changed".
- **Migrations** [20261227000001_agent_bookings.sql](../supabase/migrations/20261227000001_agent_bookings.sql) (on prod) and [20261227000002_booking_closed_homes.sql](../supabase/migrations/20261227000002_booking_closed_homes.sql) (not yet): the closed-home rules on the bookings table and on approving, and requests taking turns.

**The pattern for every agent write (2b follows this)**
- **The database enforces it, not the route.** One database function per kind of write checks the confirmation, makes the change, writes the history entry and logs the call **in one transaction**. If the log row can't be written, nothing is.
- **An agent's token can't write the table directly.** Restrictive policies on `bookings` and `revisions` send agent writes through that function. Slice 2c does the same for every other table, so 2b adds its tool names to `is_agent_write_tool()` and its functions to the list in `supabase/tests/prd43-s2c.sql`.
- **A confirmation** is random and stored only as a hash. It's bound to the person, the agent, the tool, the exact arguments and the state the preview described. It lasts ten minutes and works once. If anything it described has changed, the agent has to preview again.
- **A repeat of a confirmed call is safe**: it returns the first result as `repeat` and changes nothing.
- **What the database can't guarantee:** that the person was asked (an agent can make both calls), or that the emails were sent (below).
- **Text people wrote comes back set apart**, as `{written_by, text}`, never mixed into the site's own wording.

**Decisions made during build**
- **Previews for all four**, not just cancel and decline (Dan, 2026-12-26).
- **Closed homes, on the site and for agents** (Dan, 2026-12-26): a retired home can't be booked, and a request at a home in maintenance always waits for an admin. The bookings table holds to both (`enforce_booking_transitions()`, beside the peak-date rule), whatever writes to it. A request made before a home was retired can be declined, not approved (Dan, 2026-12-26). Stays already approved there stand, and can be edited or cancelled. A retired home's calendar page shows its calendar and a message, with no form.
- **Emails** are the site's own, to the same people, and don't mention the agent. The app sends them after the change commits, at most once per confirmation, claimed with `agent_claim_emails()`. If the answer to the first call was lost, a repeat within the hour sends them if they hadn't gone. If sending fails, the stay stands and the agent is told, the same best effort as the site.
- **Agents can't request a stay that starts before today** (Pacific time). The site leaves this unchecked, so a member can still record a past stay there.
- **`cancel_my_booking` is for your own stays only**, even for an admin.
- **Asking again for exactly the dates you already hold is refused** for an agent, so a second conversation can't book the same stay twice. Requests for one property take turns, so this holds when two arrive at once.
- **Calls the MCP SDK rejects are not logged**: an unknown tool, a malformed id. They never reach a tool, so they read and change nothing, and logging them would let an app fill a member's log with noise. A call that reaches a tool and is refused is logged as `refused`.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint` and `next build` pass.
- **Bookings run** (`bookings.mjs`): 223 checks, all pass. For a guest, a member, a property admin and a site admin, the same action through a tool and through the site's own server action leaves the same rows and the same emails. Also: someone else's stay, a property they don't run, overlapping, peak and past dates, closed homes, a used, expired, altered or borrowed confirmation, a repeated call, several confirmations at once, a disconnected agent, a deactivated person, and a failed log (nothing written). Emails go to a local outbox; none is sent.
- **Database suite** (`supabase/tests/prd43-s2a.sql`): 111 checks, all pass.
- The parity run (222) and the end-to-end run (22) pass, and slice 1a's two database suites. Ten older suites in `supabase/tests` print the same results with and without the migration.
- Walked in a browser against a scratch database: declining with a note at phone size, the maintenance hint, a retired home's calendar.
- **Claude Security scan** of this branch's changes ran on 2026-12-27 (medium effort, all 32 changed files), and everything it raised is resolved.

**Rollout:** the first migration is already on prod (2026-12-27, per the review of PR #83). Next: **deploy, then apply `20261227000002_booking_closed_homes.sql`.** Each step was run on a scratch database. The build on `main` works on the first migration. The new app works on the first alone (parity 222, bookings run 211) and on both (222 and 223). In the other order, a member's request at a home in maintenance would be refused until the deploy, because the older app doesn't know to send it to an admin. Until the second migration is in, a request at a retired home can still be approved, and the table's own closed-home rules aren't on.

**Open follow-ups**
- No tool changes a stay's dates: cancel and ask again, as on the site.
- Nothing on the site shows "via <agent>" beside a booking's history yet, because no page shows that history.

### Slice 2b (PR #84, built 2026-12-27): property edits, reminders and feedback

**What shipped**

| Tool | What it does | On the site |
|---|---|---|
| `add_property_how_to` | adds text to the how-to or house rules: at the end of a named section, or as a new section at the end of the field | the property's edit form |
| `update_property_how_to` | replaces the text of one named section | the same |
| `add_property_contact` | adds a contact | Add a contact |
| `update_property_contact` | changes only the details it's given; an empty one is cleared | Edit a contact |
| `add_reminder` | adds a reminder | Add a reminder |
| `submit_feedback` | sends feedback, with the same emails | Send Feedback |

- For members and admins. Guests get none of them.
- They follow the pattern set in slice 2a: preview, then the same call with the confirmation; the change, its history entry and the log row in one transaction; "via <agent>" in history; a repeat changes nothing and sends nothing.
- **No tool deletes anything, or replaces or clears a whole field.** That's enforced in the database: an agent's token can't write any table directly (slice 2c), only through `agent_change()`. Browser sessions aren't affected.
- **One set of rules for pages and tools.** Adding and editing a contact, adding a reminder and sending feedback run the same database function from the page (`save_change()`) and from an agent (`agent_change()`).
- **Migration** [20261228000001_agent_property_edits.sql](../supabase/migrations/20261228000001_agent_property_edits.sql), on prod since 2026-12-27.

**How sections work**
- A section is a heading and the text under it, up to the next heading of any size. A smaller heading inside it is its own section, and keeps its text.
- The database finds headings the way the site's Markdown renderer does, so a `#` inside a code block isn't one. Names match without regard to case, spacing, emphasis or a final colon.
- If a name matches more than one section, or none, the tool refuses and lists the sections there are.
- Everything outside the edited section stays the same, byte for byte, including line endings. An edit that would change what any other heading is (an unclosed code block, say) is refused.
- A new section takes the size the field's other sections use, or `##` in an empty field.
- The preview has the exact text to be saved, its field and section and, for an update, the text it replaces. If that field changes before the confirmation, the tool refuses and asks for a new preview. Changes to other fields don't matter.

**When a form on the site is open while the page changes** (Dan, 2026-12-27)
- The property form, the contact forms and Smart Intake's review forms each send what they opened with. The server saves only the fields the person changed, so an agent's edit, or another person's, stays.
- If one of the fields they changed has changed since, nothing is saved. The form names it and keeps everything they typed.
- The check and the write can't be split by another change: a property is written only if the row is still as it was checked, and a contact is locked.
- The pieces to reuse: [form-merge.ts](../src/lib/form-merge.ts) and [opened-with.tsx](../src/components/opened-with.tsx). Editing a reminder still saves its whole form; no agent tool edits one.

**Decisions made during build**
- **The rules for sections are in the database, not the route**, so they hold however an agent's token is used.
- **An identical contact, reminder, piece of feedback or added text is refused** for an agent, so a second conversation can't add it twice, even at the same moment: adds take turns.
- **Feedback has no history entry**, as on the site: members can read history, and only admins and the sender can read feedback.
- Added text can be up to 20,000 characters. Saved Markdown goes through the site's one renderer, which shows raw HTML as plain text and removes unsafe links, whoever wrote it.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- **Edits run** (`edits.mjs`): 200 checks, all pass. Guest, member, property admin and site admin, through the tool and through the site where both exist, and saving a form that was open while the page changed.
- **Open forms run** (`open-forms.mjs`): 14 checks in a real browser, all pass. The edit form, a contact and Smart Intake, each while the page changes underneath.
- **Database suite** (`supabase/tests/prd43-s2b.sql`): 141 checks, all pass.
- **Headings test** (`prd43-s2b-headings.mjs`): about 90,000 random documents compared with the site's Markdown parser. One differs (an empty bullet straight after indented code that follows a quote).
- The parity run (222), bookings run (223) and end-to-end run (22) pass, and slice 1a's two database suites. Slice 2c's suite (172) and run (69) pass, with this slice's two functions on their lists. The other suites in `supabase/tests` print the same results with and without the migration.
- **Claude Security scan** of this branch's changes ran on 2026-12-27 (medium effort, all 37 changed files), and everything it raised is resolved.

**Rollout:** after slice 2a's two migrations and slice 2c's, apply this one, **then** deploy. The live app keeps working in between: `main`'s build (with 2a and 2c in it) was run on the new schema. Its three runs passed (222, 223 and 65), and contacts, reminders, feedback and the property form all saved. The new app needs the migration first, or no contact, reminder or feedback can be saved. A property form left open across the deploy asks for a reload when it's saved.

### Slice 2c (PR #85, built 2026-12-27): agents change things only through the connector

**The rule:** an agent's token (one carrying `client_id`) reads what its person can, and changes things on the site only through the connector's own functions. Browser sessions are unaffected.

**One exception, for files, since [PRD 47](47-agent-photos-and-videos.md) slice 1.** An agent's token adds and deletes files only at the exact paths of a photo it has reserved, and never replaces one. The site has no key of its own for storage, so the tool moves the photo with the agent's token. What enforces what:
- **Storage and the database** enforce who, which paths, the size and the type. The photo's row, history and log are written only by `agent_change()`.
- **The site's server** converts and resizes the photo and removes its metadata, as the browser does for a photo added on the site.

**What shipped**
- **Migration** [20261227000003_agent_writes_through_connector.sql](../supabase/migrations/20261227000003_agent_writes_through_connector.sql), on prod since 2026-12-27.
  - Restrictive insert, update and delete policies on the 23 tables that take a person's changes and didn't have the rule yet, following slice 2a's pattern.
  - The same on files, in every bucket.
  - `revoke_user_sessions()` and `redeem_recovery_code()` answer a person's own sign-in only.
- **Already covered**, so left as they are: the trust vault (no agent tokens), My Finances, recovery codes and the admin sign-in reset (strong session only), calendar links and `save_booking()` (their own check).
- **What an agent may still write:** its own activity log (`agent_tool_calls`), and changes through `agent_booking()` and `agent_claim_emails()`.
- **The site's pages are for people.** An agent's token in a session cookie counts as signed out ([src/lib/supabase/person-cookies.ts](../src/lib/supabase/person-cookies.ts)), in `proxy.ts` and in every server-side client. `/api/mcp` reads the Authorization header, so it isn't affected.
- **The consent page and Connected Agents** say what an agent can now do.

**The test that keeps the rule: `supabase/tests/prd43-s2c.sql`.** It reads the database itself, not a list, and fails when a table, view, bucket or function that a signed-in person can change something through is neither closed to agents nor one of three listed exceptions. Then it tries every one, as a guest, a member, a property admin and a site admin. **Run it with any migration that adds a table, a view, a bucket or a function.** A new agent write adds its function to the list, with the reason.

**Decisions made during build**
- **Its own policy names** ("agent tokens add / change / delete nothing"), so slice 2b's migration applies after this one, or before it, without a clash. Where both cover a table, they say the same thing.
- **Files are covered in the database**, where Supabase Storage checks each upload, replacement, move and delete.
- **Account changes** (email, password, second factor, passkeys) are Supabase Auth's own endpoints, not our database. Auth's published source refuses an OAuth client's token on all of them (see slice 1a).

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint` and `next build` pass.
- **Database suite:** 166 checks, all pass. 376 attempts per person on tables and files, plus each function.
- **Browser sessions:** 1,568 attempts by the four people's browsers give identical results before and after the migration.
- **The guard was tested** by adding a table, a table without row security, a view, functions of three kinds and a second version of an existing one, and by dropping or weakening a policy. It failed each time and named the gap.
- **Through the API and the site** (`writes.mjs`): 65 checks, all pass.
- Parity (222), bookings (223) and end-to-end (22) runs pass. The eleven other suites in `supabase/tests` for a full schema give the same results with and without the migration, and slice 1a's two pass.
- With slice 2b's migration on top, its own suite passes, and this one names 2b's two functions as the lines to add.
- **Claude Security scan** of this branch's changes ran on 2026-12-27 (medium effort, all 13 changed files): no findings.

**Rollout:** after 2a's two migrations, apply this one, then deploy. The live app keeps working in between: the build on `main` (with 2a in it) passed its parity (222) and bookings (223) runs on the new schema. If 2b's migration reaches prod first, rename this one to sort after it.

**Open follow-ups**
- Not tried against a real Supabase Storage or Auth: the local checks cover the policies those services apply.

### Slice 3 (PR #86, built 2026-12-27): site-admin tools

**What shipped**

| Tool | What it does | Who | On the site |
|---|---|---|---|
| `list_members` | everyone with an account: name, role, branch, on or turned off, and what's unfinished in their setup | site admins | the Admin page |
| `list_feedback` | the feedback queue, each note quoted with who wrote it | site admins | Admin → Feedback |
| `invite_member` | invites a family member by email | members and admins | `/invite` and `/admin` |
| `invite_guest` | gives someone access to one property, optionally naming their stay | members and admins | the property page's Add a Guest form |
| `set_property_status` | active, maintenance or retired | that property's admins and site admins | the Admin page's status menu |

- **Who can use each matches the site** (Dan, 2026-12-27). Guests get none of them.
- **The three changes follow the pattern set in slice 2a**, through `agent_change()`: preview, confirmation, then the change, its history entry and its log row in one transaction.
- **One set of rules for pages and tools.** `/invite`, `/admin`, the property page and the agent all run `change_invitation()` and `change_property_status()`: the pages through `save_change()`, an agent through `agent_change()`.
- **Migration** [20261229000001_agent_admin_tools.sql](../supabase/migrations/20261229000001_agent_admin_tools.sql), on prod since 2026-12-28. It adds functions only: no table, column or policy changes.
- **Key files:** [tools/admin.ts](../src/lib/mcp/tools/admin.ts), [admin-data.ts](../src/lib/admin-data.ts) (the roster and feedback reads the Admin pages share), [invitations.ts](../src/lib/invitations.ts) (the invitation email).

**Inviting**
- **An agent can't invite an administrator** (Dan, 2026-12-27). The database refuses it for any agent's token, whatever the request says, and the tool has no role to give.
- **A guest who already has an account gets access at once; anyone else gets an invitation.** The preview says which, who gets access to what, for how long, and who is emailed. Access given at once sends no email, as on the site, and the preview says to tell them.
- "Has an account" goes by the address the person signs in with, for the page and the agent alike.
- **A stay has to be at the same property**, on every path. For an agent it also has to be current or upcoming.
- **An agent is refused, with the reason, when the person is already a member, already on that property's guest list, already invited, or has their account turned off.** Changing an account that exists is done on the site.
- **An invited guest gets the site's invitation email from an agent.** The property page still sends its sign-in link.
- Emails go out once, after the change, claimed with `agent_claim_emails()`. If one didn't send, the agent is told the invitation stands and how to send it from the site.
- **An invitation's token is never in an answer**, in the history or in what's kept for a repeat.
- **Administrators are told when an agent invites a member** (Dan, 2026-12-28; follow-up PR). Every active site administrator gets an email, the inviter included if they are one, one message each. It says who was invited, whose agent did it and what the agent calls itself, and how to undo it. Its only link is the Admin page.
  - Only for a confirmed `invite_member`. Not for a preview, a refusal, a repeat, a guest, or an invitation made on the site.
  - It goes out once, under the same claim as the invitation email (`agent_claim_emails()`), and neither email waits on the other. If it doesn't send, the invitation stands, it's logged, and the agent's answer says so (`notice_to_administrators`).
  - The preview says administrators are told, without their addresses. The agent's name comes from the invitation's history entry (`via_agent`), so there's no migration.
  - [`notifyAdminsOfAgentInvite()`](../src/lib/invitations.ts), [`agentInviteAdminNotice()`](../src/lib/email/security-email.ts).

**A property's status**
- The preview says what the new status means for bookings, counts current and upcoming stays and waiting requests, and lists the first 20. No booking changes and no one is emailed.
- If a stay is booked, approved or cancelled there before the confirmation, the agent has to preview again.

**Decisions made during build**
- **`list_members` has no email or phone**, following Dan's decision of 2026-12-25 that contact details stay on the site. It links to the Admin page.
- **Invitations, guest access and the Admin page's status menu now leave a history entry**, from the site too. Members can read the history, so an entry names the role and property, never an email address.
- **Invitations to one address take turns**, page and agent alike. A status change takes the lock a booking request takes, so none slips in under the old status.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint` and `next build` pass.
- **Admin run** (`admin.mjs`): 203 checks, all pass (244 with the notice to administrators). The same change through a tool and through the site's own action leaves the same rows, history and emails, for a member, a property admin and a site admin. Two previews confirmed at the same moment, by one person or two, make one change.
- **Database suite** (`supabase/tests/prd43-s3.sql`): 192 checks, all pass.
- **One plain `parity.sh`** passes from start to finish: parity (241), bookings (223), edits (200), admin (203) and writes (81). Open forms (14) and end-to-end (22) pass.
- **Slice 2c's suite** passes (187), with the new changes on its lists. What each person's browser can do, 1,744 attempts, is identical before and after the migration.
- The other suites in `supabase/tests` give the same results with and without the migration, and slice 1a's two pass.
- **Claude Security scan** of this branch's changes ran on 2026-12-28 (medium effort, all 30 changed files): no findings.

**Rollout:** apply the migration, **then** deploy. The live app keeps working in between: `main`'s build was run on the new schema, and its runs passed (222, 223, 200 and 69), as did inviting a member and a guest, letting a guest in, and setting a status. The new app needs the migration first, or no one can be invited and the Admin page's status menu won't save.

## Open follow-ups

- Dan's Meta developer-connector application.
- PRD 45 (property reviews) if wanted.
- Revisit when Supabase's OAuth server leaves beta.

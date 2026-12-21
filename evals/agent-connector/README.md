# Agent connector checks (PRD 43)

Two suites, both run locally, neither touches prod.

## 1. Database negative suite

`supabase/tests/43-s1a-negative-suite.sql` exercises the slice 1a migration:
`agent_token_live()` (live session, right client, not disconnected, not
past `not_after`, active member, malformed claims fail closed), the
append-only `agent_tool_calls` audit (own row only, own client only, no
backdating, no update or delete, browser sessions can't write, other members
and admins read no detail), `agent_call_counts()` (admins only), the
access-token hook, and the grants (anon reaches nothing; only
`supabase_auth_admin` runs the hook). It runs in one transaction and rolls
back.

On a bare Postgres 16:

```bash
createdb t43
psql -d t43 -v ON_ERROR_STOP=1 \
  -f supabase/tests/43-s1a-harness.sql \
  -f supabase/migrations/20261213000001_agent_connector.sql \
  -f supabase/tests/43-s1a-negative-suite.sql
```

The trust no-agent-tokens migration has its own suite, on stub trust tables
with deliberately open base policies:

```bash
psql -d t43 -v ON_ERROR_STOP=1 \
  -f supabase/tests/43-s1a-harness.sql \
  -f supabase/tests/43-s1a-trust-harness.sql \
  -f supabase/migrations/20261213000001_agent_connector.sql \
  -f supabase/migrations/20261221000001_trust_no_agent_tokens.sql \
  -f supabase/tests/43-s1a-trust-suite.sql
```

The harness stubs `auth.uid()`, `auth.jwt()`, `auth.sessions`, `profiles`,
`is_active()` and `is_admin()`. Expect `ALL PASSED` (30 checks).

## 2. End-to-end through `/api/mcp`

A mock Supabase (JWKS plus the few RPC and REST endpoints the route calls)
and real ES256-signed tokens, driven over MCP JSON-RPC against `next start`:

```bash
node evals/agent-connector/mock-supabase.mjs &
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_dummy npx next build
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_dummy npx next start -p 3043 &
node evals/agent-connector/run.mjs
```

It checks the 401s (no token, browser token, token without the connector
audience, wrong issuer, expired, bad signature, anonymous, anon role,
disconnected session, garbage), the 503 when the role lookup fails, that a valid token sees exactly `whoami`,
that `whoami` answers with structured data, that exactly one audit row is
written with hashed arguments, both metadata documents, and the consent
page's sign-in round trip. Expect `ALL PASSED` (22 checks).

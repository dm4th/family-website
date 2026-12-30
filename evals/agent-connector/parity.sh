#!/usr/bin/env bash
# Parity run (PRD 43 s1b): builds a scratch database with every migration, puts a
# real PostgREST and the built site in front of it, and compares each tool with
# the pages. Needs a local Postgres 16 (PGHOST, PGPORT, PGUSER) and a `postgrest`
# binary (POSTGREST=/path/to/it). SKIP_BUILD=1 reuses the last build made here;
# SUITES="edits" runs just that one; SUITES="open-forms" needs Playwright;
# LAST_MIGRATION=<prefix> stops the database at an earlier migration.
# REAL_STORAGE and STORAGE_NODE (see storage-server.sh) put a real Storage server
# there too, which SUITES="storage media" needs. LOGS=<folder> is where each
# server's log goes, /tmp by default.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/../.."
export LOGS="${LOGS:-/tmp}"
export PARITY_DB="${PARITY_DB:-p43_parity}"
"$root/supabase/tests/scratch-db.sh" "$PARITY_DB" ${LAST_MIGRATION:-}
psql -q -d "$PARITY_DB" -v ON_ERROR_STOP=1 -f "$root/supabase/tests/prd43-s1b-fixtures.sql"
[ -f "$here/keys.json" ] || node -e '
const { generateKeyPairSync } = require("node:crypto");
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" };
require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ privateJwk: privateKey.export({ format: "jwk" }), jwks: { keys: [jwk] } }));
' "$here/keys.json"
export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_dummy
cd "$root"
[ -n "${SKIP_BUILD:-}" ] || npx next build >"$LOGS"/p43-build.log 2>&1 || { tail -40 "$LOGS"/p43-build.log; exit 1; }
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
PGRST_DB_URI="postgres://authenticator@${PGHOST:-127.0.0.1}:${PGPORT:-5432}/$PARITY_DB" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon \
  PGRST_SERVER_PORT=3100 PGRST_JWT_SECRET="$(node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1])).jwks)' "$here/keys.json")" \
  "${POSTGREST:-postgrest}" >"$LOGS"/p43-postgrest.log 2>&1 &
if [ -n "${REAL_STORAGE:-}" ]; then
  "$here/storage-server.sh" "$PARITY_DB" 5000 >"$LOGS"/p43-storage.log 2>&1 &
  export STORAGE=http://127.0.0.1:5000
  for _ in $(seq 60); do curl -fs -o /dev/null "$STORAGE/status" && break; sleep 0.5; done
fi
node "$here/supabase-shim.mjs" http://127.0.0.1:3100 >"$LOGS"/p43-shim.log 2>&1 &
# The site asks a stand-in for YouTube, and can reach nothing else outside (fake-youtube.mjs).
# Email goes to the shim's outbox, never to anyone: a dummy key and a local address.
RESEND_API_KEY=re_test RESEND_BASE_URL=http://127.0.0.1:54321/resend RESEND_FROM_EMAIL="Test <test@test.local>" FEEDBACK_EXTRA_RECIPIENTS=intake@test.local \
YOUTUBE_OAUTH_CLIENT_ID=test YOUTUBE_OAUTH_CLIENT_SECRET=test YOUTUBE_CHANNEL_ID=UCtest-family YOUTUBE_REFRESH_TOKEN=test-refresh \
ANTHROPIC_API_KEY=test ANTHROPIC_BASE_URL=http://127.0.0.1:54321/anthropic \
NODE_OPTIONS="--import $here/fake-youtube.mjs" \
node "$root/node_modules/next/dist/bin/next" start -p 3043 >"$LOGS"/p43-next.log 2>&1 &
for _ in $(seq 60); do curl -fs -o /dev/null http://127.0.0.1:3043/login && curl -s -o /dev/null http://127.0.0.1:3100/ && break; sleep 0.5; done
for suite in ${SUITES:-parity bookings edits admin videos how-to captions writes}; do node "$here/$suite.mjs"; done

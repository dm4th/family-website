#!/usr/bin/env bash
# A real Supabase Storage server (PRD 47 s1) in front of a scratch database made
# with REAL_STORAGE set (supabase/tests/scratch-db.sh). Runs in the foreground.
#   REAL_STORAGE=<checkout of github.com/supabase/storage, npm ci done> \
#   STORAGE_NODE=<the Node version it asks for> storage-server.sh <dbname> [port]
# Files go to a new temporary folder, removed at the end. The keys are made up.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
db="${1:?database name}"; port="${2:-5000}"
: "${REAL_STORAGE:?a checkout of github.com/supabase/storage}"
files="$(mktemp -d)"
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$files"' EXIT
trap 'exit 0' TERM INT
cd "$REAL_STORAGE"
[ -f dist/start/server.js ] || "${STORAGE_NODE:-node}" ./build.js
env -u HTTPS_PROXY -u HTTP_PROXY \
  SERVER_HOST=127.0.0.1 SERVER_PORT="$port" SERVER_ADMIN_PORT="$((port + 1))" NODE_ENV=production \
  DATABASE_URL="postgres://${PGUSER:-postgres}@${PGHOST:-127.0.0.1}:${PGPORT:-5432}/$db" \
  AUTH_JWT_SECRET=scratch-secret-for-local-tests-only JWT_JWKS="$(node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1])).jwks)' "$here/keys.json")" \
  STORAGE_BACKEND=file STORAGE_FILE_BACKEND_PATH="$files" STORAGE_S3_BUCKET=scratch STORAGE_S3_REGION=local \
  UPLOAD_FILE_SIZE_LIMIT=52428800 UPLOAD_FILE_SIZE_LIMIT_STANDARD=52428800 UPLOAD_SIGNED_URL_EXPIRATION_TIME=7200 \
  TUS_URL_PATH=/upload/resumable TUS_URL_EXPIRY_MS=3600000 S3_PROTOCOL_ENABLED=true \
  S3_PROTOCOL_ACCESS_KEY_ID=scratch S3_PROTOCOL_ACCESS_KEY_SECRET=scratch-secret TENANT_ID=scratch \
  PG_QUEUE_ENABLE=false IMAGE_TRANSFORMATION_ENABLED=false LOG_LEVEL="${STORAGE_LOG_LEVEL:-error}" \
  "${STORAGE_NODE:-node}" dist/start/server.js &
wait

#!/usr/bin/env bash
# Build a scratch database with every migration applied, in order.
#   supabase/tests/scratch-db.sh <dbname> [last-migration-prefix]
# Uses the ordinary PG* environment variables, and refuses anything but a local
# server. With a prefix, it stops after the last migration whose file name sorts
# at or before it, e.g. 20261223000002.
# REAL_STORAGE=<checkout of github.com/supabase/storage, npm ci done> uses that
# server's own storage schema instead of the stand-in. It needs its Node version
# (STORAGE_NODE=/path/to/node).
set -euo pipefail
db="${1:?database name}"
last="${2:-99999999999999}"
here="$(cd "$(dirname "$0")" && pwd)"
case "${PGHOST:-/}" in /*|localhost|127.0.0.1) ;; *) echo "local servers only" >&2; exit 1 ;; esac
dropdb --if-exists "$db"
createdb "$db"
export PGOPTIONS="-c client_min_messages=warning"
psql -q -d "$db" -v ON_ERROR_STOP=1 ${REAL_STORAGE:+-v real_storage=1} -f "$here/scratch-supabase.sql"
if [ -n "${REAL_STORAGE:-}" ]; then
  psql -q -d "$db" -c "create schema if not exists storage" -c "grant usage on schema storage to anon, authenticated, service_role"
  (cd "$REAL_STORAGE" && env -u PGOPTIONS DATABASE_URL="postgres://${PGUSER:-postgres}@${PGHOST:-127.0.0.1}:${PGPORT:-5432}/$db" \
    AUTH_JWT_SECRET=scratch STORAGE_BACKEND=file PG_QUEUE_ENABLE=false \
    "${STORAGE_NODE:-node}" --import tsx src/scripts/migrate-call.ts) >/tmp/p47-storage-migrate.log 2>&1 || { tail -20 /tmp/p47-storage-migrate.log; exit 1; }
fi
for f in "$here"/../migrations/*.sql; do
  v="$(basename "$f" | cut -d_ -f1)"
  if [[ "$v" > "$last" ]]; then break; fi
  psql -q -d "$db" -v ON_ERROR_STOP=1 --single-transaction -f "$f" >/dev/null
done
echo "$db is ready"

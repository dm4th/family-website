#!/usr/bin/env bash
# Build a scratch database with every migration applied, in order.
#   supabase/tests/scratch-db.sh <dbname> [last-migration-prefix]
# Uses the ordinary PG* environment variables, and refuses anything but a local
# server. With a prefix, it stops after the last migration whose file name sorts
# at or before it, e.g. 20261223000002.
set -euo pipefail
db="${1:?database name}"
last="${2:-99999999999999}"
here="$(cd "$(dirname "$0")" && pwd)"
case "${PGHOST:-/}" in /*|localhost|127.0.0.1) ;; *) echo "local servers only" >&2; exit 1 ;; esac
dropdb --if-exists "$db"
createdb "$db"
export PGOPTIONS="-c client_min_messages=warning"
psql -q -d "$db" -v ON_ERROR_STOP=1 -f "$here/scratch-supabase.sql"
for f in "$here"/../migrations/*.sql; do
  v="$(basename "$f" | cut -d_ -f1)"
  if [[ "$v" > "$last" ]]; then break; fi
  psql -q -d "$db" -v ON_ERROR_STOP=1 --single-transaction -f "$f" >/dev/null
done
echo "$db is ready"

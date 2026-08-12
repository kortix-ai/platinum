#!/usr/bin/env bash
# Seed a remote PostgreSQL database from the local agent1 primary without ever
# putting the target connection string in argv or retained output.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "postgres-ha-seed must run as root" >&2
  exit 1
fi

source_db="${PT_SOURCE_DATABASE:-platinum_agent1}"
dump_path="/var/lib/postgresql/agent1-ha-seed.dump"
mode="${1:-seed}"

case "$mode" in
  seed|validate-only) ;;
  *) echo "usage: postgres-ha-seed.sh [seed|validate-only]" >&2; exit 2 ;;
esac

IFS= read -r target_url
if [ -z "$target_url" ]; then
  echo "target DATABASE_URL is required on stdin" >&2
  exit 1
fi

cleanup() {
  rm -f "$dump_path"
  unset PGPASSWORD target_url
}
trap cleanup EXIT

if [ "$mode" = seed ]; then
  runuser -u postgres -- pg_dump \
    --format=custom \
    --serializable-deferrable \
    --file="$dump_path" \
    "$source_db"
fi

mapfile -d '' -t dbparts < <(
  TARGET_URL="$target_url" python3 - <<'PY'
import os
import sys
from urllib.parse import unquote, urlparse

parsed = urlparse(os.environ["TARGET_URL"])
values = [
    parsed.hostname or "",
    str(parsed.port or 5432),
    unquote(parsed.username or ""),
    unquote(parsed.password or ""),
    (parsed.path or "/").lstrip("/"),
]
sys.stdout.buffer.write(b"\0".join(value.encode() for value in values) + b"\0")
PY
)
unset target_url

export PGHOST="${dbparts[0]}"
export PGPORT="${dbparts[1]}"
export PGUSER="${dbparts[2]}"
export PGPASSWORD="${dbparts[3]}"
export PGDATABASE="${dbparts[4]}"
export PGSSLMODE=require
unset dbparts

psql -v ON_ERROR_STOP=1 -AtXqc \
  "select current_setting('server_version'), pg_is_in_recovery()"
if [ "$mode" = seed ]; then
  pg_restore --exit-on-error --clean --if-exists --no-owner --no-privileges \
    --dbname="$PGDATABASE" "$dump_path"
fi

source_tables="$(runuser -u postgres -- psql -d "$source_db" -AtXqc \
  "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'")"
target_tables="$(psql -AtXqc \
  "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'")"
source_extensions="$(runuser -u postgres -- psql -d "$source_db" -AtXqc \
  "select string_agg(extname,',' order by extname) from pg_extension")"
target_extensions="$(psql -AtXqc \
  "select string_agg(extname,',' order by extname) from pg_extension")"
source_table_set="$(runuser -u postgres -- psql -d "$source_db" -AtXqc \
  "select schemaname||'.'||tablename from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1")"
target_table_set="$(psql -AtXqc \
  "select schemaname||'.'||tablename from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1")"
source_table_digest="$(printf '%s' "$source_table_set" | sha256sum | cut -d' ' -f1)"
target_table_digest="$(printf '%s' "$target_table_set" | sha256sum | cut -d' ' -f1)"

# These relations capture the control-plane authority and scheduler topology.
# Exact equality is meaningful only while application writes are frozen.
critical_relations=(
  api_keys bauth_organization bauth_user hosts host_commands leader_lease
  sandboxes snapshots templates volumes webhook_deliveries webhooks
)
source_counts=""
target_counts=""
for relation in "${critical_relations[@]}"; do
  [[ "$relation" =~ ^[a-z_]+$ ]] || exit 1
  source_count="$(runuser -u postgres -- psql -d "$source_db" -AtXqc \
    "select count(*) from public.${relation}")"
  target_count="$(psql -AtXqc "select count(*) from public.${relation}")"
  source_counts="${source_counts}${relation}=${source_count};"
  target_counts="${target_counts}${relation}=${target_count};"
done
source_count_digest="$(printf '%s' "$source_counts" | sha256sum | cut -d' ' -f1)"
target_count_digest="$(printf '%s' "$target_counts" | sha256sum | cut -d' ' -f1)"

printf 'source_tables=%s target_tables=%s\n' "$source_tables" "$target_tables"
printf 'source_extensions=%s target_extensions=%s\n' "$source_extensions" "$target_extensions"
printf 'source_table_digest=%s target_table_digest=%s\n' "$source_table_digest" "$target_table_digest"
printf 'source_count_digest=%s target_count_digest=%s\n' "$source_count_digest" "$target_count_digest"

test "$source_tables" = "$target_tables"
test "$source_extensions" = "$target_extensions"
test "$source_table_set" = "$target_table_set"
if [ "${PT_REQUIRE_EXACT_COUNTS:-0}" = 1 ]; then
  test "$source_counts" = "$target_counts"
fi

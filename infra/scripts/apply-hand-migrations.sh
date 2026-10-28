#!/usr/bin/env bash
# Apply the hand-written migration lane (apps/api/migrations/*.sql) with psql,
# outside any transaction, the way every deploy and CI must.
#
#   apply-hand-migrations.sh <migrations-dir> <psql argv...>
#     e.g. apply-hand-migrations.sh apps/api/migrations psql "$DATABASE_URL"
#          apply-hand-migrations.sh /opt/platinum/apps/api/migrations runuser -u postgres -- psql -d platinum
#
# One script so infra/deploy-bundle.sh and db-migrations.yml cannot drift apart.
# It does three things the old inline loop did not:
#
# 1. statement_timeout = 0 for every file's session. The 30 s cap is set ON THE
#    DATABASE ROLE (db/client.ts), so a psql session inherits it, and this lane
#    exists for the long builds (CREATE INDEX CONCURRENTLY) that cap cancels. On
#    2026-10-27 it cancelled prod eu-west's volume_commits index build ~95 s into
#    run 40597650281, while us-east had already swapped onto the new code. The
#    lift is a plain session SET as the first command of the same psql session
#    that runs the file (-c then -f share one connection). A startup parameter
#    (PGOPTIONS) is not used: a transaction pooler rejects it outright.
#
# 2. An INVALID copy of any index this lane declares is dropped first. A
#    cancelled concurrent build leaves one behind, and the file's
#    CREATE INDEX CONCURRENTLY IF NOT EXISTS then skips it on every later run:
#    the index never serves a read and still costs every write. Dropping it lets
#    the file build it again. Only names this lane creates CONCURRENTLY, and never
#    one a session is building right now (pg_stat_progress_create_index).
#
# 3. After the last file, the deploy FAILS if any index in the database is still
#    invalid — before the swap, so the old code keeps serving a schema it was
#    built for. PT_MIGRATE_ALLOW_INVALID_INDEX=1 overrides (say why in the run).
#
# bauth_cutover.sql is a one-shot legacy data cutover that intentionally drops
# its source tables; it is skipped, as it always was. Every other file is held
# to idempotency by db-migrations.yml.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: $0 <migrations-dir> <psql argv...>" >&2
  exit 2
fi
DIR="$1"; shift
PSQL=("$@")

q() { "${PSQL[@]}" -X -q -v ON_ERROR_STOP=1 -At "$@"; }

shopt -s nullglob
files=("$DIR"/*.sql)
if [ "${#files[@]}" -eq 0 ]; then
  echo "FATAL: no hand migrations under $DIR" >&2
  exit 1
fi

# ── 1. say what the lift does, once, in the log an operator will read ─────────
inherited=$(q -c 'SHOW statement_timeout')
lifted=$(q -c 'SET statement_timeout = 0' -c 'SHOW statement_timeout')
if [ "$lifted" != "0" ]; then
  echo "FATAL: could not lift statement_timeout for the migration session (got '$lifted')" >&2
  exit 1
fi
echo "▶ hand migrations run with statement_timeout=0 (the role's ${inherited} lifted per session)"

# ── 2. drop an INVALID copy of any index this lane builds CONCURRENTLY ────────
# Comments are stripped first: a header that explains the recovery in prose
# names the index too, and prose is not a declaration.
names=$(perl -0777 -ne '
  s{--[^\n]*}{}g; s{/\*.*?\*/}{}gs;
  while (/create\s+(?:unique\s+)?index\s+concurrently\s+(?:if\s+not\s+exists\s+)?"?(\w+)"?/gi) { print lc($1), "\n" }
' "${files[@]}" | sort -u | paste -sd, -)
if [ -n "$names" ]; then
  invalid=$(q -v names="$names" <<'SQL'
SELECT format('%I.%I', n.nspname, c.relname)
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE NOT i.indisvalid
   AND c.relname = ANY (string_to_array(:'names', ','))
   AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = i.indexrelid)
 ORDER BY 1;
SQL
)
  for idx in $invalid; do
    echo "  drop INVALID $idx (an interrupted concurrent build; its file builds it again below)"
    q -c 'SET statement_timeout = 0' -c "DROP INDEX CONCURRENTLY IF EXISTS $idx"
  done
fi

# ── apply ────────────────────────────────────────────────────────────────────
for migration in "${files[@]}"; do
  case "$migration" in */bauth_cutover.sql) echo "  skip $(basename "$migration") (one-shot legacy cutover)"; continue;; esac
  echo "  apply $(basename "$migration")"
  "${PSQL[@]}" -X -v ON_ERROR_STOP=1 -c 'SET statement_timeout = 0' -f "$migration"
done

# ── 3. no invalid index survives a deploy ───────────────────────────────────
still=$(q <<'SQL'
SELECT format('%I.%I on %s', n.nspname, c.relname, i.indrelid::regclass)
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE NOT i.indisvalid
   AND n.nspname NOT IN ('pg_catalog', 'information_schema')
   AND n.nspname NOT LIKE 'pg_toast%'
 ORDER BY 1;
SQL
)
if [ -n "$still" ]; then
  echo "✗ INVALID index(es) after migrating — they serve no read and slow every write:" >&2
  printf '%s\n' "$still" | sed 's/^/    /' >&2
  echo "  Usually an interrupted CREATE INDEX CONCURRENTLY. Recover: DROP INDEX CONCURRENTLY <name>;" >&2
  echo "  then re-run the migration that builds it (or this deploy). A build in progress shows here too." >&2
  if [ "${PT_MIGRATE_ALLOW_INVALID_INDEX:-}" = "1" ]; then
    echo "  PT_MIGRATE_ALLOW_INVALID_INDEX=1 — continuing anyway, as asked." >&2
  else
    echo "  Refusing to let the deploy swap. PT_MIGRATE_ALLOW_INVALID_INDEX=1 overrides." >&2
    exit 1
  fi
else
  echo "✓ every index is valid"
fi

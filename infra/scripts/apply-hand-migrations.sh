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
# 4. A file that takes an exclusive table lock waits for it at most
#    PT_MIGRATE_LOCK_TIMEOUT (1s) per try, PT_MIGRATE_LOCK_TRIES (8) tries,
#    PT_MIGRATE_LOCK_WAIT_S (10) apart, then FAILS the deploy before the swap.
#    Every file re-runs on every deploy, and ALTER TABLE takes ACCESS EXCLUSIVE
#    even when ADD COLUMN IF NOT EXISTS has nothing to add. Without a timeout
#    the ALTER queues behind any long transaction, and every query on that table
#    queues behind the ALTER: prod 2026-10-31 03:22, a control-plane connection
#    stuck 15 min in a transaction on `hosts`, 2026-05-28-host-family.sql's
#    ALTER waiting behind it, and 612 user 503s in two minutes. A file that
#    builds CONCURRENTLY is left as it was: those builds wait for older
#    transactions without blocking reads or writes, and a lock timeout would
#    cancel them every time.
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
LOCK_TIMEOUT="${PT_MIGRATE_LOCK_TIMEOUT:-1s}"
LOCK_TRIES="${PT_MIGRATE_LOCK_TRIES:-8}"
LOCK_WAIT_S="${PT_MIGRATE_LOCK_WAIT_S:-10}"
# True when the file builds or drops an index CONCURRENTLY (comments stripped).
concurrent() { perl -0777 -ne 's{--[^\n]*}{}g; s{/\*.*?\*/}{}gs; exit(/\bconcurrently\b/i ? 0 : 1)' "$1"; }
for migration in "${files[@]}"; do
  case "$migration" in */bauth_cutover.sql) echo "  skip $(basename "$migration") (one-shot legacy cutover)"; continue;; esac
  if concurrent "$migration"; then
    echo "  apply $(basename "$migration")"
    "${PSQL[@]}" -X -v ON_ERROR_STOP=1 -c 'SET statement_timeout = 0' -f "$migration"
    continue
  fi
  echo "  apply $(basename "$migration") (lock_timeout=$LOCK_TIMEOUT)"
  for try in $(seq 1 "$LOCK_TRIES"); do
    if out=$("${PSQL[@]}" -X -v ON_ERROR_STOP=1 -c 'SET statement_timeout = 0' -c "SET lock_timeout = '$LOCK_TIMEOUT'" -f "$migration" 2>&1); then
      [ -n "$out" ] && printf '%s\n' "$out"
      break
    fi
    printf '%s\n' "$out" >&2
    if ! printf '%s' "$out" | grep -q 'lock timeout'; then exit 1; fi
    if [ "$try" -eq "$LOCK_TRIES" ]; then
      echo "FATAL: $(basename "$migration") could not take its lock in $LOCK_TRIES tries ($LOCK_TIMEOUT each): a long transaction holds the table. Refusing to swap; the old code keeps serving." >&2
      exit 1
    fi
    echo "  lock busy (try $try of $LOCK_TRIES), retrying in ${LOCK_WAIT_S}s"
    sleep "$LOCK_WAIT_S"
  done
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

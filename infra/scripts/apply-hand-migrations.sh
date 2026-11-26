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
# 5. A file that takes a table lock runs ONCE per database, then is skipped
#    while its content is unchanged. The ledger, public.hand_migrations_applied,
#    holds each such file's sha256 after it applied cleanly. Re-running an
#    applied file only re-takes its lock: `ALTER TABLE … ADD COLUMN IF NOT EXISTS`
#    takes ACCESS EXCLUSIVE even when the column exists, and a plain
#    `CREATE INDEX IF NOT EXISTS` takes SHARE before it finds the index, so
#    behind any open transaction every query on the table queued for up to
#    PT_MIGRATE_LOCK_TIMEOUT per try. Prod 2026-11-23 13:46 (deploy-cp
#    45186868875, eu-west): hosts once and sandboxes twice, a 1 s stall of every
#    hosts or sandboxes query each time, inside the window where the public API
#    day turned yellow. Merged migrations are immutable (db-migrations.yml
#    immutability job), so a recorded hash stays true; a changed file runs again.
#    CONCURRENTLY files still run every deploy (they block nothing, and their
#    re-run is what rebuilds a dropped INVALID index). The ledger is best-effort:
#    a database where it cannot be created or read runs every file, as before.
#    PT_MIGRATE_REAPPLY=1 runs every file regardless (db-migrations.yml uses it
#    to keep proving that each file re-applies cleanly).
#    infra/test/hand-migrations-steady-state.test.sh proves a steady-state run
#    takes no lock that blocks reads or writes.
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

# ── 5. the ledger of lock-taking files already applied ───────────────────────
# CREATE TABLE IF NOT EXISTS on an existing table takes no lock on it.
# "<file> <sha256>" per line. No associative array: macOS bash 3.2 runs this
# script too (infra/scripts/migrate-all.sh on a laptop).
applied=""
ledger=1
if ! q -c 'CREATE TABLE IF NOT EXISTS hand_migrations_applied (
             file       text PRIMARY KEY,
             sha256     text NOT NULL,
             applied_at timestamptz NOT NULL DEFAULT now())' 2>/dev/null; then
  ledger=0
  echo "  ledger: hand_migrations_applied unavailable here; every file runs" >&2
elif ! applied=$(q -F ' ' -c 'SELECT file, sha256 FROM hand_migrations_applied' 2>/dev/null); then
  ledger=0; applied=""
  echo "  ledger: hand_migrations_applied unreadable here; every file runs" >&2
fi
record() {   # <file name> <sha256>; best-effort, never fails the run
  [ "$ledger" = 1 ] || return 0
  q -v f="$1" -v h="$2" >/dev/null 2>&1 <<'SQL' || echo "  ledger: could not record $1 (it runs again next deploy)" >&2
INSERT INTO hand_migrations_applied (file, sha256) VALUES (:'f', :'h')
ON CONFLICT (file) DO UPDATE SET sha256 = EXCLUDED.sha256, applied_at = now();
SQL
}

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
  name=$(basename "$migration")
  # shasum -a 256 where sha256sum is missing (macOS): same digest, same format.
  sha=$( { sha256sum "$migration" 2>/dev/null || shasum -a 256 "$migration"; } | cut -d' ' -f1)
  if [ "${PT_MIGRATE_REAPPLY:-}" != "1" ] && printf '%s\n' "$applied" | grep -Fxq -- "$name $sha"; then
    echo "  skip $name (applied, unchanged: no table lock)"
    continue
  fi
  echo "  apply $name (lock_timeout=$LOCK_TIMEOUT)"
  for try in $(seq 1 "$LOCK_TRIES"); do
    if out=$("${PSQL[@]}" -X -v ON_ERROR_STOP=1 -c 'SET statement_timeout = 0' -c "SET lock_timeout = '$LOCK_TIMEOUT'" -f "$migration" 2>&1); then
      [ -n "$out" ] && printf '%s\n' "$out"
      record "$name" "$sha"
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

#!/usr/bin/env bash
# A STEADY-STATE DEPLOY TAKES NO LOCK THAT QUEUES USER TRAFFIC.
#
# Every deploy re-runs every hand migration (apply-hand-migrations.sh). A file
# whose work is already done must not take a table lock that conflicts with
# reads or writes: `ALTER TABLE … ADD COLUMN IF NOT EXISTS` takes ACCESS
# EXCLUSIVE even when the column exists, and a plain `CREATE INDEX IF NOT
# EXISTS` takes SHARE before it finds the index. Behind any open transaction on
# that table, the request waits its lock_timeout and every later query on the
# table waits behind it. Prod 2026-11-23 13:46 (deploy-cp 45186868875, eu-west):
# 2026-05-28-host-family.sql (hosts) and 2026-05-28-sandbox-replicas.sql
# (sandboxes) were "lock busy" three times, each a 1 s stall of every hosts or
# sandboxes query, and the public API day turned yellow in that window.
#
# Run against a database where both lanes have already been applied once: it
# holds ROW EXCLUSIVE (what an INSERT/UPDATE/DELETE holds) on every user table
# from a second session, then re-runs the hand lane with ONE short lock try.
# ROW EXCLUSIVE conflicts with SHARE, SHARE ROW EXCLUSIVE, EXCLUSIVE and ACCESS
# EXCLUSIVE, so any file that would queue reads or writes fails here and the
# runner names it. Storage-parameter changes (SHARE UPDATE EXCLUSIVE) and
# CONCURRENTLY builds of an existing index pass: neither blocks reads or writes.
# The fix for a failing file is the one 2026-08-30-juicefs-driver-validate.sql
# uses: guard each step with a catalog lookup in a DO block.
#
#   PT_TEST_HAND_MIGRATIONS_DB=postgres://… bash infra/test/hand-migrations-steady-state.test.sh
#
# Without that variable (or psql) it says so and skips.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB="${PT_TEST_HAND_MIGRATIONS_DB:-}"
if [ -z "$DB" ] || ! command -v psql >/dev/null 2>&1; then
  echo "SKIP hand-migrations-steady-state: set PT_TEST_HAND_MIGRATIONS_DB to a migrated throwaway database (and have psql)"
  exit 0
fi

TMP="$(mktemp -d)"
tag="pt_steady_state_$$"
holder=""
# Killing the local psql is not enough: the server backend sleeps inside
# pg_sleep without noticing its client left, and keeps every lock for the rest
# of the sleep. Terminate it server-side, and check that it is gone.
cleanup() {
  psql "$DB" -X -q -At -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '$tag'" >/dev/null 2>&1 || true
  [ -z "$holder" ] || kill "$holder" 2>/dev/null || true
  [ -z "$holder" ] || wait "$holder" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

tables=$(psql "$DB" -X -q -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY 1)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p')
   AND n.nspname NOT IN ('pg_catalog', 'information_schema')
   AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%';
SQL
)
[ -n "$tables" ] || { echo "FAIL: no user tables: apply both migration lanes first"; exit 1; }

# The holder: one transaction with ROW EXCLUSIVE on every table, held open.
psql "$DB" -X -q -v ON_ERROR_STOP=1 -c "SET application_name = '$tag'" \
  -c "BEGIN" -c "LOCK TABLE $tables IN ROW EXCLUSIVE MODE" -c "SELECT pg_sleep(600)" \
  > "$TMP/holder.log" 2>&1 &
holder=$!
# Ready once it sleeps: psql runs pg_sleep only after LOCK TABLE returned with
# every lock granted (while LOCK TABLE runs, the backend is "active" too).
want=$(psql "$DB" -X -q -At -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                 WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                                   AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'")
held=0
for _ in $(seq 1 300); do
  sleeping=$(psql "$DB" -X -q -At -c "SELECT count(*) FROM pg_stat_activity
                                       WHERE application_name = '$tag' AND state = 'active' AND query LIKE 'SELECT pg_sleep%'")
  if [ "$sleeping" = 1 ]; then
    held=$(psql "$DB" -X -q -At -c "SELECT count(DISTINCT l.relation) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                                     WHERE a.application_name = '$tag' AND l.mode = 'RowExclusiveLock' AND l.granted")
    break
  fi
  kill -0 "$holder" 2>/dev/null || { echo "FAIL: the lock holder exited"; sed 's/^/    /' "$TMP/holder.log"; exit 1; }
  sleep 0.1
done
[ "$held" -ge "$want" ] || { echo "FAIL: the holder has ROW EXCLUSIVE on $held of $want tables"; exit 1; }
echo "holding ROW EXCLUSIVE on all $held tables"

run() { PT_MIGRATE_LOCK_TRIES=1 PT_MIGRATE_LOCK_TIMEOUT=300ms \
          bash "$root/infra/scripts/apply-hand-migrations.sh" "$1" psql "$DB" > "$TMP/out" 2>&1; }
mig="$root/apps/api/migrations"

# 1. The steady state: every lock-taking file is in the ledger and skipped.
if run "$mig"; then
  echo "PASS 1: a steady-state run of every hand migration took no lock that blocks reads or writes"
else
  echo "FAIL 1: a steady-state run queued behind an open write. The file named before the error took a"
  echo "        table lock: it is missing from hand_migrations_applied (did the run before this one"
  echo "        record it?) or it builds CONCURRENTLY yet takes a lock that blocks writes."
  grep -nE "^  (apply|skip|ledger)|ERROR|FATAL|lock timeout" "$TMP/out" | tail -n 6 | sed 's/^/    /'
  exit 1
fi

# 2. The holder really blocks: re-applying every file must queue and fail. A
#    holder that held nothing would let step 1 pass while guarding nothing.
if PT_MIGRATE_REAPPLY=1 run "$mig"; then
  echo "FAIL 2: with PT_MIGRATE_REAPPLY=1 every file ran behind the holder: it holds no lock that matters"
  exit 1
fi
grep -q 'lock timeout' "$TMP/out" || { echo "FAIL 2: the re-apply failed, but not on a lock timeout:"; tail -n 5 "$TMP/out" | sed 's/^/    /'; exit 1; }
echo "PASS 2: re-applying every file does queue behind the holder (the check above is not vacuous)"

cleanup; trap - EXIT
left=$(psql "$DB" -X -q -At -c "SELECT count(*) FROM pg_stat_activity WHERE application_name = '$tag'")
[ "$left" = 0 ] || { echo "FAIL: the lock holder's backend outlived the test ($left left)"; exit 1; }

# 3. A changed file runs again; an unchanged one stays skipped. Then the real
#    file runs once more so the ledger holds its real hash again.
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/mig"; cp "$mig"/*.sql "$TMP/mig/"
printf '\n-- edited\n' >> "$TMP/mig/2026-05-28-host-family.sql"
run "$TMP/mig" || { echo "FAIL 3: the run with one edited file failed"; tail -n 5 "$TMP/out" | sed 's/^/    /'; exit 1; }
grep -q '^  apply 2026-05-28-host-family.sql (lock_timeout=' "$TMP/out" || { echo "FAIL 3: the edited file was skipped"; exit 1; }
grep -q '^  skip 2026-06-10-host-commands-acked-at.sql' "$TMP/out" || { echo "FAIL 3: an unchanged file ran again"; exit 1; }
run "$mig" || { echo "FAIL 3: re-recording the real file failed"; tail -n 5 "$TMP/out" | sed 's/^/    /'; exit 1; }
echo "PASS 3: an edited file runs again and is re-recorded; an unchanged one stays skipped"

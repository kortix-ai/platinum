#!/usr/bin/env bash
# infra/scripts/apply-hand-migrations.sh against a REAL PostgreSQL whose role
# carries a statement_timeout, the way prod's does (db/client.ts):
#
#   1. a concurrent index build that outlasts the role's timeout is cancelled
#      by plain psql (the 2026-10-27 failure, reproduced) and leaves an INVALID
#      index behind;
#   2. the script lifts the timeout, drops that INVALID copy, rebuilds it, and
#      reports every index valid;
#   3. an invalid index the lane does not own fails the run, naming it, and
#      PT_MIGRATE_ALLOW_INVALID_INDEX=1 overrides.
#
# Needs a THROWAWAY database: PT_TEST_HAND_MIGRATIONS_DB=postgres://… (the
# db-migrations shadow-db job sets it). It creates and drops its own role and
# tables, and changes only that role. Without it, the suite says so and skips.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$root/infra/scripts/apply-hand-migrations.sh"
bash -n "$script"

DB="${PT_TEST_HAND_MIGRATIONS_DB:-}"
if [ -z "$DB" ] || ! command -v psql >/dev/null 2>&1; then
  echo "SKIP apply-hand-migrations: set PT_TEST_HAND_MIGRATIONS_DB to a throwaway database (and have psql)"
  exit 0
fi

TMP="$(mktemp -d)"
ROLE="pt_hand_mig_$$"
admin() { psql "$DB" -X -q -v ON_ERROR_STOP=1 -At "$@"; }
cleanup() {
  admin -c "DROP TABLE IF EXISTS hm_big, hm_dupes" >/dev/null 2>&1 || true
  admin -c "DROP OWNED BY $ROLE" >/dev/null 2>&1 || true
  admin -c "DROP ROLE IF EXISTS $ROLE" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT
fail() { echo "FAIL: $1"; [ -f "$TMP/out" ] && sed 's/^/    /' "$TMP/out"; exit 1; }

# A login role with prod's shape: the timeout lives ON THE ROLE. Short, so the
# build below outlasts it on any machine.
PW="pw$$"
admin -c "CREATE ROLE $ROLE LOGIN PASSWORD '$PW'"
admin -c "ALTER ROLE $ROLE SET statement_timeout = '150ms'"
admin -c "GRANT CREATE ON SCHEMA public TO $ROLE"
admin -c "CREATE TABLE hm_big (id bigint, v text)"
admin -c "INSERT INTO hm_big SELECT g, md5(g::text) FROM generate_series(1, 1500000) g"
admin -c "ALTER TABLE hm_big OWNER TO $ROLE"
RURL=$(DB="$DB" ROLE="$ROLE" PW="$PW" python3 -c '
import os, urllib.parse as u
p = u.urlsplit(os.environ["DB"])
host = p.hostname + (":" + str(p.port) if p.port else "")
print(u.urlunsplit((p.scheme, os.environ["ROLE"] + ":" + os.environ["PW"] + "@" + host, p.path, p.query, "")))')

mkdir -p "$TMP/mig"
cat > "$TMP/mig/2099-01-01-hm-big-index.sql" <<'SQL'
CREATE INDEX CONCURRENTLY IF NOT EXISTS hm_big_v_idx ON hm_big (v);
SQL
invalid() { admin -c "SELECT count(*) FROM pg_index WHERE indexrelid = to_regclass('$1') AND NOT indisvalid"; }

echo "== 1. plain psql inherits the role's timeout: the build is cancelled and leaves an INVALID index =="
if psql "$RURL" -X -q -v ON_ERROR_STOP=1 -f "$TMP/mig/2099-01-01-hm-big-index.sql" > "$TMP/out" 2>&1; then
  fail "the control build finished inside 150 ms; the table is too small to prove anything"
fi
grep -q 'canceling statement due to statement timeout' "$TMP/out" || fail "the control build failed for another reason"
[ "$(invalid hm_big_v_idx)" = 1 ] || fail "the cancelled build did not leave an INVALID index"
# …and IF NOT EXISTS now skips it: re-running the file 'succeeds' with the index still invalid.
psql "$RURL" -X -q -v ON_ERROR_STOP=1 -f "$TMP/mig/2099-01-01-hm-big-index.sql" > "$TMP/out" 2>&1 \
  || fail "a re-run of the file should succeed (it skips the invalid index)"
[ "$(invalid hm_big_v_idx)" = 1 ] || fail "IF NOT EXISTS was expected to skip the invalid index"

echo "== 2. the script lifts the timeout, drops the INVALID copy and rebuilds it =="
bash "$script" "$TMP/mig" psql "$RURL" > "$TMP/out" 2>&1 || fail "the hand lane failed"
grep -q "statement_timeout=0 (the role's 150ms lifted per session)" "$TMP/out" || fail "the lift was not reported"
grep -q 'drop INVALID public.hm_big_v_idx' "$TMP/out" || fail "the invalid copy was not dropped"
grep -q '✓ every index is valid' "$TMP/out" || fail "the final check did not pass"
[ "$(invalid hm_big_v_idx)" = 0 ] || fail "the index is still invalid"
[ -n "$(admin -c "SELECT to_regclass('hm_big_v_idx')")" ] || fail "the index was not rebuilt"
# The lift is per session: the role keeps its timeout for everything else.
[ "$(psql "$RURL" -X -At -c 'SHOW statement_timeout')" = 150ms ] || fail "the role's own timeout changed"

echo "== 3. an invalid index the lane does not own fails the run; the override lets it pass =="
admin -c "CREATE TABLE hm_dupes (k int)"
admin -c "INSERT INTO hm_dupes VALUES (1), (1)"
admin -c "CREATE UNIQUE INDEX CONCURRENTLY hm_dupes_k_uniq ON hm_dupes (k)" >/dev/null 2>&1 || true
[ "$(invalid hm_dupes_k_uniq)" = 1 ] || fail "fixture: the duplicate-key build did not leave an INVALID index"
if bash "$script" "$TMP/mig" psql "$RURL" > "$TMP/out" 2>&1; then fail "an invalid index must fail the run"; fi
grep -q 'public.hm_dupes_k_uniq on hm_dupes' "$TMP/out" || fail "the invalid index was not named"
grep -q 'Refusing to let the deploy swap' "$TMP/out" || fail "the refusal was not explained"
[ "$(invalid hm_dupes_k_uniq)" = 1 ] || fail "an index the lane does not declare must never be dropped"
PT_MIGRATE_ALLOW_INVALID_INDEX=1 bash "$script" "$TMP/mig" psql "$RURL" > "$TMP/out" 2>&1 \
  || fail "the override did not let the run pass"
grep -q 'PT_MIGRATE_ALLOW_INVALID_INDEX=1 — continuing anyway' "$TMP/out" || fail "the override was not announced"

echo "apply-hand-migrations: statement_timeout lifted, invalid copies rebuilt, any other invalid index refuses the deploy"

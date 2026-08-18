#!/usr/bin/env bash
# The CP swap must not stop a colour that is running a cas-gc sweep.
#
# The swap stops the old colour, and every leader-held job in it dies. Most are
# loops that resume in the new colour on the next tick; the CAS sweep is not. It
# is a single 5-9 hour pass over ~6.2M S3 objects that CANNOT resume, and killing
# it discards the whole pass plus the fleet's only disk reclaim.
#
# Destroyed that way TWICE by its own operator:
#   2026-08-17 10:08  deploy at 10:08:11, lease renewed 10:07:43 -> 6h00m lost
#   2026-08-18 09:15  deploy at 09:15:13, sweep mid-quarantine  -> 5h05m lost
# Both times the safeguard was "remember to check leader_lease". 0% success rate.
#
# Exercises the guard against a REAL postgres with a REAL leader_lease row,
# because the whole point is the SQL predicate (expires_at > now()) and a mocked
# psql would prove nothing about it.
#
#   ./verify/cp-swap-sweep-interlock.sh
set -euo pipefail
cd "$(dirname "$0")/.."

C=pt-swaplock-pg
cleanup() { docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
TMP=$(mktemp -d); trap cleanup EXIT

docker rm -f "$C" >/dev/null 2>&1 || true
docker run -d --name "$C" -e POSTGRES_PASSWORD=pw -p 55433:5432 postgres:16 >/dev/null
for _ in $(seq 1 40); do docker exec "$C" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
DB="postgres://postgres:pw@localhost:55433/postgres"
export PATH="/Applications/Postgres.app/Contents/Versions/latest/bin:$PATH"
psql "$DB" -q -c "CREATE TABLE leader_lease(scope text primary key, acquired_at timestamptz, renewed_at timestamptz, expires_at timestamptz)"

# A harness that runs ONLY the guard, with the surrounding swap stubbed out.
mkdir -p "$TMP/etc/platinum"
echo "DATABASE_URL=$DB" > "$TMP/etc/platinum.env"
sed -n '/DO NOT SWAP OUT FROM UNDER A RUNNING cas-gc SWEEP/,/^fi$/p' infra/cp-swap.sh \
  | sed "s#/etc/platinum.env#$TMP/etc/platinum.env#g" > "$TMP/guard.sh"
printf 'echo SWAP-PROCEEDED\n' >> "$TMP/guard.sh"

run_guard() { bash "$TMP/guard.sh" 2>&1 || true; }
fail() { echo "FAIL: $1"; exit 1; }

echo "== 1. no lease at all -> swap proceeds =="
run_guard | grep -q SWAP-PROCEEDED || fail "an idle fleet must deploy freely"

echo "== 2. EXPIRED lease -> swap proceeds (this is the normal post-sweep state) =="
psql "$DB" -q -c "INSERT INTO leader_lease VALUES('cas-sweep', now()-interval '6h', now()-interval '2h', now()-interval '1h')"
run_guard | grep -q SWAP-PROCEEDED || fail "an expired lease must not block a deploy forever"

echo "== 3. LIVE lease -> swap REFUSES and names the cost =="
psql "$DB" -q -c "UPDATE leader_lease SET acquired_at=now()-interval '5h', renewed_at=now(), expires_at=now()+interval '10m' WHERE scope='cas-sweep'"
out=$(run_guard)
echo "$out" | grep -q SWAP-PROCEEDED && fail "a live sweep did NOT block the swap — this is the 2026-08-17/18 bug"
echo "$out" | grep -q "cas-gc sweep is RUNNING" || fail "refusal must say why"
echo "$out" | grep -q "held 300m" || fail "refusal must report how much work is at stake"
echo "$out" | grep -q "PT_ALLOW_SWEEP_INTERRUPT=1" || fail "refusal must state the override"

echo "== 4. explicit override -> proceeds knowingly =="
PT_ALLOW_SWEEP_INTERRUPT=1 bash "$TMP/guard.sh" 2>&1 | grep -q SWAP-PROCEEDED \
  || fail "the override must work, or an urgent deploy is blocked for 9 hours"

echo "== 5. DB unreachable -> FAILS OPEN (a deploy may be the fix for the DB) =="
echo "DATABASE_URL=postgres://nope:nope@127.0.0.1:1/none" > "$TMP/etc/platinum.env"
run_guard | grep -q SWAP-PROCEEDED || fail "an unreachable DB must not block recovery"

echo
echo "ALL 5 PASS — the interlock refuses only a genuinely live sweep."

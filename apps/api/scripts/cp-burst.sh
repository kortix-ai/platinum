#!/usr/bin/env bash
# A create burst against a Postgres CPB_RTT_MS away (scripts/cp-burst.ts), from a
# clean checkout, in one command:
#
#   apps/api/scripts/cp-burst.sh        # prints one summary line per burst
#
# Starts a throwaway postgres:16 container (data on tmpfs), applies both
# migration lanes as the api-int CI job does, then delays every packet the
# container sends by CPB_RTT_MS (default 9.5: the us-east control plane to its
# database, 2026-12-07) with netem in the container's network namespace (needs
# sudo for nsenter and tc), runs the burst with the bun the api-int job pins,
# and removes the container. Touches no other database and no deployed
# environment. Env for the burst (CPB_N, CPB_ARMS, CPB_ARM_CONFIG, CPB_IDLE_S,
# CPB_APP_CONFIG, CPB_LINES) passes through. CPB_SCRIPT runs another burst
# against the same database instead (scripts/cp-cpu-burst.ts: the server's CPU
# per create; its CPU_* env passes through too).
set -euo pipefail
API_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "$API_DIR/../.." && pwd)"
cd "$API_DIR"
say() { echo "[cp-burst] $*" >&2; }
RTT="${CPB_RTT_MS:-9.5}"

PIN="$(awk '/^  api-int:/ { f = 1 } f && /bun-version:/ { if (match($0, /bun-version: *[0-9]+\.[0-9]+\.[0-9]+/)) { s = substr($0, RSTART, RLENGTH); sub(/bun-version: */, "", s); print s; exit } }' "$REPO_DIR/.github/workflows/tests.yml")"
[ -n "$PIN" ] || { say "could not read the api-int bun pin"; exit 2; }
BUN_CMD=""
for b in "${BUN:-}" "$HOME/.bun-${PIN//./}/bin/bun" "$(command -v bun 2>/dev/null || true)"; do
  if [ -n "$b" ] && [ -x "$b" ] && [ "$("$b" --version 2>/dev/null)" = "$PIN" ]; then BUN_CMD="$b"; break; fi
done
[ -n "$BUN_CMD" ] || { say "no bun $PIN found (set BUN=)"; exit 2; }

LOG="${CPB_LOG:-$(mktemp -t cp-burst.XXXXXX)}"
: > "$LOG"
[ -d node_modules ] || "$BUN_CMD" install --frozen-lockfile >>"$LOG" 2>&1

C="pt-cpb-$$-$RANDOM"
cleanup() { docker rm -f "$C" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --rm --name "$C" \
  -e POSTGRES_USER=platinum -e POSTGRES_PASSWORD=platinum -e POSTGRES_DB=platinum_test \
  -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data postgres:16 -c max_connections=200 -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all >/dev/null
for _ in $(seq 120); do
  docker exec "$C" pg_isready -q -h 127.0.0.1 -U platinum -d platinum_test 2>/dev/null && break
  sleep 0.25
done
docker exec "$C" pg_isready -q -h 127.0.0.1 -U platinum -d platinum_test || { say "postgres did not come up"; exit 1; }
PORT="$(docker port "$C" 5432/tcp | head -1 | sed 's/.*://')"
export DATABASE_URL="postgres://platinum:platinum@127.0.0.1:$PORT/platinum_test"

"$BUN_CMD" run db:migrate >>"$LOG" 2>&1 || { say "db:migrate failed, see $LOG"; exit 1; }
for f in migrations/*.sql; do
  [ "$f" = "migrations/bauth_cutover.sql" ] && continue
  docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$C" \
    psql -q -U platinum -d platinum_test -v ON_ERROR_STOP=1 -f - <"$f" >>"$LOG" 2>&1 \
    || { say "migration $f failed, see $LOG"; exit 1; }
done

docker exec "$C" psql -q -U platinum -d platinum_test -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" >>"$LOG" 2>&1 || true
PID="$(docker inspect -f '{{.State.Pid}}' "$C")"
sudo -n nsenter -t "$PID" -n tc qdisc add dev eth0 root netem delay "${RTT}ms" \
  || { say "could not add the delay (needs sudo nsenter + tc)"; exit 2; }
say "postgres :$PORT, replies delayed ${RTT} ms (netem in $C)"

status=0
"$BUN_CMD" "${CPB_SCRIPT:-scripts/cp-burst.ts}" 2>>"$LOG" || status=$?
[ "$status" -eq 0 ] || { say "burst failed (exit $status); last lines of $LOG:"; tail -25 "$LOG" >&2; }
exit "$status"

#!/usr/bin/env bash
# Count the control plane's sequential database round trips on its hot paths
# (scripts/cp-roundtrips.ts), from a clean checkout, in one command:
#
#   apps/api/scripts/cp-roundtrips.sh            # prints name=value lines
#
# Starts a throwaway postgres:16 container (data on tmpfs, loopback port chosen
# by Docker), applies both migration lanes exactly as the api-int CI job does,
# runs the count with the bun version that job pins, and removes the container.
# Needs Docker. Touches no other database and no deployed environment.
#
# stdout: the result lines only. The run's full log (API logging, [cprt] lines,
# CPRT_TRACE output) is kept in $CPRT_LOG (default: a temp file, printed on
# failure). Extra env for the count (CPRT_LATENCY_MS, CPRT_ITERATIONS,
# CPRT_GAP_S, CPRT_TRACE) passes through. BUN=/path/to/bun overrides the lookup.
set -euo pipefail
API_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "$API_DIR/../.." && pwd)"
cd "$API_DIR"

say() { echo "[cp-roundtrips] $*" >&2; }

# The bun the api-int job pins (tests.yml), read from this tree.
PIN="$(awk '/^  api-int:/ { f = 1 } f && /bun-version:/ { if (match($0, /bun-version: *[0-9]+\.[0-9]+\.[0-9]+/)) { s = substr($0, RSTART, RLENGTH); sub(/bun-version: */, "", s); print s; exit } }' "$REPO_DIR/.github/workflows/tests.yml")"
[ -n "$PIN" ] || { say "could not read the api-int bun pin from .github/workflows/tests.yml"; exit 2; }
BUN_CMD=()
for b in "${BUN:-}" "$HOME/.bun-${PIN//./}/bin/bun" "$(command -v bun 2>/dev/null || true)"; do
  if [ -n "$b" ] && [ -x "$b" ] && [ "$("$b" --version 2>/dev/null)" = "$PIN" ]; then BUN_CMD=("$b"); break; fi
done
if [ ${#BUN_CMD[@]} -eq 0 ]; then
  command -v npx >/dev/null || { say "no bun $PIN found (set BUN=) and no npx to fetch one"; exit 2; }
  say "using npx bun@$PIN (no local bun $PIN; PATH bun is $(bun --version 2>/dev/null || echo absent))"
  BUN_CMD=(npx -y "bun@$PIN")
fi
[ "$("${BUN_CMD[@]}" --version)" = "$PIN" ] || { say "bun is not $PIN"; exit 2; }

LOG="${CPRT_LOG:-$(mktemp -t cp-roundtrips.XXXXXX)}"
: > "$LOG"

if [ ! -d node_modules ]; then
  say "bun install (apps/api)"
  "${BUN_CMD[@]}" install --frozen-lockfile >>"$LOG" 2>&1 || { say "bun install failed, see $LOG"; exit 1; }
fi

C="pt-cprt-$$-$RANDOM"
cleanup() { docker rm -f "$C" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --rm --name "$C" \
  -e POSTGRES_USER=platinum -e POSTGRES_PASSWORD=platinum -e POSTGRES_DB=platinum_test \
  -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data postgres:16 >/dev/null
for _ in $(seq 120); do
  docker exec "$C" pg_isready -q -h 127.0.0.1 -U platinum -d platinum_test 2>/dev/null && break
  sleep 0.25
done
docker exec "$C" pg_isready -q -h 127.0.0.1 -U platinum -d platinum_test || { say "postgres did not come up"; docker logs "$C" 2>&1 | tail -20 >&2; exit 1; }
PORT="$(docker port "$C" 5432/tcp | head -1 | sed 's/.*://')"
export DATABASE_URL="postgres://platinum:platinum@127.0.0.1:$PORT/platinum_test"

# Both migration lanes, as tests.yml's api-int job applies them.
"${BUN_CMD[@]}" run db:migrate >>"$LOG" 2>&1 || { say "db:migrate failed, see $LOG"; exit 1; }
for f in migrations/*.sql; do
  [ "$f" = "migrations/bauth_cutover.sql" ] && continue # one-shot legacy cutover, not re-runnable
  docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$C" \
    psql -q -U platinum -d platinum_test -v ON_ERROR_STOP=1 -f - <"$f" >>"$LOG" 2>&1 \
    || { say "migration $f failed, see $LOG"; exit 1; }
done

status=0
"${BUN_CMD[@]}" scripts/cp-roundtrips.ts 2>>"$LOG" || status=$?
if [ "$status" -ne 0 ]; then
  say "count failed (exit $status); last lines of $LOG:"
  grep -v '^\[db\]\|^\[req\]' "$LOG" | tail -25 >&2
fi
exit "$status"

#!/usr/bin/env bash
# Every binding suite. KV and Queues need nothing; R2 needs a real S3, because
# a SigV4 signature that is wrong by one character is a 403 with no explanation
# and no mock would ever tell you.
set -uo pipefail
cd "$(dirname "$0")/.."
FAILED=0
RESULTS=()

run() {
  local name="$1"; shift
  local log="/tmp/binding-${name}.log"
  if "$@" >"$log" 2>&1; then
    RESULTS+=("  ${name}  $(grep -cE '^  ok' "$log") ok")
  else
    RESULTS+=("  ${name}  FAILED: $(grep -E 'FAIL' "$log" | head -1 | sed 's/^ *//')")
    FAILED=$((FAILED + 1))
  fi
}

echo
echo "  Platinum Workers bindings"
echo
run kv    node test/kv-logic.mjs
run queue node test/queue-logic.mjs

# R2 runs against the fleet's own MinIO. Skipped rather than failed when it is
# not up: a suite that cannot reach its dependency has not found a bug.
SECRET="${AWS_SECRET_ACCESS_KEY:-$(python3 -c "import json;print(json.load(open('../agent/agent.config.json'))['targets']['local']['credentials']['secret_key'])" 2>/dev/null)}"
if [ -n "$SECRET" ] && curl -s -o /dev/null -m 2 "${S3_ENDPOINT:-http://127.0.0.1:19000}/minio/health/live"; then
  docker exec pt-minio mc alias set local http://127.0.0.1:9000 "${AWS_ACCESS_KEY_ID:-celldev}" "$SECRET" >/dev/null 2>&1 || true
  docker exec pt-minio mc mb local/r2test >/dev/null 2>&1 || true
  AWS_SECRET_ACCESS_KEY="$SECRET" run r2 node test/r2-logic.mjs
else
  RESULTS+=("  r2  SKIPPED (no S3 at ${S3_ENDPOINT:-http://127.0.0.1:19000})")
fi

printf '%s\n' "${RESULTS[@]}"
echo
[ "$FAILED" -eq 0 ] && echo "  every binding suite passed." || echo "  ${FAILED} suite(s) failed"
exit "$FAILED"

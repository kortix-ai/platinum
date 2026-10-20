#!/usr/bin/env bash
# THE PARITY WORKER, ON A LIVE ENVIRONMENT, END TO END.
#
#   1. `pt worker deploy` (stock celld deploy through /v1/worker-storage) the
#      service target, then the app, into one Worker;
#   2. create a cell for it on pt-celld, expose :8080;
#   3. run every claim in run.mjs through the Platinum edge;
#   4. stop and start the cell (a disk-only stop: cold boot, state from the
#      bucket) and re-run the claims whose state must have survived;
#   5. delete the cell.
#
# Needs: pt logged in to the target environment (PT_API_URL / profile), celld
# 0.6.2 and esbuild on PATH (or PT_CELLD), node 22+, and flags.cell_runtime_enabled
# plus a pt-celld template in the org. Exit 0 only if every claim passed.
#
#   verify/workers-parity/live.sh [worker-name]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${1:-parity-$(date +%s)}"
RUN="live$(date +%s)"
RAM="${PARITY_RAM_MB:-2048}"
SB=""
cleanup() { [ -n "$SB" ] && pt sandbox rm "$SB" --yes >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "== deploy $W (service target first: every celld deploy moves deploy/current.json)"
pt worker deploy "$HERE/svc" --name "$W" -q
pt worker deploy "$HERE/app" --name "$W" -q

echo "== cell"
SB=$(pt sandbox create -t pt-celld --runtime cell --worker "$W" --ram "$RAM" --name "$W" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
EXP=$(pt sandbox expose "$SB" 8080 -o json)
URL=$(echo "$EXP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["url"].split("/?")[0])')
TOKEN=$(echo "$EXP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
echo "   $SB  $URL"
for _ in $(seq 1 60); do
  [ "$(curl -s -m 5 "$URL/.well-known/celld/health?t=$TOKEN")" = '{"ok":true}' ] && break; sleep 2
done

echo "== every claim"
node "$HERE/run.mjs" "$URL" --token "$TOKEN" --run "$RUN"
MARKER=$(node "$HERE/run.mjs" "$URL" --token "$TOKEN" --run "$RUN" --only persist-write | sed -n 's/^ *marker: //p')

echo "== stop + start: a cold boot that must find the cell's state in the bucket"
pt sandbox stop "$SB" -q
pt sandbox start "$SB" -q
for _ in $(seq 1 60); do
  [ "$(curl -s -m 5 "$URL/.well-known/celld/health?t=$TOKEN")" = '{"ok":true}' ] && break; sleep 2
done
node "$HERE/run.mjs" "$URL" --token "$TOKEN" --run "$RUN" --only health,persist-read --marker "$MARKER"
echo "== and the cold-booted cell still does everything"
node "$HERE/run.mjs" "$URL" --token "$TOKEN" --run "${RUN}b"

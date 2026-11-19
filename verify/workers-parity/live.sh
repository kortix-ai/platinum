#!/usr/bin/env bash
# THE PARITY WORKER, ON A LIVE ENVIRONMENT, END TO END.
#
#   1. `pt worker deploy` (stock celld deploy through /v1/worker-storage) the
#      service target, then the app, into one Worker;
#   2. create a cell for it on pt-celld, expose :8080;
#   3. run every claim in run.mjs through the Platinum edge, and write a
#      durability marker to KV, R2, D1 and a Durable Object;
#   4. stop the cell — the host runs celld-stop first — and start it again: a
#      cold boot that must read the marker back from the bucket;
#   5. run every claim again on the cold-booted cell; delete it.
#
# Needs: pt logged in to the target environment (PT_API_URL / profile), celld
# 0.6.2 and esbuild on PATH (or PT_CELLD), node 22+, and flags.cell_runtime_enabled
# plus a celld 0.6.2 pt-celld template in the org. Exit 0 only if every claim passed.
#
#   verify/workers-parity/live.sh [worker-name]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${1:-parity-$(date +%s)}"
RUN="live$(date +%s)"
RAM="${PARITY_RAM_MB:-2048}"
SB=""
FAILED=0
cleanup() { [ -n "$SB" ] && pt sandbox rm "$SB" --yes >/dev/null 2>&1 || true; }
trap cleanup EXIT

state() { pt sandbox get "$SB" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"])'; }
wait_state() {  # $1 = wanted state, $2 = seconds
  for _ in $(seq 1 "$2"); do [ "$(state)" = "$1" ] && return 0; sleep 1; done
  echo "  FAIL $SB never reached $1 (last: $(state))"; return 1
}
wait_healthy() {
  for _ in $(seq 1 120); do
    [ "$(curl -s -m 5 "$URL/.well-known/celld/health?t=$TOKEN")" = '{"ok":true}' ] && return 0; sleep 1
  done
  echo "  FAIL $URL never answered /.well-known/celld/health"; return 1
}
claims() { node "$HERE/run.mjs" "$URL" --token "$TOKEN" "$@" || FAILED=1; }

echo "== deploy $W (service target first: every celld deploy moves deploy/current.json)"
pt worker deploy "$HERE/svc" --name "$W" -q
pt worker deploy "$HERE/app" --name "$W" -q

echo "== cell"
SB=$(pt sandbox create -t pt-celld --runtime cell --worker "$W" --ram "$RAM" --name "$W" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
EXP=$(pt sandbox expose "$SB" 8080 -o json)
URL=$(echo "$EXP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["url"].split("/?")[0])')
TOKEN=$(echo "$EXP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
echo "   $SB  $URL"
wait_healthy

echo "== every claim"
claims --run "$RUN"
MARKER=$(node "$HERE/run.mjs" "$URL" --token "$TOKEN" --run "$RUN" --only persist-write | sed -n 's/^ *marker: //p')
[ -n "$MARKER" ] || { echo "  FAIL no durability marker was written"; FAILED=1; }

echo "== redeploy: celld reads the active version's manifest back through the endpoint"
# Every first deploy of a script writes and never reads; a redeploy is the
# first GET of an object through /v1/worker-storage. It failed on dev for two
# reasons the first deploy could not show (no Content-Length from a streamed
# body; Caddy and Cloudflare re-encoding the answer).
if pt worker deploy "$HERE/app" --name "$W" -q; then
  echo "  PASS redeploy  a second deploy of the same script read its manifest back"
else
  echo "  FAIL redeploy  pt worker deploy of an existing script failed"; FAILED=1
fi

echo "== new version: the running cell adopts it in place, no restart"
# The redeploy above re-uploads the version the cell already runs. This one
# changes it (PARITY_VAR), then activates the original again: a rollback, and
# the version every claim below expects.
serves() {  # $1 = PARITY_VAR to wait for, $2 = seconds; prints how many it took
  for i in $(seq 1 "$2"); do [ "$(curl -s -m 5 "$URL/t/var?t=$TOKEN")" = "$1" ] && { echo "$i"; return 0; }; sleep 1; done; return 1
}
started() { pt sandbox get "$SB" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["started_at"])'; }
BOOT=$(started)
V1=$(pt worker get "$W" -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')
V2=$(mktemp -d); cp -R "$HERE/app/." "$V2"; sed -i.orig 's/"parity-v1"/"parity-v2"/' "$V2/wrangler.jsonc"
pt worker deploy "$V2" --name "$W" -q
if took=$(serves parity-v2 120) && [ "$(started)" = "$BOOT" ]; then
  echo "  PASS adopt     the running cell served the new version ${took}s after the deploy, same boot"
else
  echo "  FAIL adopt     the new version never reached the running cell in place"; FAILED=1
fi
if pt worker activate "$W" "$V1" -q && took=$(serves parity-v1 120); then
  echo "  PASS activate  activating the earlier version rolled the running cell back in ${took}s"
else
  echo "  FAIL activate  the running cell never went back to $V1"; FAILED=1
fi
rm -rf "$V2"

echo "== stop + start: the host hands off first, then a cold boot reads the cell back"
pt sandbox stop "$SB" -q
wait_state stopped 120
pt sandbox start "$SB" -q
wait_state running 120
wait_healthy
# The boot log lives on the rootfs, so the stop's own lines survive the boot.
STOPLOG=$(pt api "/v1/sandboxes/$SB/logs?source=boot&tail=200" | python3 -c 'import json,sys; print("\n".join(l for l in json.load(sys.stdin)["lines"] if l.startswith("[stop]")))')
if echo "$STOPLOG" | grep -q "every node exited cleanly"; then
  echo "  PASS stop     the host ran celld-stop and the node exited cleanly: $(echo "$STOPLOG" | tail -1 | cut -c1-110)"
else
  echo "  FAIL stop     no clean celld-stop in the boot log (a crash-stop): ${STOPLOG:-<none>}"; FAILED=1
fi
claims --run "$RUN" --only health,persist-read --marker "$MARKER"

echo "== and the cold-booted cell still does everything"
claims --run "${RUN}b"

echo "== delete: the cell, then the Worker and everything it stored"
pt sandbox rm "$SB" --yes >/dev/null && SB=""
if pt worker rm "$W" -q && ! pt worker get "$W" >/dev/null 2>&1; then
  echo "  PASS delete    the Worker's folder is gone and it no longer resolves"
else
  echo "  FAIL delete    pt worker rm $W did not remove it"; FAILED=1
fi

[ "$FAILED" -eq 0 ] && echo "== live parity: every claim passed ($W)" || { echo "== live parity: FAILED ($W)"; exit 1; }

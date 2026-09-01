#!/usr/bin/env bash
# STREAMING OVER A HIBERNATABLE SOCKET — and an honest boundary around it.
#
# With turns running in an alarm rather than on the request, the WebSocket is the
# only way a client sees progress. So this proves the stream carries what a
# watcher needs: which turn started, which tool ran, what it returned, when the
# turn finished.
#
# WHAT THIS DOES NOT PROVE, and an earlier version of it wrongly did:
#
#   That a socket survives the isolate being EVICTED. The worker uses
#   state.acceptWebSocket() and state.getWebSockets() — the hibernation API,
#   which celld implements and logs ("accepted hibernatable WebSocket") — so the
#   socket belongs to the runtime rather than the instance, and that is the whole
#   basis for "a parked session costs a file descriptor, not an isolate".
#
#   But I could not make celld evict a cell that holds an open socket. Not with
#   CELLD_IDLE_EVICT_S=3 and twenty seconds of silence (which evicted nothing at
#   all, even a cell with no socket), and not with CELLD_MAX_RESIDENT_CELLS=1
#   plus traffic to a second cell. An earlier run appeared to show survival, and
#   it did not: the eviction lines in the log belonged to a DIFFERENT cell, and
#   the socket whose isolate "was evicted" had never been evicted.
#
#   So the capacity claim rests on the API being the right one, not on a
#   measurement. That is worth saying out loud rather than dressing up.
set -euo pipefail
cd "$(dirname "$0")/.."
export PT_AGENT_SCRIPTED=1

CELL_PORT=${CELL_PORT:-18080}
C=pt-cell-$(python3 -c "import json;print(json.load(open('agent.config.json'))['name'])")
S=stream-$$

pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
cleanup() { node celldctl.mjs down >/dev/null 2>&1 || true; }
trap cleanup EXIT

node celldctl.mjs up >/dev/null 2>&1

echo "== the socket is accepted hibernatably =="
node test/wsstream-probe.mjs "$CELL_PORT" "$S" > /tmp/stream-out.txt 2>&1 &
PROBE=$!
sleep 2
SOCKETS=$(curl -s "http://127.0.0.1:${CELL_PORT}/sockets?c=${S}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["sockets"])')
[ "$SOCKETS" = "1" ] || fail "the cell does not hold the socket (${SOCKETS})"
docker logs "$C" 2>&1 | grep -q "accepted hibernatable WebSocket" \
  && pass "celld accepted it through the hibernation API, not accept()" \
  || fail "celld did not log a hibernatable accept — the socket is instance-bound"

echo "== a turn streams what a watcher needs =="
curl -s -o /dev/null -X POST "http://127.0.0.1:${CELL_PORT}/prompt?c=${S}&async=1" \
  -H 'content-type: application/json' \
  -d '{"text":"stream","script":[
        {"tool":"bash","id":"st1","args":{"command":"echo STREAMED"}},
        {"tool":"write","id":"st2","args":{"path":"a.txt","content":"x"}},
        {"text":"done"}]}'
wait $PROBE || true
OUT=$(cat /tmp/stream-out.txt)

for want in turn_started tool_start tool_end turn_done; do
  case "$OUT" in *"$want"*) ;; *) fail "the stream never carried ${want}: ${OUT}" ;; esac
done
pass "turn_started -> tool_start -> tool_end -> turn_done all arrived"

case "$OUT" in
  *STREAMED*) pass "tool OUTPUT reached the watcher, not just an event name" ;;
  *) fail "tool output never streamed: ${OUT}" ;;
esac
case "$OUT" in
  *"tool=bash"*) pass "the event names which tool is running" ;;
  *) fail "no tool name in the stream" ;;
esac

echo
echo "streaming holds. Socket survival across an eviction is NOT tested here — see the header."

#!/usr/bin/env bash
# EVERY REQUEST SERVED ACROSS A CONTROL-PLANE SWAP IS BILLED.
#
# The request meter counts in memory and the billing sampler writes it every
# 60 s. On 2026-09-05 a blue-green swap (the deploy of #891) retired a control
# plane that did not flush the meter on shutdown: 195 requests streamed at 1/s
# through the swap were all served (200) and 168 were billed — 27 lost. This
# script is the claim that #891 closes that: stream requests to a cell while a
# swap happens, then the meter must have moved by exactly the number served.
#
# It does not trigger a swap. Run it while a deploy-cp is in progress (or point
# SWAP_WAIT_S at a window you will swap inside of):
#   PT_TOKEN=… [PT_API_URL=…] [PT_WORKER=shop] [SWAP_WAIT_S=420] verify/cp-swap-meter-e2e.sh
set -u
API=${PT_API_URL:-https://api-dev.platinum.dev}; W=${PT_WORKER:-shop}; WAIT=${SWAP_WAIT_S:-420}
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
[ -n "${PT_TOKEN:-}" ] || { echo "  SKIP: PT_TOKEN not set"; exit 0; }
api() { curl -sS -m "${T:-120}" -H "Authorization: Bearer $PT_TOKEN" -H "content-type: application/json" "$@"; }
j() { python3 -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
CELL=$(T=300 api -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=240000" -d "{\"template\":\"pt-celld\",\"runtime\":\"cell\",\"worker\":\"$W\",\"name\":\"swap-meter-e2e-$$\",\"ram_mb\":4096}" | j 'd.get("id","")')
[ -n "$CELL" ] && pass "a cell is running for worker $W: $CELL" || { fail "cell create failed"; exit 1; }
trap 'api -X DELETE "$API/v1/sandboxes/$CELL" >/dev/null' EXIT
U=$(api -X POST "$API/v1/sandboxes/$CELL/expose" -d '{"port":8080}' | j 'd.get("url","")'); B="${U%%\?*}"; TQ=$(echo "$U" | sed -nE 's/.*[?&]t=([^&]+).*/\1/p')
for i in 1 2 3 4 5 6; do C=$(curl -s -m 30 -o /dev/null -w '%{http_code}' "${B%/}/session-read?t=$TQ"); [ "$C" = "200" ] && break; sleep 5; done
[ "$C" = "200" ] && pass "the cell answers through the edge" || { fail "edge answered $C"; exit 1; }
sleep 60   # let the sampler flush the boot requests (60 s cycle)
BEFORE=$(api "$API/v1/sandboxes/$CELL/usage" | j 'd.get("requests",0)')
OK=0; BAD=0; T0=$(date +%s)
while [ $(( $(date +%s)-T0 )) -lt "$WAIT" ]; do C=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "${B%/}/session-read?t=$TQ"); if [ "$C" = "200" ]; then OK=$((OK+1)); else BAD=$((BAD+1)); fi; sleep 1; done
[ "$BAD" -eq 0 ] && pass "$OK requests served at 1/s for ${WAIT}s, none failed (the swap itself was invisible to the client)" || fail "$BAD of $((OK+BAD)) requests failed during the window"
sleep 75   # past the next flush
AFTER=$(api "$API/v1/sandboxes/$CELL/usage" | j 'd.get("requests",0)')
[ $((AFTER-BEFORE)) -eq "$OK" ] && pass "the meter moved by exactly the $OK requests served — nothing lost to the swap (before $BEFORE, after $AFTER)" \
  || fail "served $OK, billed $((AFTER-BEFORE)) — $((OK-(AFTER-BEFORE))) requests lost across the swap (before $BEFORE, after $AFTER)"
EXPECTED_PASSES=4
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  requests across a control-plane swap on %s: %s passed, %s failed\n' "$API" "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]

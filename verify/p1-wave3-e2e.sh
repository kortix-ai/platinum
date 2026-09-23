#!/usr/bin/env bash
# verify/p1-wave3-e2e.sh — P1 wave 3: revocable preview-URL tokens +
# /files/watch SSE stream. Closes the last two checked-off boxes from
# the original spec.

set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE


PASS=0 FAIL=0
ok()   { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok()  { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()   { echo; echo "═══ $* ═══"; }

H1 "0. provision sandbox"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX" ] && ok "created $SBX" || { nok "create failed"; exit 1; }
# wait for running
for i in 1 2 3 4 5 6 7 8 9 10; do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 2
done

H1 "1. revocable preview-URL token"
RESP=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/expose -H "$H" -H "$J" -d '{"port":7777}')
TOK=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
URL=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
[ -n "$TOK" ] && ok "expose minted token (len=${#TOK})" || nok "no token in expose response"
PRE=$(curl -sSk -o /dev/null -w '%{http_code}' -m 5 "$URL")
# Acceptable codes before revoke: any non-404 (no listener gives 502/504 typically)
[ "$PRE" != "404" ] && ok "token passes pre-revoke (http=$PRE)" || nok "expose URL 404 before revoke"
REV=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/expose/revoke" -H "$H" -H "$J" -d "{\"token\":\"$TOK\",\"reason\":\"e2e-test\"}")
echo "$REV" | grep -q '"ok":true' && ok "revoke 200" || nok "revoke unexpected: $REV"
# Edge proxy refreshes its revoked-set every 5 s; give it a beat.
sleep 6
POST=$(curl -sSk -o /dev/null -w '%{http_code}' -m 5 "$URL")
[ "$POST" = "404" ] && ok "token rejected post-revoke (http=$POST)" || nok "revoked token still accepted (http=$POST)"
# Cross-sandbox revoke (different sandbox owns the token) should 403
SBX2=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
SCROSS=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX2/expose/revoke" -H "$H" -H "$J" -d "{\"token\":\"$TOK\"}")
[ "$SCROSS" = "403" ] && ok "cross-sandbox revoke rejected (403)" || nok "cross-sandbox revoke unexpectedly $SCROSS"
curl -fsS -X DELETE $API/v1/sandboxes/$SBX2 -H "$H" >/dev/null

H1 "2. /files/watch SSE stream picks up a created file"
# Use a fresh sandbox — prior steps in this script run several state changes
# against $SBX (expose/revoke loop) and on a loaded host the warm-pool VM we
# reused can be slow to settle. A separate sandbox makes the watch timing
# deterministic.
WSBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
for i in $(seq 1 15); do
  ST=$(curl -fsS $API/v1/sandboxes/$WSBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 1
done
OUT=$(mktemp)
( curl -sS -N -m 15 "$API/v1/sandboxes/$WSBX/files/watch?path=/tmp&interval_ms=500&max_seconds=12" -H "$H" > "$OUT" 2>&1 ) &
WPID=$!
# Wait for the watch endpoint's 'ready' event (emitted after initialTouch
# returns) before creating files. Without this the test races cold-sandbox
# exec latency and the test file ends up older than the watch baseline.
for i in $(seq 1 30); do
  grep -q '^event: ready' "$OUT" 2>/dev/null && break
  sleep 0.5
done
curl -fsS -X POST $API/v1/sandboxes/$WSBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","echo wave3 > /tmp/aec-w3-test.txt"]}' >/dev/null
sleep 3
curl -fsS -X POST $API/v1/sandboxes/$WSBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","echo wave3 > /tmp/aec-w3-test2.txt"]}' >/dev/null
wait $WPID 2>/dev/null
grep -q 'heartbeat' "$OUT" && ok "watch stream emits heartbeats" || nok "no heartbeats: $(head -5 $OUT)"
grep -q 'aec-w3-test' "$OUT" && ok "watch detected created file" || nok "watch missed file (out=$(grep change "$OUT" | head -5))"
rm -f "$OUT"
curl -fsS -X DELETE $API/v1/sandboxes/$WSBX -H "$H" >/dev/null

curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 3 GREEN ✓" && exit 0
exit 1

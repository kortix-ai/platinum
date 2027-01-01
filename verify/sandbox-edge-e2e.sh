#!/usr/bin/env bash
# THE SANDBOX EDGE, END TO END, ON A LIVE ENVIRONMENT.
#
# One sandbox, one exposed port, one HTTPS URL. Every hop is a claim: the guest
# has the address the database gave it (a template whose init predates the
# pt_ip= contract boots with eth0 DOWN — dev's global pt-base did, 2026-09-05),
# egress works, the edge issues a certificate on demand and serves the marker,
# and the request meter counts EXACTLY the requests sent. Opt-in by PT_TOKEN.
#
#   PT_TOKEN=… [PT_API_URL=https://api-dev.platinum.dev] [PT_TEMPLATE=pt-base] [N=5] verify/sandbox-edge-e2e.sh
set -u
API=${PT_API_URL:-https://api-dev.platinum.dev}; TPL=${PT_TEMPLATE:-pt-base}; N=${N:-5}

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

[ -n "${PT_TOKEN:-}" ] || { echo "  SKIP: PT_TOKEN not set"; exit 0; }
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
api() { curl -sS -m "${T:-60}" -H "Authorization: Bearer $PT_TOKEN" -H "content-type: application/json" "$@"; }
j() { python3 -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
ex() { api -X POST "$API/v1/sandboxes/$SBX/exec" -d "$(python3 -c 'import json,sys; print(json.dumps({"cmd": sys.argv[1], "timeout_ms": 20000}))' "$1")" | j '(d.get("result") or d).get("stdout","").strip()'; }

CREATE=$(T=120 api -X POST "$API/v1/sandboxes?wait_for_state=running" -d "{\"template\":\"$TPL\",\"cpu\":1,\"ram_mb\":512,\"name\":\"edge-e2e-$$-$RANDOM\"}")
SBX=$(echo "$CREATE" | j 'd.get("id","")')
[ -n "$SBX" ] && pass "a $TPL sandbox is running: $SBX" || { fail "sandbox create failed for template $TPL: $(echo "$CREATE" | head -c 200)"; exit 1; }
trap 'api -X DELETE "$API/v1/sandboxes/$SBX" >/dev/null' EXIT
DBIP=$(api "$API/v1/sandboxes/$SBX" | j 'd.get("internalIp") or d.get("internal_ip") or ""')
GUEST=$(ex "ip -4 -o addr show dev eth0 2>/dev/null | awk '{print \$4}' | cut -d/ -f1")
[ -n "$DBIP" ] && [ "$GUEST" = "$DBIP" ] && pass "the guest's eth0 carries the address the database gave it ($DBIP)" \
  || fail "guest eth0='$GUEST' vs database '$DBIP' — the template's init does not apply pt_ip= (predates the June 2026 contract?)"
[ "$(ex "curl -s -m 5 -o /dev/null -w '%{http_code}' $API/health 2>/dev/null || python3 -c \"import urllib.request;print(urllib.request.urlopen('$API/health',timeout=5).status)\"")" = "200" ] \
  && pass "egress from the guest reaches the API" || fail "no egress from the guest"
MARK="edge-e2e-$RANDOM"
ex "mkdir -p /srv/e && echo $MARK > /srv/e/index.html && cd /srv/e && (nohup setsid python3 -m http.server 8080 --bind 0.0.0.0 >/tmp/h.log 2>&1 </dev/null &); sleep 1; echo up" >/dev/null
URL=$(api -X POST "$API/v1/sandboxes/$SBX/expose" -d '{"port":8080}' | j 'd.get("url","")')
[ -n "$URL" ] && pass "port 8080 exposed: ${URL%%\?*}" || fail "expose returned no url"
sleep 60   # let the sampler flush anything counted before the measured window (60s cycle)
BEFORE=$(api "$API/v1/sandboxes/$SBX/usage" | j 'd.get("requests",0)')
OK=0; for i in 1 2 3 4 5 6; do CODE=$(curl -s -m 40 -o /tmp/edge-e2e.txt -w '%{http_code}' "$URL"); [ "$CODE" = "200" ] && { OK=1; break; }; sleep 8; done
grep -q "$MARK" /tmp/edge-e2e.txt 2>/dev/null && pass "the edge serves the sandbox over HTTPS (marker $MARK, attempt $i)" || fail "edge answered HTTP $CODE: $(head -c 80 /tmp/edge-e2e.txt)"
HOST=$(echo "$URL" | sed -E 's#https://([^/]+)/.*#\1#'); ISS=$(echo | openssl s_client -connect "$HOST:443" -servername "$HOST" 2>/dev/null | grep -E "^issuer=" | head -1)
echo "$ISS" | grep -qiE "Let's Encrypt|ZeroSSL|Google Trust" && pass "the certificate was issued on demand by a public CA (${ISS#issuer=})" || fail "issuer: '$ISS'"
for k in $(seq 2 "$N"); do curl -s -m 20 -o /dev/null "$URL"; done   # attempt $i above was request 1
sleep 75
AFTER=$(api "$API/v1/sandboxes/$SBX/usage" | j 'd.get("requests",0)')
[ $((AFTER-BEFORE)) -eq "$N" ] && pass "the request meter counted exactly the $N requests sent (before $BEFORE, after $AFTER)" \
  || fail "sent $N requests, meter moved by $((AFTER-BEFORE)) (before $BEFORE, after $AFTER)"
EXPECTED_PASSES=7
# ── scale to zero (S2Z=1): a box that stops itself when idle, woken by the next request ──
# Its own sandbox, created with auto_stop_minutes=1 (the field is create-time), so the
# request-count window above is never raced by an idle stop. The reconciler sweeps every
# 10 s; the edge waits up to 30 s for the resume. Measured on dev 2026-09-05: idle stop in
# 70-130 s; the wake needed the edge to hold a control-plane URL and the host's key.
if [ "${S2Z:-0}" = "1" ]; then
  Z=$(T=120 api -X POST "$API/v1/sandboxes?wait_for_state=running" -d "{\"template\":\"$TPL\",\"cpu\":1,\"ram_mb\":512,\"name\":\"edge-s2z-$$-$RANDOM\",\"auto_stop_minutes\":1}" | j 'd.get("id","")')
  [ -n "$Z" ] && pass "a sandbox with auto_stop_minutes=1 is running: $Z" || fail "s2z sandbox create failed"
  ZMARK="s2z-$RANDOM"
  api -X POST "$API/v1/sandboxes/$Z/exec" -d "$(python3 -c 'import json,sys; print(json.dumps({"cmd": sys.argv[1], "timeout_ms": 20000}))' "mkdir -p /srv/z && echo $ZMARK > /srv/z/index.html && cd /srv/z && (nohup setsid python3 -m http.server 8080 --bind 0.0.0.0 >/tmp/hz.log 2>&1 </dev/null &); sleep 1")" >/dev/null
  ZURL=$(api -X POST "$API/v1/sandboxes/$Z/expose" -d '{"port":8080}' | j 'd.get("url","")')
  curl -s -m 40 -o /dev/null "$ZURL"                                   # one request while running, then silence
  # Wait for STOPPED, not merely not-running: a stop-in-progress (`stopping`) is
  # neither served nor wakeable — a run that woke a stopping box read 404 at 30 s.
  for i in $(seq 1 36); do S=$(api "$API/v1/sandboxes/$Z" | j 'd.get("state")'); [ "$S" = "stopped" ] && break; sleep 10; done
  [ "$S" = "stopped" ] && pass "an idle sandbox stops itself (auto_stop_minutes=1, stopped after ${i}0 s)" || fail "state after ${i}0 s idle: $S"
  T0=$(python3 -c 'import time; print(int(time.time()*1000))'); CODE=$(curl -s -m 90 -o /tmp/edge-e2e-wake.txt -w '%{http_code}' "$ZURL"); T1=$(python3 -c 'import time; print(int(time.time()*1000))')
  grep -q "$ZMARK" /tmp/edge-e2e-wake.txt 2>/dev/null && pass "a request to the stopped sandbox's URL wakes it and is served ($((T1-T0)) ms, HTTP $CODE)" || fail "wake: HTTP $CODE after $((T1-T0)) ms — $(head -c 80 /tmp/edge-e2e-wake.txt)"
  api -X DELETE "$API/v1/sandboxes/$Z" >/dev/null
  EXPECTED_PASSES=10
fi
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  the sandbox edge on %s with %s: %s passed, %s failed\n' "$API" "$TPL" "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]

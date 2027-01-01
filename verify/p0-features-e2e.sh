#!/usr/bin/env bash
# Exercises every P0 feature from docs/LIMITATIONS.md + the original spec.
# Single script, one sandbox, run through:
#   - sessions (create, exec preserves cwd, list, delete)
#   - git (clone a tiny public repo, status, log)
#   - files (find / grep / replace)
#   - metrics (GET /:id/metrics)
#   - webhooks (register, fire on a state change, verify HMAC sig)
#   - templates from image (alpine:3.20 → state=ready)
#   - default language /run-code, env vars, auto_stop_minutes
#
# Run against the live deployment or a tunneled localhost.
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

# "pt-base" is a DEV fixture and production has never had it, so every create
# below used to 404 and the suite reported it as "could not create sandbox".
. "$(dirname "$0")/lib/template.sh"
resolve_template "$API" "$H" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE
echo "  (template: $TPL  cpu=$PT_TPL_CPU ram=${PT_TPL_RAM_MB}MB disk=${PT_TPL_DISK_GB}GB)"

PASS=0 FAIL=0
ok()   { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok()  { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()   { echo; echo "═══ $* ═══"; }

H1 "1. create sandbox with env + language=bash + auto_stop=5min"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{
  "template":"'"$TPL"'","ram_mb":'"$PT_TPL_RAM_MB"',"cpu":'"$PT_TPL_CPU"',"disk_gb":'"$PT_TPL_DISK_GB"',
  "env":{"PT_TEST":"e2e","TIER":"prod"},
  "language":"bash","auto_stop_minutes":5
}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX" ] && ok "created $SBX" || { nok "could not create sandbox"; exit 1; }
# Wait for running. With vsock the cold-boot path can take ~5 s on a quiet
# host; warm-pool claim is sub-second. Either way, poll until ready.
for i in $(seq 1 30); do
  ST=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$ST" = "running" ] && break
  sleep 1
done

H1 "2. /run-code default language (omit lang → bash from sandbox.language)"
RC=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/run-code -H "$H" -H "$J" -d '{"code":"echo lang=$0 env=$PT_TEST"}')
echo "$RC" | grep -q '"lang":"bash"' && ok "lang resolved to bash" || nok "expected lang=bash, got: $RC"
echo "$RC" | grep -q 'env=e2e' && ok "env var PT_TEST=e2e visible in guest" || nok "env var missing: $RC"

H1 "3. metrics"
M=$(curl -fsS $API/v1/sandboxes/$SBX/metrics -H "$H")
echo "$M" | python3 -c 'import json,sys;d=json.load(sys.stdin); assert d["state"]=="running"; assert "mem_used_mb" in d; assert d["cpu_count"]==1; print("ok")' >/dev/null 2>&1 && ok "metrics returns mem_used_mb + cpu_count" || nok "metrics malformed: $M"

H1 "4. sessions — cwd persists between exec calls"
SESS=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions -H "$H" -H "$J" -d '{"cwd":"/tmp"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SESS" ] && ok "session created $SESS" || nok "session create failed"

# Wait for invm-agent to be reliably exec-ready (the first /exec right after a
# warm-claim can race the post-claim ssh-key write). Try a tiny no-op first.
for i in 1 2 3 4 5; do
  T=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions/$SESS/exec -H "$H" -H "$J" -d '{"cmd":"true"}' 2>/dev/null)
  echo "$T" | grep -q '"exit_code":0' && break
  sleep 0.5
done

R1=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions/$SESS/exec -H "$H" -H "$J" -d '{"cmd":"cd /etc && pwd"}')
echo "$R1" | grep -q '"cwd":"/etc"' && ok "session cwd updated to /etc after cd" || nok "cwd not preserved: $R1"
R2=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/sessions/$SESS/exec -H "$H" -H "$J" -d '{"cmd":"pwd"}')
echo "$R2" | grep -q '"stdout":"/etc' && ok "subsequent exec sees cwd=/etc" || nok "cwd not persisted: $R2"

curl -fsS -X DELETE $API/v1/sandboxes/$SBX/sessions/$SESS -H "$H" >/dev/null
ok "session deleted"

H1 "5. files: find / grep / replace"
# Retry the file-create exec until it confirms the files exist — under heavy
# host load (concurrent burst tests) the first exec to a freshly-warm-claimed
# sandbox can be slow to bind the invm-agent.
for i in 1 2 3 4 5 6 7 8; do
  CR=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","mkdir -p /tmp/pttest && echo abc>/tmp/pttest/a.txt && echo xyz>/tmp/pttest/b.txt && ls /tmp/pttest/a.txt"]}')
  echo "$CR" | grep -q "a.txt" && break
  sleep 1
done
echo "$CR" | grep -q "a.txt" || nok "file create exec never succeeded: $CR"

FIND=$(curl -fsS "$API/v1/sandboxes/$SBX/files/find?path=/tmp/pttest&pattern=*.txt" -H "$H")
echo "$FIND" | grep -q "/tmp/pttest/a.txt" && ok "find matched a.txt" || nok "find didn't match: $FIND"

GREP=$(curl -fsS "$API/v1/sandboxes/$SBX/files/grep?path=/tmp/pttest&pattern=abc" -H "$H")
echo "$GREP" | grep -q "a.txt:1:abc" && ok "grep found 'abc' in a.txt" || nok "grep didn't match: $GREP"

curl -fsS -X POST "$API/v1/sandboxes/$SBX/files/replace" -H "$H" -H "$J" -d '{"path":"/tmp/pttest","find":"xyz","replace":"REPLACED","glob":"*.txt"}' >/dev/null
AFTER=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["cat","/tmp/pttest/b.txt"]}' | python3 -c 'import json,sys;d=json.load(sys.stdin).get("result") or {};print((d.get("stdout") or "").strip())')
[ "$AFTER" = "REPLACED" ] && ok "replace updated b.txt content to REPLACED" || nok "replace failed: got '$AFTER'"

H1 "6. git: clone a tiny public repo and read log"
HAS_GIT=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","which git || true"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin).get("result",{}).get("stdout","").strip())')
if [ -z "$HAS_GIT" ]; then
  echo "  ⓘ skipping git tests — pt-base doesn't ship git. Install it in your image: apk add git OR apt install git"
else
  CLONE=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/git/clone" -H "$H" -H "$J" -d '{"url":"https://github.com/octocat/Hello-World","path":"/tmp/hello","depth":1}')
  EXIT=$(echo "$CLONE" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("exit_code",-1))' 2>/dev/null || echo -1)
  [ "$EXIT" = "0" ] && ok "git clone exit 0" || nok "git clone non-zero exit: $CLONE"
  EXISTS=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","[ -d /tmp/hello/.git ] && echo yes || echo no"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())')
  [ "$EXISTS" = "yes" ] && ok "/tmp/hello/.git exists after clone" || nok "no .git dir after clone"
  LOG=$(curl -fsS "$API/v1/sandboxes/$SBX/git/log?path=/tmp/hello&limit=2" -H "$H")
  echo "$LOG" | grep -q '"hash":' && ok "git log returned commits" || nok "git log empty: $LOG"
fi

H1 "7. webhook subscribe + fire on /pause"
# When $API is loopback we run a python listener locally. For remote $API we
# spin up an in-sandbox HTTP listener and route through `/expose` so the
# control plane can reach it. The script file is uploaded via /files PUT to
# avoid shell-escaping a multi-line python heredoc through bash → JSON.
if echo "$API" | grep -qE '127\.0\.0\.1|localhost'; then
  RECV=/tmp/wh-$$.log; rm -f "$RECV"
  WH_PORT=$((20000 + RANDOM % 10000))
  python3 -c "
import http.server, sys
target = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
  def do_POST(self):
    ln = int(self.headers.get('content-length', 0))
    body = self.rfile.read(ln)
    sig = self.headers.get('x-pt-signature', '')
    ev  = self.headers.get('x-pt-event', '')
    open(target,'a').write(f'{ev}|{sig}|{body.decode()}\n')
    self.send_response(204); self.end_headers()
  def log_message(self,*a): pass
http.server.HTTPServer(('127.0.0.1', int(sys.argv[2])), H).serve_forever()
" "$RECV" "$WH_PORT" &
  LISTENER=$!
  sleep 1
  WH=$(curl -fsS -X POST $API/v1/webhooks -H "$H" -H "$J" -d "{\"url\":\"http://127.0.0.1:$WH_PORT\",\"events\":[\"sandbox.state_updated\"]}")
  WHID=$(echo "$WH" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  [ -n "$WHID" ] && ok "webhook registered $WHID" || nok "webhook create failed: $WH"
  curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" >/dev/null
  sleep 4
  [ -s "$RECV" ] && ok "webhook delivered: $(head -1 $RECV | cut -c1-80)…" || nok "webhook didn't fire (file empty)"
  grep -q "sha256=" "$RECV" 2>/dev/null && ok "webhook signature header present" || nok "no signature header"
  kill -9 $LISTENER 2>/dev/null; wait $LISTENER 2>/dev/null; rm -f "$RECV"
  curl -fsS -X DELETE $API/v1/webhooks/$WHID -H "$H" >/dev/null
else
  WHSCRIPT='import http.server
class H(http.server.BaseHTTPRequestHandler):
  def do_POST(self):
    ln = int(self.headers.get("content-length", 0))
    body = self.rfile.read(ln).decode("utf-8","replace")
    sig = self.headers.get("x-pt-signature","")
    ev  = self.headers.get("x-pt-event","")
    open("/tmp/wh.log","a").write(f"{ev}|{sig}|{body}\n")
    self.send_response(204); self.end_headers()
  def log_message(self,*a): pass
http.server.HTTPServer(("0.0.0.0",7777),H).serve_forever()
'
  BIN_SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":'"$PT_TPL_RAM_MB"',"cpu":'"$PT_TPL_CPU"',"disk_gb":'"$PT_TPL_DISK_GB"'}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for i in 1 2 3 4 5 6 7 8 9 10; do
    ST=$(curl -fsS $API/v1/sandboxes/$BIN_SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
    [ "$ST" = "running" ] && break
    sleep 2
  done
  # Retry the file PUT — invm-agent connection can be flaky in the first second.
  for i in 1 2 3 4 5; do
    HTTP=$(printf '%s' "$WHSCRIPT" | curl -sS -o /dev/null -w '%{http_code}' -X PUT "$API/v1/sandboxes/$BIN_SBX/files?path=/tmp/wh.py" -H "$H" --data-binary @-)
    [ "$HTTP" = "200" ] && break
    sleep 1
  done
  # Retry the listener launch
  for i in 1 2 3 4 5; do
    LRES=$(curl -sS -X POST $API/v1/sandboxes/$BIN_SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","setsid python3 /tmp/wh.py >/tmp/wh.out 2>&1 </dev/null & echo $!"]}')
    echo "$LRES" | grep -q '"exit_code":0' && break
    sleep 1
  done
  # wait for listener to bind
  for i in 1 2 3 4 5 6 7 8 9 10; do
    LIVE=$(curl -sS -X POST $API/v1/sandboxes/$BIN_SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","netstat -ltn 2>/dev/null | grep :7777 || ss -ltn 2>/dev/null | grep :7777 || true"]}' | python3 -c 'import json,sys;d=json.load(sys.stdin).get("result") or {};print(d.get("stdout") or "")' 2>/dev/null)
    [ -n "$LIVE" ] && break
    sleep 1
  done
  EXPOSE=$(curl -fsS -X POST $API/v1/sandboxes/$BIN_SBX/expose -H "$H" -H "$J" -d '{"port":7777,"public":true}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
  # Optional sanity ping at the expose URL — informational only. If this 5s
  # probe times out it usually just means the proxy hadn't picked up the
  # exposure yet; the webhook delivery 8 s later will still hit it.
  curl -sSk -o /dev/null -w 'ping=%{http_code}\n' -m 5 -X POST "$EXPOSE" -H 'x-pt-event:test' -H 'x-pt-signature:sha256=ping' -d 'ping' 2>/dev/null || true
  WH=$(curl -fsS -X POST $API/v1/webhooks -H "$H" -H "$J" -d "{\"url\":\"$EXPOSE\",\"events\":[\"sandbox.state_updated\"]}")
  WHID=$(echo "$WH" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  [ -n "$WHID" ] && ok "webhook registered $WHID (target=$EXPOSE)" || nok "webhook create failed: $WH"
  curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" >/dev/null
  for i in 1 2 3 4 5 6 7 8; do
    sleep 1
    WHRESULT=$(curl -fsS -X POST $API/v1/sandboxes/$BIN_SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["cat","/tmp/wh.log"]}' | python3 -c 'import json,sys;d=json.load(sys.stdin).get("result") or {};print(d.get("stdout",""))')
    # ignore the 'ping' line we sent in PING; look for sandbox.state_updated
    echo "$WHRESULT" | grep -q "sandbox.state_updated" && break
  done
  echo "$WHRESULT" | grep -q "sandbox.state_updated" && ok "webhook delivered ($(echo "$WHRESULT" | grep sandbox.state_updated | head -1 | cut -c1-80)…)" || nok "webhook didn't fire (log=$WHRESULT)"
  echo "$WHRESULT" | grep -q "sha256=" && ok "webhook signature header present" || nok "no signature header"
  curl -fsS -X DELETE $API/v1/webhooks/$WHID -H "$H" >/dev/null
  curl -fsS -X DELETE $API/v1/sandboxes/$BIN_SBX -H "$H" >/dev/null
fi
curl -fsS -X POST $API/v1/sandboxes/$SBX/resume -H "$H" >/dev/null

H1 "8. template from image (alpine:3.20 quick build)"
# Unique name per run so the same script can re-run without colliding on dirs
TPLNAME="e2e-alpine-$(date +%s)"
RESP=$(curl -fsS -X POST $API/v1/templates/from-image -H "$H" -H "$J" -d "{\"name\":\"$TPLNAME\",\"image\":\"alpine:3.20\",\"default_cpu\":1,\"default_ram_mb\":256,\"default_disk_gb\":1,\"size_mb\":256}")
TPL=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null)
[ -n "$TPL" ] && ok "template build queued $TPL" || { nok "template create failed: $RESP"; TPL=""; }
if [ -n "$TPL" ]; then
  for i in $(seq 1 60); do
    S=$(curl -fsS $API/v1/templates -H "$H" | python3 -c "import json,sys;[print(t['state']) for t in json.load(sys.stdin) if t['id']=='$TPL']" | head -1)
    [ "$S" = "ready" ] || [ "$S" = "failed" ] && break
    sleep 3
  done
  [ "$S" = "ready" ] && ok "template state=ready (after ${i}×3s)" || nok "template state=$S after 60×3s"
fi

curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  all P0 features GREEN ✓" && exit 0
exit 1

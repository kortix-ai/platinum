#!/usr/bin/env bash
# Exercises every P1 feature shipped in the latest wave:
#   - /llms.txt + /openapi.json public served
#   - MCP server stdio JSON-RPC handshake + tools/list + tools/call
#   - auto-resume on inbound HTTP via edge-proxy (pause → curl exposed port → wakes up → request goes through)
#
# Run from the repo root. Edge proxy must reach the control plane.
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
EDGE=${EDGE:-http://127.0.0.1:80}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE


PASS=0 FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok() { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()  { echo; echo "═══ $* ═══"; }

H1 "1. /llms.txt"
RES=$(curl -sS -o /tmp/llms -w "%{http_code} %{size_download}" $API/llms.txt)
echo "$RES" | grep -q "^200 " && ok "/llms.txt 200" || nok "/llms.txt $RES"
grep -q "## Core endpoints" /tmp/llms && ok "/llms.txt has Core endpoints section" || nok "/llms.txt content missing"

H1 "2. /openapi.json"
RES=$(curl -sS -o /tmp/oapi -w "%{http_code}" $API/openapi.json)
[ "$RES" = "200" ] && ok "/openapi.json 200" || nok "/openapi.json $RES"
python3 -c "import json; d=json.load(open('/tmp/oapi')); assert d['openapi'].startswith('3.'); assert '/v1/sandboxes' in d['paths']; print('paths:', len(d['paths']))" && ok "OpenAPI 3.x, paths populated" || nok "OpenAPI shape wrong"

H1 "3. MCP server (stdio JSON-RPC)"
BUN=$(command -v bun || echo /home/ubuntu/.bun/bin/bun)
# Resolve mcp-server relative to THIS script, not the caller's cwd.
SCRIPT_DIR="$(cd "$(dirname "$0")"/.. && pwd)"
MCP="$SCRIPT_DIR/packages/mcp/index.ts"
OUT=$(PT_API_URL=$API PT_TOKEN=${ADMIN_TOKEN:-dev_admin_token_change_me} $BUN "$MCP" <<EOF 2>/dev/null
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_list","arguments":{"limit":1}}}
EOF
)
echo "$OUT" | head -1 | grep -q '"protocolVersion"' && ok "MCP initialize OK" || nok "MCP initialize: $(echo "$OUT" | head -1)"
echo "$OUT" | sed -n '2p' | python3 -c 'import json,sys;d=json.load(sys.stdin);n=len(d["result"]["tools"]);assert n>=15;print("tools=",n)' >/dev/null 2>&1 && ok "MCP tools/list >=15 tools" || nok "MCP tools/list bad"
echo "$OUT" | sed -n '3p' | python3 -c 'import json,sys;d=json.load(sys.stdin);assert "content" in d["result"];print("content blocks=",len(d["result"]["content"]))' >/dev/null 2>&1 && ok "MCP tools/call returns content" || nok "MCP tools/call bad"

H1 "4. auto-resume on inbound HTTP (edge-proxy wakes a paused sandbox)"
# Boot, expose a port serving HTTP, pause, then hit the exposed URL.
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"language":"bash"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
sleep 3
# Bring up a tiny HTTP server inside the sandbox on :8080 (BusyBox httpd works on Alpine; fall back to python3 if not present).
# Start a tiny HTTP server inside the sandbox. python3 -m http.server is universally
# available; we daemonise with setsid + redirect both streams to /dev/null so the
# exec returns immediately.
curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","echo HELLO > /tmp/index.html && cd /tmp && setsid python3 -m http.server 8080 </dev/null >/dev/null 2>&1 & disown; sleep 2; ss -tlnp 2>/dev/null | grep :8080 || netstat -ltn 2>/dev/null | grep :8080 || echo no-listener"]}' >/dev/null
sleep 2
EX=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/expose -H "$H" -H "$J" -d '{"port":8080,"public":true}')
URL=$(echo "$EX" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
echo "exposed at: $URL"
# Baseline: running, should respond.
sleep 1
HTTP=$(curl -sSk -o /tmp/wake-base -w "%{http_code}" -m 5 "$URL/index.html" || echo 000)
[ "$HTTP" = "200" ] && ok "exposed URL serves while running ($HTTP)" || nok "exposed URL not serving while running: $HTTP"

# Pause and wait for state=stopped
curl -fsS -X POST $API/v1/sandboxes/$SBX/pause -H "$H" >/dev/null
for i in $(seq 1 60); do
  S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "stopped" ] && break; sleep 0.5
done
[ "$S" = "stopped" ] && ok "sandbox paused" || nok "sandbox didn't pause (state=$S)"

# Auto-resume on first inbound HTTP
START=$(date +%s)
HTTP=$(curl -sSk -o /tmp/wake-after -w "%{http_code}" -m 60 "$URL/index.html" || echo 000)
ELAPSED=$(( $(date +%s) - START ))
[ "$HTTP" = "200" ] && ok "edge-proxy auto-resumed paused sandbox and served (${ELAPSED}s)" || nok "auto-resume failed: $HTTP after ${ELAPSED}s"

curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ result ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  all P1 features GREEN ✓" && exit 0
exit 1

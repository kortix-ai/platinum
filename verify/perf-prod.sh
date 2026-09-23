#!/bin/bash
# Non-destructive perf snapshot against a LIVE control plane.
#
# Unlike perf-quick.sh (which wipes sandboxes + zeros host caps), this just
# spawns N ephemerals, execs against one, and cleans up. Safe for prod.
#
# Two flavours:
#   1. From your laptop (WAN RTT + TLS handshake included):
#        API=https://api.platinum.dev PT_ADMIN_TOK=... bash verify/perf-prod.sh
#   2. From the CP host itself (server-side numbers, no network):
#        ssh platinum-cp 'API=http://127.0.0.1:3000 PT_ADMIN_TOK=... bash perf-prod.sh'
#
set -uo pipefail
API="${API:-https://api.platinum.dev}"
TOK="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE


pct() {
  local q=$1; shift
  printf "%s\n" "$@" | sort -n | awk -v p=$q "BEGIN{c=0}{a[c++]=\$1}END{idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}"
}
mean() { printf "%s\n" "$@" | awk "{s+=\$1;c++}END{printf \"%.1f\",s/c}"; }

echo "═══ warm-pool claim latency (pt-base, n=20) ═══"
T=()
SBX_TO_DEL=()
for i in $(seq 1 20); do
  T1=$(python3 -c 'import time;print(int(time.time()*1000))')
  ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
         -d '{"template":"'"$TPL"'","type":"ephemeral","ram_mb":256,"cpu":1,"disk_gb":2}' \
         2>/dev/null | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("id",""))' 2>/dev/null)
  T2=$(python3 -c 'import time;print(int(time.time()*1000))')
  if [ -n "$ID" ]; then
    T+=($((T2 - T1)))
    SBX_TO_DEL+=("$ID")
  else
    echo "  (spawn $i failed)"
  fi
done
if [ ${#T[@]} -gt 0 ]; then
  printf "  n=%d  min=%dms  avg=%sms  P50=%dms  P95=%dms  P99=%dms  max=%dms\n" \
    ${#T[@]} $(pct 0 ${T[@]}) $(mean ${T[@]}) $(pct 50 ${T[@]}) $(pct 95 ${T[@]}) $(pct 99 ${T[@]}) $(pct 100 ${T[@]})
fi

echo
echo "═══ /exec roundtrip (vsock framed-JSON, n=20) ═══"
SBX="${SBX_TO_DEL[0]:-}"
if [ -n "$SBX" ]; then
  # wait running + invm-agent ready
  for i in $(seq 1 60); do
    R=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" -d '{"cmd":["true"]}' 2>/dev/null)
    echo "$R" | grep -q '"ok":true' && break
    sleep 0.2
  done
  EX=()
  for i in $(seq 1 20); do
    T1=$(python3 -c 'import time;print(int(time.time()*1000))')
    curl -fsS -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" -d '{"cmd":["echo","x"]}' >/dev/null 2>&1
    T2=$(python3 -c 'import time;print(int(time.time()*1000))')
    EX+=($((T2 - T1)))
  done
  printf "  n=%d  min=%dms  P50=%dms  P95=%dms  P99=%dms\n" \
    ${#EX[@]} $(pct 0 ${EX[@]}) $(pct 50 ${EX[@]}) $(pct 95 ${EX[@]}) $(pct 99 ${EX[@]})
fi

# cleanup
for sbx in "${SBX_TO_DEL[@]}"; do
  curl -fsS -X DELETE "$API/v1/sandboxes/$sbx" -H "$H" >/dev/null 2>&1
done
echo
echo "cleanup: ${#SBX_TO_DEL[@]} sbx deleted"

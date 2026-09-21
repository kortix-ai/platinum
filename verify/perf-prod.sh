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

pct() {
  local q=$1; shift
  printf "%s\n" "$@" | sort -n | awk -v p=$q "BEGIN{c=0}{a[c++]=\$1}END{idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}"
}
mean() { printf "%s\n" "$@" | awk "{s+=\$1;c++}END{printf \"%.1f\",s/c}"; }

# PICK A TEMPLATE THAT ACTUALLY EXISTS HERE, AND USE ITS OWN MINIMUMS.
#
# This used to hardcode pt-base with ram_mb=256. Against prod on 2026-09-21 that
# was 20 failures out of 20: pt-base does not exist there, and 256 is under the
# 512 floor every template on that fleet declares. A "non-destructive snapshot"
# that cannot spawn measures nothing, and the operator reading it has no idea
# why -- the script swallowed each error and printed "(spawn N failed)".
#
# Region matters as much as existence. Most of prod's templates are resident in
# us-east (left over from region bring-up), and naming one routes every create
# to that region -- which answers `no capacity` from a single node while the
# eu-west fleet sits idle. So prefer a template whose region matches the control
# plane's, and fall back to a region-less one.
TPL_JSON=$(curl -fsS "$API/v1/templates" -H "$H" 2>/dev/null)
CP_REGION=$(curl -fsS "$API/v1/regions" -H "$H" 2>/dev/null | python3 -c 'import json,sys
try:
    r=json.load(sys.stdin)
    print((r[0] or {}).get("region","") if isinstance(r,list) and r else "")
except Exception: print("")' 2>/dev/null)
read -r TPL TPL_CPU TPL_RAM TPL_DISK <<EOF
$(printf '%s' "$TPL_JSON" | CP_REGION="$CP_REGION" python3 -c '
import json,os,sys
want=os.environ.get("CP_REGION") or ""
d=json.load(sys.stdin); rows=d if isinstance(d,list) else d.get("templates") or d.get("data") or []
ready=[t for t in rows if t.get("state")=="ready"]
def score(t):
    reg=t.get("region")
    return (0 if reg==want else (1 if reg in (None,"") else 2), t.get("defaultRamMb") or t.get("default_ram_mb") or 0)
ready.sort(key=score)
if not ready: sys.exit(1)
t=ready[0]
print(t.get("name"), t.get("defaultCpu") or t.get("default_cpu") or 1,
      t.get("defaultRamMb") or t.get("default_ram_mb") or 512,
      t.get("defaultDiskGb") or t.get("default_disk_gb") or 2)' 2>/dev/null)
EOF
[ -n "${TPL:-}" ] || { echo "no ready template on $API - cannot measure"; exit 1; }
echo "═══ warm-pool claim latency ($TPL ${TPL_CPU}cpu/${TPL_RAM}MiB, region=${CP_REGION:-any}, n=20) ═══"
T=()
SBX_TO_DEL=()
for i in $(seq 1 20); do
  T1=$(python3 -c 'import time;print(int(time.time()*1000))')
  ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
         -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"ram_mb\":$TPL_RAM,\"cpu\":$TPL_CPU,\"disk_gb\":$TPL_DISK}" \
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

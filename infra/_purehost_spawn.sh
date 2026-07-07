#!/usr/bin/env bash
# Pure-host spawn load: N concurrent warm-fork spawns straight at Platinum (NO comp,
# NO opencode, NO LLM) — isolates the HOST's box capacity from the kortix agent flow.
set -u
PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local|head -1|cut -d= -f2-)
API=https://api.platinum.dev
K="$HOME/.ssh/platinum_prod_ed25519"
TPL=kortix-default-2100dc3a390a
N=${1:-16}
nowms(){ python3 -c 'import time;print(int(time.time()*1000))'; }
hstat(){ ssh -i "$K" -o StrictHostKeyChecking=no -o ConnectTimeout=8 -o BatchMode=yes ubuntu@51.158.248.121 'head -1 /proc/loadavg; free -m | grep "^Mem:"; pgrep -c cloud-hypervisor 2>/dev/null || echo 0' 2>/dev/null; }
mkdir -p /tmp/ph; rm -f /tmp/ph/*
echo "=== PURE-HOST SPAWN: $N concurrent warm-forks (no agent) ==="
echo "  baseline: $(hstat | tr '\n' ' ')"
ts=$(nowms); pids=()
for i in $(seq 1 "$N"); do
  ( t0=$(nowms)
    r=$(curl -s -m120 -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=100000" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"auto_stop_minutes\":5}")
    id=$(echo "$r"|python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('id','') if d.get('state')=='running' else '')" 2>/dev/null)
    echo "${id:-FAIL} $(( $(nowms)-t0 ))" > /tmp/ph/$i ) &
  pids+=($!)
done
peakload=0; peakram=0; peakvms=0
while :; do
  alive=0; for p in "${pids[@]}"; do kill -0 "$p" 2>/dev/null && alive=1; done; [ "$alive" = 0 ] && break
  s=$(hstat); l=$(echo "$s"|head -1|awk '{print $1}'); ram=$(echo "$s"|sed -n 2p|awk '{print $3}'); vms=$(echo "$s"|tail -1)
  awk "BEGIN{exit !(${l:-0}>$peakload)}" 2>/dev/null && peakload=$l
  [ "${ram:-0}" -gt "$peakram" ] 2>/dev/null && peakram=$ram
  [ "${vms:-0}" -gt "$peakvms" ] 2>/dev/null && peakvms=$vms
  sleep 3
done
wait
python3 - "$N" "$peakload" "$peakram" "$peakvms" "$(( ($(nowms)-ts)/1000 ))" <<'PY'
import sys,glob
N,pl,pr,pv,dur=sys.argv[1:6]
ok=0; t=[]
for f in glob.glob("/tmp/ph/*"):
    p=open(f).read().split()
    if len(p)>=2 and p[0] and p[0]!="FAIL": ok+=1; t.append(int(p[1]))
P=lambda a,q:(sorted(a)[min(len(a)-1,int(len(a)*q))] if a else 0)
print(f"  RESULT N={N}: running {ok}/{N} | spawn p50 {P(t,.5)}ms p95 {P(t,.95)}ms | host PEAK load {pl}/48 RAM {int(pr)/1024:.0f}G vms {pv} | {dur}s")
PY
for f in /tmp/ph/*; do id=$(head -1 "$f"|awk '{print $1}'); [ -n "$id" ] && [ "$id" != FAIL ] && curl -s -m15 -o /dev/null -X DELETE "$API/v1/sandboxes/$id" -H "Authorization: Bearer $PK"; done
echo "  cleaned; final running: $(curl -s -m12 "$API/v1/sandboxes" -H "Authorization: Bearer $PK"|python3 -c "import sys,json;d=json.load(sys.stdin);s=d if isinstance(d,list) else d.get('sandboxes',[]);print(sum(1 for x in s if x.get('state')=='running'))" 2>/dev/null)"
echo DONE

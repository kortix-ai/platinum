#!/usr/bin/env bash
# CAN THIS REGION SURVIVE THE HOME REGION GOING AWAY?
#
# A regional control plane reads accounts, keys and the template catalogue from
# a replicated copy and settles money through an outbox, so the claim is that a
# home-region outage costs it nothing on the sandbox path. That claim was WRONG
# the first time it was measured: with Frankfurt firewalled off at the US
# control plane, a create took 50.1 s, stop 5.1 s, start 5.3 s, and /metrics
# timed out — every call paid connect_timeout and queued on a small pool, and
# every lifecycle call wrote its audit row synchronously across the ocean.
#
# This drill is how that is kept true. It DROPS traffic to the global database
# from the control-plane host, exercises the path, and restores the firewall on
# every exit — trap first, so a failure or a Ctrl-C cannot leave a region cut
# off from its own home.
#
#   Environment, all required except the budgets:
#     PT_API       the region's API base
#     PT_KEY       an admin token for it
#     PT_CP_SSH    ssh target of the control-plane host (an alias is fine)
#     PT_TEMPLATE  a template resident in this region
#
#   Then: verify/region-outage-e2e.sh
#
# Manual tier on purpose: it takes a real deployment offline from its home for
# about a minute.
set -u
PT_API="${PT_API:-http://127.0.0.1:3000}"
: "${PT_KEY:?PT_KEY required (admin token)}"
: "${PT_CP_SSH:?PT_CP_SSH required (ssh target of the control-plane host)}"
TPL="${PT_TEMPLATE:?PT_TEMPLATE required (a template resident in this region)}"
# Budgets. Generous against the healthy numbers (create ~0.9 s, stop ~0.5 s) and
# still an order of magnitude under the broken ones.
BUDGET_CREATE_MS=${PT_BUDGET_CREATE_MS:-8000}
BUDGET_OP_MS=${PT_BUDGET_OP_MS:-4000}
AUTH=(-H "Authorization: Bearer $PT_KEY"); JSON=(-H 'Content-Type: application/json')
P=0; F=0
ok()  { printf '  \033[32mPASS\033[0m  %s\n' "$1"; P=$((P+1)); }
bad() { printf '  \033[31mFAIL\033[0m  %s — %s\n' "$1" "${2:-}"; F=$((F+1)); }
h1()  { printf '\n── %s\n' "$1"; }
api() { curl -s "${AUTH[@]}" "$@"; }
ms()  { python3 -c "import sys;print(int((int(sys.argv[2])-int(sys.argv[1]))/1000000))" "$1" "$2"; }
cpssh() { ssh -o BatchMode=yes "$PT_CP_SSH" "$@"; }

restore() { cpssh 'sudo nft delete table inet ptdrill 2>/dev/null; true'; printf '\n── firewall restored\n'; }
trap restore EXIT INT TERM

h1 "cut the control plane off from the home region's database"
CUT=$(cpssh 'sudo bash -s' <<'REMOTE'
set -u
GH=$(grep -m1 "^PT_DATABASE_URL_GLOBAL=" /etc/platinum/node.env 2>/dev/null | sed -E "s#.*@([^:/]+).*#\1#")
[ -n "$GH" ] || { echo "NO_GLOBAL_DB"; exit 0; }
IPS=$(getent ahostsv4 "$GH" | awk '{print $1}' | sort -u | tr '\n' ' ')
[ -n "$IPS" ] || { echo "NO_IPS"; exit 0; }
nft delete table inet ptdrill 2>/dev/null
nft add table inet ptdrill
nft add chain inet ptdrill out '{ type filter hook output priority -100; policy accept; }'
for ip in $IPS; do nft add rule inet ptdrill out ip daddr $ip tcp dport 5432 drop; done
echo "CUT $GH $IPS"
REMOTE
)
case "$CUT" in
  NO_GLOBAL_DB) echo "  SKIP  this control plane's own database IS the global one"; exit 0 ;;
  NO_IPS)       bad "cut the link" "could not resolve the global database host"; exit 1 ;;
  *)            ok "${CUT#CUT }" ;;
esac
sleep 3

h1 "the sandbox path keeps its own latency"
A=$(date +%s%N)
OUT=$(api -m 120 -X POST "$PT_API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" "${JSON[@]}" -d "{\"template\":\"$TPL\"}")
B=$(date +%s%N)
SBX=$(printf '%s' "$OUT" | python3 -c "import json,sys
try: print(json.load(sys.stdin).get('id',''))
except Exception: print('')")
T=$(ms "$A" "$B")
if [ -n "$SBX" ] && [ "$T" -lt "$BUDGET_CREATE_MS" ]; then ok "create ${T}ms (budget ${BUDGET_CREATE_MS}ms)"
elif [ -n "$SBX" ]; then bad "create" "${T}ms exceeds ${BUDGET_CREATE_MS}ms — the home region is on the create path again"
else bad "create" "$(printf '%s' "$OUT" | head -c 140)"; fi

if [ -n "$SBX" ]; then
  for op in "exec:POST:/exec:{\"cmd\":\"echo ok\"}" "get:GET::" "stop:POST:/stop?wait_for_state=stopped&wait_timeout_ms=60000:" "start:POST:/start?wait_for_state=running&wait_timeout_ms=60000:"; do
    name=${op%%:*}; rest=${op#*:}; verb=${rest%%:*}; rest=${rest#*:}; path=${rest%%:*}; body=${rest#*:}
    A=$(date +%s%N)
    if [ "$verb" = GET ]; then api -m 60 "$PT_API/v1/sandboxes/$SBX$path" >/dev/null
    elif [ -n "$body" ]; then api -m 90 -X POST "$PT_API/v1/sandboxes/$SBX$path" "${JSON[@]}" -d "$body" >/dev/null
    else api -m 90 -X POST "$PT_API/v1/sandboxes/$SBX$path" >/dev/null; fi
    B=$(date +%s%N); T=$(ms "$A" "$B")
    [ "$T" -lt "$BUDGET_OP_MS" ] && ok "$name ${T}ms" || bad "$name" "${T}ms exceeds ${BUDGET_OP_MS}ms"
  done
  A=$(date +%s%N); api -m 90 -X DELETE "$PT_API/v1/sandboxes/$SBX" >/dev/null; B=$(date +%s%N)
  T=$(ms "$A" "$B"); [ "$T" -lt "$BUDGET_OP_MS" ] && ok "delete ${T}ms" || bad "delete" "${T}ms exceeds ${BUDGET_OP_MS}ms"
fi

h1 "monitoring still answers while the link is down"
A=$(date +%s%N); M=$(api -m 20 "$PT_API/metrics"); B=$(date +%s%N); T=$(ms "$A" "$B")
if printf '%s' "$M" | grep -q '^platinum_region_info'; then ok "/metrics answered in ${T}ms"
else bad "/metrics" "no answer in ${T}ms — a scrape that hangs is how monitoring goes blind exactly when it matters"; fi
# The breaker is NOT asserted here. Nothing above it touches the home region —
# that is the whole point of the audit outbox — so at this moment the circuit is
# legitimately still closed. It is asserted after the global write below, which
# is the first thing that actually reaches for the link.

h1 "work that MUST reach the home region fails fast and is kept"
A=$(date +%s%N)
R=$(api -m 60 -X POST "$PT_API/v1/templates" "${JSON[@]}" -d '{"name":"outage-probe","version":"1.0.0","kernelPath":"/var/platinum/data/templates/_kernel/vmlinux","rootfsPath":"/var/platinum/data/templates/_kernel/vmlinux","defaultCpu":1,"defaultRamMb":512,"defaultDiskGb":1}')
B=$(date +%s%N); T=$(ms "$A" "$B")
printf '%s' "$R" | grep -qE 'unavailable|database' && ok "a global write refused in ${T}ms with a retryable error" \
  || bad "global write" "answered $(printf '%s' "$R" | head -c 90)"
# NOW the breaker should have tripped, and the next attempt should cost nothing.
api -m 30 -X POST "$PT_API/v1/templates" "${JSON[@]}" -d '{"name":"outage-probe-2","version":"1.0.0","kernelPath":"/x","rootfsPath":"/x","defaultCpu":1,"defaultRamMb":512,"defaultDiskGb":1}' >/dev/null 2>&1
M=$(api -m 20 "$PT_API/metrics")
if printf '%s' "$M" | grep -q '^platinum_global_db_circuit_open 1'; then
  A=$(date +%s%N)
  api -m 30 -X POST "$PT_API/v1/templates" "${JSON[@]}" -d '{"name":"outage-probe-3","version":"1.0.0","kernelPath":"/x","rootfsPath":"/x","defaultCpu":1,"defaultRamMb":512,"defaultDiskGb":1}' >/dev/null 2>&1
  B=$(date +%s%N); T=$(ms "$A" "$B")
  [ "$T" -lt 2000 ] && ok "with the breaker open the next global write failed in ${T}ms, without touching the link" \
    || bad "breaker" "open, but a call still took ${T}ms"
else
  bad "breaker" "still closed after repeated global writes: every call is paying its own timeout"
fi

restore; trap - EXIT INT TERM
h1 "after the link returns"
# Recovery is not instant by design and must not be asserted as if it were: the
# breaker holds its cooldown (up to 30 s) before it will try again, and the
# shipper backs off failed rows (5 s, then 30 s). So poll to a deadline and
# report how long it took — a number that is itself worth watching.
DEADLINE=$(( $(date +%s) + ${PT_RECOVERY_BUDGET_S:-150} ))
DRAINED=0; CLOSED=0; WAITED=0
START=$(date +%s)
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  M=$(api -m 20 "$PT_API/metrics")
  SET=$(printf '%s' "$M" | awk '/^platinum_settlement_outbox_pending/{print $2}')
  AUD=$(printf '%s' "$M" | awk '/^platinum_audit_outbox_pending/{print $2}')
  OPEN=$(printf '%s' "$M" | awk '/^platinum_global_db_circuit_open/{print $2}')
  [ "${SET:-1}" = "0" ] && [ "${AUD:-1}" = "0" ] && DRAINED=1
  [ "${OPEN:-1}" = "0" ] && CLOSED=1
  [ "$DRAINED" = "1" ] && [ "$CLOSED" = "1" ] && break
  sleep 5
done
WAITED=$(( $(date +%s) - START ))
[ "$DRAINED" = "1" ] && ok "both outboxes drained to 0 (${WAITED}s after the link returned)" \
  || bad "outbox drain" "settlement=${SET:-?} audit=${AUD:-?} still pending after ${WAITED}s"
[ "$CLOSED" = "1" ] && ok "the breaker closed again (${WAITED}s)" \
  || bad "breaker" "still open ${WAITED}s after recovery"

printf '\n════════ OUTAGE DRILL: %d pass, %d fail ════════\n' "$P" "$F"
[ "$F" -eq 0 ]

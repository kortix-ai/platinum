#!/usr/bin/env bash
# stability-e2e — production-grade liveness suite. Answers the four questions:
#
#   1. STABILITY: do running sandboxes stay reachable over time?
#      → Boot N, ping every 30s for the configured DURATION, count survivors.
#
#   2. CONTROL-PLANE RECOVERY: do sandboxes survive a control-plane restart?
#      → systemctl restart platinum-control-plane; assert sandboxes still pingable
#        and that the new control-plane can still exec into them.
#
#   3. HOST-AGENT RECOVERY: do sandboxes survive a host-agent restart?
#      → host-agent is stateless wrt running VMs (CH is a child of pid 1, not the agent).
#        Restart it and assert sandboxes keep responding.
#
#   4. CH-DEATH RECOVERY: when a sandbox's CH dies, does reconciler detect & clean up?
#      → kill -9 one CH; within ~60s reconciler must mark sandbox failed-start
#        and release its capacity.
#
# Run on the host. Usage:  N=10 DURATION=300 sudo ./verify/stability-e2e.sh
set -uo pipefail
# PT_-prefixed names FIRST. Every other suite in verify/ takes PT_API, and this
# one took a bare API — so `PT_API=https://... bash verify/stability-e2e.sh`
# ran the whole battery against http://127.0.0.1:3000, failed every probe, and
# read as a dead region rather than as a suite pointed at the wrong host. The
# bare names still work, so existing invocations are unaffected.
N=${PT_N:-${N:-5}}
DURATION=${PT_DURATION:-${DURATION:-90}}    # seconds of liveness probing
PROBE_EVERY=${PT_PROBE_EVERY:-${PROBE_EVERY:-30}}
API=${PT_API:-${API:-http://127.0.0.1:3000}}

# A template can declare a minimum; the API refuses anything under it.
RAM_MB=${PT_RAM_MB:-512}
CPU=${PT_CPU:-1}
DISK_GB=${PT_DISK_GB:-2}
# WHERE THE SERVICES ACTUALLY LIVE. On a dev box the control plane and the host
# agent share one machine and `sudo systemctl` is enough. In a real region they
# are different machines, and a suite that restarts "the host agent" locally on
# the control-plane box proves nothing about the host. Give it ssh targets and
# it restarts each service where that service runs.
CP_SSH=${PT_CP_SSH:-}
HOST_SSH=${PT_HOST_SSH:-}
# Restart the ACTIVE colour only. `platinum-control-plane@*` matches both halves
# of a blue/green pair and restarts them at once, which is not an operator
# restart — it is an outage, and the suite then reports "control-plane didn't
# come back" about a situation it created. /etc/platinum/cp-active names the
# colour that is serving; fall back to whatever is actually active, then to the
# unsuffixed unit for a single-instance box.
cp_restart_cmd='c=$(cat /etc/platinum/cp-active 2>/dev/null); \
  if [ -n "$c" ] && systemctl is-active --quiet "platinum-control-plane@$c"; then \
    sudo systemctl restart "platinum-control-plane@$c"; \
  else \
    u=$(systemctl list-units --state=active --no-legend "platinum-control-plane@*" 2>/dev/null | awk "{print \$1}" | head -1); \
    if [ -n "$u" ]; then sudo systemctl restart "$u"; else sudo systemctl restart platinum-control-plane; fi; \
  fi'
cp_restart()   { if [ -n "$CP_SSH" ];   then ssh -o BatchMode=yes "$CP_SSH" "$cp_restart_cmd"; else bash -c "$cp_restart_cmd"; fi; }
host_restart() { if [ -n "$HOST_SSH" ]; then ssh -o BatchMode=yes "$HOST_SSH" 'sudo systemctl restart platinum-host-agent'; else sudo systemctl restart platinum-host-agent; fi; }
ch_kill_one()  { if [ -n "$HOST_SSH" ]; then ssh -o BatchMode=yes "$HOST_SSH" "$1"; else bash -c "$1"; fi; }
H="Authorization: Bearer ${PT_KEY:-${ADMIN_TOKEN:-dev_admin_token_change_me}}"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE


# Run FROM the host when no ssh targets are given (the dev-box shape), or from
# anywhere when they are: the restarts and the kill go over ssh then, and this
# machine only needs to reach the API.
if [ -z "$CP_SSH" ] && [ -z "$HOST_SSH" ]; then
  [ -r /proc/1/status ] || { echo "must run on the host, or pass PT_CP_SSH and PT_HOST_SSH"; exit 1; }
fi

fail() { echo "FAIL: $*"; FAILED=1; }
FAILED=0

echo "═══ stability-e2e ═══"
echo "N=$N  DURATION=${DURATION}s  PROBE_EVERY=${PROBE_EVERY}s"
echo

# ── Section 1: boot N sandboxes ──
echo "── 1. boot $N sandboxes ──"
IDS=()
for i in $(seq 1 $N); do
  ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
    -d "{\"template\":\"$TPL\",\"ram_mb\":$RAM_MB,\"cpu\":$CPU,\"disk_gb\":$DISK_GB}" \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null || echo "")
  [ -n "$ID" ] && IDS+=("$ID")
done
echo "booted ${#IDS[@]} / $N"
[ ${#IDS[@]} -eq $N ] || fail "only ${#IDS[@]}/$N booted"

# Verify each sandbox really is reachable before continuing. Without this check
# the loop below silently times out and treats "never came up" as "reached running".
not_ready=()
for id in "${IDS[@]:-}"; do
  ok=0
  for i in $(seq 1 60); do
    R=$(curl -fsS --max-time 3 -X POST "$API/v1/sandboxes/$id/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null || echo "")
    if echo "$R" | grep -q '"ok":true'; then ok=1; break; fi
    sleep 0.5
  done
  [ $ok -eq 1 ] || not_ready+=("$id")
done
if [ ${#not_ready[@]} -gt 0 ]; then
  fail "${#not_ready[@]} of $N never became reachable: ${not_ready[*]}"
  # Drop them from IDS so later sections don't pollute results.
  IDS=("${IDS[@]/${not_ready[*]}}")
fi
echo "$((N - ${#not_ready[@]})) of $N reachable via exec"

probe_all() {
  local alive=0 dead=0 dead_ids=""
  for id in "${IDS[@]:-}"; do
    # 8 s tolerates a brief control-plane stutter during reconciler churn.
    # Two retries on failure absorbs transient connect blips.
    local ok=0
    for attempt in 1 2 3; do
      R=$(curl -fsS --max-time 8 -X POST "$API/v1/sandboxes/$id/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null || echo "")
      if echo "$R" | grep -q '"ok":true'; then ok=1; break; fi
      [ $attempt -lt 3 ] && sleep 1
    done
    if [ $ok -eq 1 ]; then alive=$((alive+1)); else dead=$((dead+1)); dead_ids="$dead_ids $id"; fi
  done
  # Status goes to stderr so the caller's `$()` only captures the integer.
  printf "  alive=%d  dead=%d%s\n" $alive $dead "$dead_ids" >&2
  echo "$dead"
}

# ── Section 2: long-running liveness ──
echo
echo "── 2. liveness over ${DURATION}s (probe every ${PROBE_EVERY}s) ──"
deadline=$(($(date +%s) + DURATION))
LIVE_FAIL=0
while [ $(date +%s) -lt $deadline ]; do
  d=$(probe_all)
  [ "$d" -gt 0 ] && LIVE_FAIL=$((LIVE_FAIL + d))
  sleep $PROBE_EVERY
done
echo "  total dead-detections during liveness: $LIVE_FAIL"
[ $LIVE_FAIL -eq 0 ] || fail "$LIVE_FAIL dead during liveness window"

# ── Section 3: control-plane restart recovery ──
echo
echo "── 3. control-plane restart recovery ──"
cp_restart
# Poll up to 30 s for health (Bun cold-start + reconciler init can be 5-15 s).
for i in $(seq 1 30); do
  HE=$(curl -fsS --max-time 2 "$API/health" 2>/dev/null | grep -c '"status":"ok"' || echo 0)
  [ "$HE" = "1" ] && break
  sleep 1
done
[ "$HE" = "1" ] || fail "control-plane didn't come back after 30s"
d=$(probe_all)
[ "$d" = "0" ] || fail "$d sandboxes unreachable after control-plane restart"
echo "  control-plane recovery  ✓"

# ── Section 4: host-agent restart recovery ──
echo
echo "── 4. host-agent restart recovery ──"
host_restart
sleep 6
d=$(probe_all)
[ "$d" = "0" ] || fail "$d sandboxes unreachable after host-agent restart"
echo "  host-agent recovery  ✓"

# ── Section 5: CH death → reconciler ──
echo
echo "── 5. CH death detection (kill -9 one sandbox's CH, expect reconciler within 60s) ──"
# Under `set -u` an empty IDS aborts here with "IDS[0]: unbound variable", which
# reads as a suite crash rather than as the earlier section's failure that it is.
if [ ${#IDS[@]} -eq 0 ]; then
  fail "no sandbox survived to section 5 — see the failures above"
  VICTIM=""
else
  VICTIM=${IDS[0]}
fi
if [ -n "$VICTIM" ]; then
# CH cmdline contains the sandbox dir path (vms/<sbx>/api.sock). pgrep on the full
# cmdline matches reliably; `pgrep -af cloud-hyper | grep` was case-sensitive on
# the ulid suffix and missed sometimes.
# The hypervisor runs on the HOST, which is not necessarily this machine.
VICTIM_PID=$(ch_kill_one "pgrep -af 'vms/${VICTIM}/' | awk '{print \$1}' | head -1")
[ -z "$VICTIM_PID" ] && VICTIM_PID=$(ch_kill_one "pgrep -af '$VICTIM' | grep cloud-hyper | awk '{print \$1}' | head -1")
if [ -z "$VICTIM_PID" ]; then
  fail "couldn't find CH pid for victim $VICTIM"
else
  echo "  killing CH pid $VICTIM_PID (sandbox $VICTIM)..."
  ch_kill_one "sudo kill -9 $VICTIM_PID"
  # Wait up to 90s for reconciler. Pass = state flips to failed-start
  # OR sandbox is reaped (404). Both prove the reconciler did its job.
  detected=0
  for i in $(seq 1 18); do
    HTTP=$(curl -s -o /tmp/.victim-body -w "%{http_code}" "$API/v1/sandboxes/$VICTIM" -H "$H" 2>/dev/null || echo 000)
    if [ "$HTTP" = "404" ]; then S="(reaped)"; detected=1; break; fi
    S=$(python3 -c 'import json,sys;print(json.load(open("/tmp/.victim-body"))["state"])' 2>/dev/null || echo "?")
    if [ "$S" = "failed-start" ]; then detected=1; break; fi
    sleep 5
  done
  if [ $detected -eq 1 ]; then
    echo "  reconciler detected dead CH after ${i}×5s (state=$S)  ✓"
  else
    fail "reconciler didn't react to $VICTIM CH death (state=$S after 90s)"
  fi
fi

fi

# ── Cleanup ──
echo
echo "── cleanup ──"
for id in "${IDS[@]:-}"; do
  curl -fsS -X DELETE "$API/v1/sandboxes/$id" -H "$H" >/dev/null 2>&1 &
done
wait

echo
[ $FAILED -eq 0 ] && { echo "PASS — sandboxes stable across $DURATION s + 3 recovery scenarios"; exit 0; }
exit 1

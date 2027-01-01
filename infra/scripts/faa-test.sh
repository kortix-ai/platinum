#!/usr/bin/env bash
# FAA-grade sandbox lifecycle test harness for Platinum.
#
# Runs a battery of scenarios end-to-end against the live CP and asserts
# per-scenario perf budgets + functional invariants. Designed to catch
# regressions in:
#   - cold-boot spawn (rootfs.ext4 → running)
#   - same-host /stop + /resume cycle (CH snapshot restore)
#   - rapid /stop+/resume cycles (no socket / TAP leaks)
#   - concurrent spawn (N parallel; no scheduler / cgroup / CAS races)
#   - functional post-resume — /exec works after a restore round-trip
#
# Exit code = 0 if all scenarios pass within budget AND functional checks
# succeed. Non-zero = at least one failure; banner above shows which.
#
# Usage:
#   PT_TOKEN=<admin> infra/scripts/faa-test.sh           # full suite
#   PT_TOKEN=<admin> infra/scripts/faa-test.sh quick     # skip kortix stress
#   PT_REGION=waw-3 PT_TOKEN=… infra/scripts/faa-test.sh # pin region

set -uo pipefail

API="${PT_API:-https://api.platinum.dev}"
TOKEN="${PT_TOKEN:?PT_TOKEN env required (admin token)}"
REGION="${PT_REGION:-waw-3}"  # default: idle host so perf numbers are stable
QUICK="${1:-}"

pass=0
fail=0
fail_lines=()

ok()   { echo -e "  \033[32m✓\033[0m $*"; pass=$((pass+1)); }
bad()  { echo -e "  \033[31m✗\033[0m $*"; fail=$((fail+1)); fail_lines+=("$*"); }
log()  { echo -e "\033[36m▶ $*\033[0m"; }
ms()   { echo "$(( ($(date +%s%N) - $1) / 1000000 ))"; }

api() {
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -X "$method" "$API$path" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "$body" 2>&1
  else
    curl -sS -X "$method" "$API$path" -H "Authorization: Bearer $TOKEN" 2>&1
  fi
}

spawn() {
  local tpl="$1" cpu="$2" ram="$3" disk="$4"
  local body
  body=$(printf '{"template":"%s","cpu":%d,"ram_mb":%d,"disk_gb":%d,"region":"%s","skipWarmPool":true}' "$tpl" "$cpu" "$ram" "$disk" "$REGION")
  api POST "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=180000" "$body" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('id') or d.get('error',''))"
}

state() {
  api GET "/v1/sandboxes/$1" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('state','?'))"
}

wait_state() {
  local sbx="$1" target="$2" timeout_s="${3:-60}"
  local deadline=$(( $(date +%s) + timeout_s ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    local s; s=$(state "$sbx")
    [ "$s" = "$target" ] && return 0
    [ "$s" = "failed-start" ] && return 1
    sleep 0.2
  done
  return 1
}

cleanup() {
  [ "$#" -eq 0 ] && return
  local sbxs=("$@")
  for sbx in "${sbxs[@]}"; do
    [[ "$sbx" =~ ^sbx_ ]] && api DELETE "/v1/sandboxes/$sbx" > /dev/null 2>&1 &
  done
  wait 2>/dev/null
  # DELETE returns 200 with state=stopping; the host-agent then asynchronously
  # tears down CH + tap + IP slot and reports `deleted` back to
  # the CP, which decrements host.cpu_allocated/ram_allocated. A subsequent
  # spawn in the same region can race that release. Poll each sandbox until
  # the API returns 404 (or state=deleted), cap at 20 s per cleanup batch.
  local deadline=$(( $(date +%s) + 20 ))
  for sbx in "${sbxs[@]}"; do
    [[ "$sbx" =~ ^sbx_ ]] || continue
    while [ "$(date +%s)" -lt "$deadline" ]; do
      local code
      code=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes/$sbx" -H "Authorization: Bearer $TOKEN" 2>&1)
      [ "$code" = "404" ] && break
      local st
      st=$(state "$sbx" 2>/dev/null)
      [ "$st" = "deleted" ] && break
      sleep 0.3
    done
  done
  # The scheduler's saturation guard (HOST_CPU_REFUSE_PCT) reads
  # metadata.cpu_used_pct from the host's most recent heartbeat (5 s
  # cadence). After tearing down N sandboxes the host's real CPU stays
  # elevated for a beat before the next heartbeat reports it as cool,
  # so an immediate spawn can still bounce with 'no_capacity'. Burn
  # one heartbeat cycle so the saturation gate sees fresh numbers.
  sleep 6
}

# ── budgets (ms) ──────────────────────────────────────────────────────
# v52 copy-mode budgets. Tracking measured E2E (CP RTT + state polling
# included), not host-agent layer. ~2× headroom over the best-observed
# numbers so transient load on the host doesn't false-alarm. UFFD
# ondemand is faster on big VMs (3×) but CH v52 has a re-snapshot bug
# (see pause.go) that wedges the guest on subsequent cycles — disabled
# until upstream fix.
BUDGET_COLD_BOOT_PTBASE=3000
BUDGET_COLD_BOOT_KORTIX=5000
BUDGET_STOP_PTBASE=2500     # observed 700-900 ms
BUDGET_STOP_KORTIX=4000     # observed 1100-1400 ms
BUDGET_RESUME_PTBASE=2500   # observed 700-850 ms
BUDGET_RESUME_KORTIX=4000   # observed 1100-1600 ms
BUDGET_CONCURRENT_SPAWN=8000

assert_le() {
  local label="$1" actual="$2" budget="$3"
  if [ "$actual" -le "$budget" ]; then
    ok "$label ${actual}ms (budget ${budget}ms)"
  else
    bad "$label ${actual}ms exceeds ${budget}ms"
  fi
}

# ── scenario 1: cold-boot perf ────────────────────────────────────────
scenario_cold_boot() {
  log "scenario 1: cold-boot spawn (idle host)"
  local sbx1 sbx2 t0

  t0=$(date +%s%N)
  sbx1=$(spawn pt-base 1 768 2)
  if [[ "$sbx1" =~ ^sbx_ ]]; then
    assert_le "pt-base cold-boot" "$(ms "$t0")" "$BUDGET_COLD_BOOT_PTBASE"
  else
    bad "pt-base cold-boot spawn failed: $sbx1"
  fi

  t0=$(date +%s%N)
  sbx2=$(spawn kortix-computer 4 8192 16)
  if [[ "$sbx2" =~ ^sbx_ ]]; then
    assert_le "kortix-computer cold-boot" "$(ms "$t0")" "$BUDGET_COLD_BOOT_KORTIX"
  else
    bad "kortix-computer cold-boot spawn failed: $sbx2"
  fi

  cleanup "$sbx1" "$sbx2"
}

# ── scenario 2: stop + resume cycle ───────────────────────────────────
scenario_stop_resume() {
  log "scenario 2: stop + resume cycle"
  local sbx t0

  sbx=$(spawn pt-base 1 768 2)
  if ! [[ "$sbx" =~ ^sbx_ ]]; then bad "spawn for stop-resume"; return; fi

  t0=$(date +%s%N)
  api POST "/v1/sandboxes/$sbx/stop" > /dev/null
  wait_state "$sbx" stopped 60 || { bad "pt-base /stop"; cleanup "$sbx"; return; }
  assert_le "pt-base /stop" "$(ms "$t0")" "$BUDGET_STOP_PTBASE"

  t0=$(date +%s%N)
  api POST "/v1/sandboxes/$sbx/resume" > /dev/null
  wait_state "$sbx" running 30 || { bad "pt-base /resume"; cleanup "$sbx"; return; }
  assert_le "pt-base /resume" "$(ms "$t0")" "$BUDGET_RESUME_PTBASE"

  cleanup "$sbx"

  sbx=$(spawn kortix-computer 4 8192 16)
  if ! [[ "$sbx" =~ ^sbx_ ]]; then bad "spawn kortix for stop-resume"; return; fi

  t0=$(date +%s%N)
  api POST "/v1/sandboxes/$sbx/stop" > /dev/null
  wait_state "$sbx" stopped 120 || { bad "kortix /stop"; cleanup "$sbx"; return; }
  assert_le "kortix-computer /stop" "$(ms "$t0")" "$BUDGET_STOP_KORTIX"

  t0=$(date +%s%N)
  api POST "/v1/sandboxes/$sbx/resume" > /dev/null
  wait_state "$sbx" running 60 || { bad "kortix /resume"; cleanup "$sbx"; return; }
  assert_le "kortix-computer /resume" "$(ms "$t0")" "$BUDGET_RESUME_KORTIX"

  cleanup "$sbx"
}

# ── scenario 3: rapid stop+resume cycles ──────────────────────────────
scenario_rapid_cycles() {
  log "scenario 3: rapid stop+resume cycles (3× on pt-base)"
  local sbx t0
  sbx=$(spawn pt-base 1 768 2)
  if ! [[ "$sbx" =~ ^sbx_ ]]; then bad "spawn for rapid-cycles"; return; fi

  for i in 1 2 3; do
    api POST "/v1/sandboxes/$sbx/stop" > /dev/null
    wait_state "$sbx" stopped 60 || { bad "rapid cycle $i: stop"; cleanup "$sbx"; return; }
    t0=$(date +%s%N)
    api POST "/v1/sandboxes/$sbx/resume" > /dev/null
    wait_state "$sbx" running 30 || { bad "rapid cycle $i: resume"; cleanup "$sbx"; return; }
    assert_le "rapid cycle $i resume" "$(ms "$t0")" "$BUDGET_RESUME_PTBASE"
  done
  cleanup "$sbx"
}

# ── scenario 4: concurrent spawn ──────────────────────────────────────
scenario_concurrent() {
  log "scenario 4: 8 concurrent pt-base spawns"
  local t0=$(date +%s%N)
  local pids=() sbxs=()
  local tmpdir; tmpdir=$(mktemp -d)
  for i in 1 2 3 4 5 6 7 8; do
    ( spawn pt-base 1 768 2 > "$tmpdir/$i" ) &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p"; done
  local ok_count=0
  for i in 1 2 3 4 5 6 7 8; do
    local s; s=$(<"$tmpdir/$i")
    [[ "$s" =~ ^sbx_ ]] && { ok_count=$((ok_count+1)); sbxs+=("$s"); }
  done
  rm -rf "$tmpdir"
  if [ "$ok_count" -eq 8 ]; then
    assert_le "concurrent 8× spawn" "$(ms "$t0")" "$BUDGET_CONCURRENT_SPAWN"
  else
    bad "only $ok_count/8 concurrent spawns succeeded"
  fi
  cleanup "${sbxs[@]:-}"
}

# ── scenario 5: functional ────────────────────────────────────────────
scenario_functional() {
  log "scenario 5: functional post-resume (exec works after restore)"
  local sbx
  sbx=$(spawn pt-base 1 768 2)
  if ! [[ "$sbx" =~ ^sbx_ ]]; then bad "spawn for functional"; return; fi

  local pre
  pre=$(api POST "/v1/sandboxes/$sbx/exec" '{"cmd":["uname","-r"]}' \
    | python3 -c "import sys,json; print(json.load(sys.stdin).get('result',{}).get('exit_code',-1))" 2>/dev/null)
  if [ "$pre" = "0" ]; then ok "exec pre-stop returns 0"; else bad "exec pre-stop exit=$pre"; cleanup "$sbx"; return; fi

  api POST "/v1/sandboxes/$sbx/stop" > /dev/null
  wait_state "$sbx" stopped 60 || { bad "functional stop"; cleanup "$sbx"; return; }
  api POST "/v1/sandboxes/$sbx/resume" > /dev/null
  wait_state "$sbx" running 30 || { bad "functional resume"; cleanup "$sbx"; return; }

  local post
  post=$(api POST "/v1/sandboxes/$sbx/exec" '{"cmd":["echo","alive"]}' \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('result',{}).get('stdout','').strip())" 2>/dev/null)
  if [ "$post" = "alive" ]; then ok "exec post-resume sees guest OS alive"; else bad "exec post-resume stdout=$post"; fi
  cleanup "$sbx"
}

# ── scenario 6: kortix stress (skipped in quick) ──────────────────────
scenario_kortix_stress() {
  [ "$QUICK" = "quick" ] && { log "scenario 6: SKIPPED (quick mode)"; return; }
  log "scenario 6: 5× kortix-computer stop+resume cycles"
  local sbx t0
  sbx=$(spawn kortix-computer 4 8192 16)
  if ! [[ "$sbx" =~ ^sbx_ ]]; then bad "spawn for kortix stress"; return; fi

  for i in 1 2 3 4 5; do
    api POST "/v1/sandboxes/$sbx/stop" > /dev/null
    wait_state "$sbx" stopped 120 || { bad "kortix-stress cycle $i: stop"; cleanup "$sbx"; return; }
    t0=$(date +%s%N)
    api POST "/v1/sandboxes/$sbx/resume" > /dev/null
    wait_state "$sbx" running 60 || { bad "kortix-stress cycle $i: resume"; cleanup "$sbx"; return; }
    assert_le "kortix-stress cycle $i resume" "$(ms "$t0")" "$BUDGET_RESUME_KORTIX"
  done
  cleanup "$sbx"
}

# ── go ────────────────────────────────────────────────────────────────
log "PT_API=$API region=$REGION quick=${QUICK:-no}"
scenario_cold_boot
scenario_stop_resume
scenario_rapid_cycles
scenario_concurrent
scenario_functional
scenario_kortix_stress

echo
log "summary: $pass passed, $fail failed"
if [ "$fail" -gt 0 ]; then
  for line in "${fail_lines[@]}"; do echo "  ✗ $line"; done
  exit 1
fi
exit 0

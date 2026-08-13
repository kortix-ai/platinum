#!/usr/bin/env bash
# Lane-aware stability and process-recovery guard.
#
# Proves through the public edge that:
#   1. running sandboxes remain exec-reachable during a fixed observation window;
#   2. an active control-plane process restart preserves every guest;
#   3. restarting each placement host's agent preserves every guest;
#   4. killing one guest's Cloud Hypervisor converges to failed-start and releases
#      exactly that sandbox's CPU allocation without harming its neighbours.
#
# This script runs from the verifier workstation. Host faults are routed to the
# sandbox's authoritative placement host; it must never assume it is itself a host.

set -uo pipefail

LANE="${PT_VERIFY_LANE:-}"
API="${PT_API_URL:-${API:-}}"
TOK="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
CP_SSH="${PT_CP_SSH:-}"
HOST_SSH="${PT_HOST_SSH:-}"
N="${N:-5}"
DURATION="${DURATION:-90}"
PROBE_EVERY="${PROBE_EVERY:-15}"

[ "$LANE" = "agent1" ] || { echo "refusing destructive stability guard outside PT_VERIFY_LANE=agent1" >&2; exit 2; }
[ "$API" = "https://agent1-api.platinum.dev" ] || { echo "refusing unexpected agent1 API: $API" >&2; exit 2; }
[ -n "$TOK" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN" >&2; exit 2; }
[ -n "$CP_SSH" ] || { echo "PT_CP_SSH is required" >&2; exit 2; }
[ -n "$HOST_SSH" ] || { echo "PT_HOST_SSH is required" >&2; exit 2; }

H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
PASS=0
FAIL=0
IDS=()
CREATION_HOST_IDS=()

pass() { printf "  PASS  %-52s %s\n" "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf "  FAIL  %-52s %s\n" "$1" "${2:-}"; FAIL=$((FAIL + 1)); }
section() { printf "\n── %s ──\n" "$1"; }

api_get() {
  curl --max-time 15 -fsSL -H "$H" "$API$1"
}
api_post() {
  local body=${2:-}
  [ -n "$body" ] || body='{}'
  curl --max-time "${3:-20}" -fsSL -X POST -H "$H" -H "$J" -d "$body" "$API$1"
}
api_delete() {
  curl --max-time 15 -fsSL -X DELETE -H "$H" "$API$1" -o /dev/null
}
ssh_host_ip() {
  local ip=$1
  shift
  ssh -o BatchMode=yes -o ConnectTimeout=8 -o "HostName=$ip" "$HOST_SSH" "$@"
}

cleanup() {
  local id pid
  local -a pids=()
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    (api_delete "/v1/sandboxes/$id" >/dev/null 2>&1 || true) &
    pids+=("$!")
  done < <(printf '%s\n' "${IDS[@]}" | sed '/^$/d' | sort -u)
  for pid in "${pids[@]}"; do wait "$pid" || true; done
}
trap cleanup EXIT

exec_ok() {
  local id=$1
  local marker=${2:-stability-ok}
  local timeout=${3:-5}
  local result
  result=$(api_post "/v1/sandboxes/$id/exec" "{\"cmd\":[\"printf\",\"$marker\"]}" "$timeout" 2>/dev/null) || return 1
  printf '%s' "$result" | jq -e --arg marker "$marker" \
    '((.result.ok // .ok) == true) and ((.result.stdout // .stdout // "") | contains($marker))' \
    >/dev/null 2>&1
}

probe_all() {
  local phase=$1 timeout=${2:-5} id pid i
  local dead=0
  local -a pids=()
  # Fan out one bounded request per guest. Serial probing made a nominal 30s
  # recovery window take N*10s per attempt and coordinatedly omitted every
  # guest behind the first slow one. The invariant is fleet-wide at one point
  # in time, so its oracle must be concurrent too.
  for id in "${IDS[@]}"; do
    exec_ok "$id" "stable-$phase" "$timeout" &
    pids+=("$!")
  done
  for i in "${!pids[@]}"; do
    pid=${pids[$i]}
    if ! wait "$pid"; then
      dead=$((dead + 1))
      printf '    unreachable: %s during %s\n' "${IDS[$i]}" "$phase" >&2
    fi
  done
  [ "$dead" -eq 0 ]
}

wait_all_exec() {
  local phase=$1 timeout=${2:-30} started_ms=${3:-}
  local deadline_ms now_ms remaining_ms request_timeout
  [ -n "$started_ms" ] || started_ms=$(date +%s%3N)
  deadline_ms=$((started_ms + timeout * 1000))
  while :; do
    now_ms=$(date +%s%3N)
    remaining_ms=$((deadline_ms - now_ms))
    [ "$remaining_ms" -gt 0 ] || return 1
    request_timeout=$(((remaining_ms + 999) / 1000))
    [ "$request_timeout" -gt 3 ] && request_timeout=3
    if probe_all "$phase" "$request_timeout"; then
      now_ms=$(date +%s%3N)
      [ "$now_ms" -le "$deadline_ms" ] || return 1
      printf '%s' "$((now_ms - started_ms))"
      return 0
    fi
    sleep 0.5
  done
}

sandbox_detail() {
  api_get "/v1/sandboxes/$1"
}

wait_sandbox_detail() {
  local id=$1 timeout=${2:-15} detail host_id
  local deadline=$(( $(date +%s) + timeout ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    detail=$(sandbox_detail "$id" 2>/dev/null || printf '{}')
    host_id=$(printf '%s' "$detail" | jq -r '.hostId // .host_id // empty' 2>/dev/null)
    if [ -n "$host_id" ]; then
      printf '%s' "$detail"
      return 0
    fi
    sleep 0.5
  done
  return 1
}

host_ip_for_id() {
  local search_id=$1
  printf '%s' "$HOSTS" | jq -r --arg search_id "$search_id" \
    'map({key: .id, value: (.public_ip // .publicIp // "")}) | from_entries | .[$search_id] // empty'
}

echo "═══ stability-e2e (lane=$LANE) ═══"
echo "N=$N DURATION=${DURATION}s PROBE_EVERY=${PROBE_EVERY}s"

TEMPLATES=$(api_get /v1/templates) || { echo "cannot list templates" >&2; exit 2; }
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template" >&2; exit 2; }
template_field() {
  printf '%s' "$TEMPLATES" | jq -r --arg name "$TPL" --arg field "$1" --argjson fallback "$2" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }
CPU=$(at_least 1 "$(template_field defaultCpu 1)")
RAM=$(at_least 256 "$(template_field defaultRamMb 256)")
DISK=$(at_least 2 "$(template_field defaultDiskGb 2)")
HOSTS=$(api_get /v1/admin/hosts) || { echo "cannot list hosts" >&2; exit 2; }
READY_HOSTS=$(printf '%s' "$HOSTS" | jq '[.[] | select(.state == "ready")] | length')
[ "$READY_HOSTS" -ge 1 ] || { echo "no ready hosts" >&2; exit 2; }
pass "lane fixture discovered" "$TPL cpu=$CPU ram=${RAM}MiB disk=${DISK}GiB hosts=$READY_HOSTS"

section "1. boot and fixed-window liveness"
for i in $(seq 1 "$N"); do
  response=$(api_post /v1/sandboxes \
    "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"metadata\":{\"verify\":\"stability\"}}" \
    20 2>/dev/null) || response='{}'
  created_id=$(printf '%s' "$response" | jq -r '.id // empty' 2>/dev/null)
  created_host_id=$(printf '%s' "$response" | jq -r '.host_id // .hostId // empty' 2>/dev/null)
  if [ -n "$created_id" ] && [ -n "$created_host_id" ]; then
    IDS+=("$created_id")
    CREATION_HOST_IDS+=("$created_host_id")
  fi
done
if [ "${#IDS[@]}" -eq "$N" ]; then
  pass "all sandboxes accepted" "${#IDS[@]}/$N"
else
  fail "all sandboxes accepted" "${#IDS[@]}/$N"
fi

if initial_ready_ms=$(wait_all_exec initial-ready 90); then
  ready=${#IDS[@]}
  pass "all sandboxes exec-ready" "$ready/$N RTO=${initial_ready_ms}ms"
else
  ready=0
  fail "all sandboxes exec-ready" "fleet did not converge within 90s"
fi
[ "$ready" -gt 0 ] || { echo "PASS: $PASS  FAIL: $FAIL"; exit 1; }

deadline=$(( $(date +%s) + DURATION ))
windows=0
dead_windows=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  windows=$((windows + 1))
  probe_all "window-$windows" || dead_windows=$((dead_windows + 1))
  remaining=$((deadline - $(date +%s)))
  [ "$remaining" -gt 0 ] || break
  [ "$remaining" -lt "$PROBE_EVERY" ] && sleep "$remaining" || sleep "$PROBE_EVERY"
done
if [ "$dead_windows" -eq 0 ]; then
  pass "fixed-window exec liveness" "$windows/$windows windows, ${#IDS[@]} guests"
else
  fail "fixed-window exec liveness" "$dead_windows/$windows windows had a failure"
fi

# Cache the victim's authoritative placement before any service restart. During
# agent re-registration the public detail can briefly omit host_id even though
# the guest remains reachable; fault routing must not race that transient view.
VICTIM="${IDS[0]}"
VICTIM_HOST_ID="${CREATION_HOST_IDS[0]}"
VICTIM_HOST_IP=$(host_ip_for_id "$VICTIM_HOST_ID")
[ -n "$VICTIM_HOST_IP" ] || {
  known_host_ids=$(printf '%s' "$HOSTS" | jq -r '[.[].id] | join(",")')
  fail "cache victim placement before faults" "$VICTIM host=$VICTIM_HOST_ID known=$known_host_ids"
  echo "PASS: $PASS  FAIL: $FAIL"
  exit 1
}

section "2. control-plane process restart"
active_unit=$(ssh -o BatchMode=yes -o ConnectTimeout=8 "$CP_SSH" \
  "systemctl list-units --type=service --state=running 'platinum-control-plane@*.service' --no-legend | awk 'NR==1{print \$1}'" \
  2>/dev/null | tr -d '\r')
if [[ "$active_unit" =~ ^platinum-control-plane@(blue|green)\.service$ ]]; then
  cp_restart_started_ms=$(date +%s%3N)
  if ssh -o BatchMode=yes -o ConnectTimeout=8 "$CP_SSH" "sudo -n systemctl restart '$active_unit'" >/dev/null 2>&1; then
    cp_health=false
    for _ in $(seq 1 45); do
      if curl --max-time 3 -fsSL "$API/health" | jq -e '.status == "ok"' >/dev/null 2>&1; then cp_health=true; break; fi
      sleep 1
    done
    [ "$cp_health" = true ] && pass "control plane returned healthy" "$active_unit" || fail "control plane returned healthy" "45s timeout"
    if cp_rto_ms=$(wait_all_exec cp-restart 30 "$cp_restart_started_ms"); then
      pass "guests recover after control-plane restart" "RTO=${cp_rto_ms}ms, ${#IDS[@]}/${#IDS[@]}"
    else
      fail "guests recover after control-plane restart" "fleet exceeded 30s from restart initiation"
    fi
  else
    fail "restart active control plane" "$active_unit"
  fi
else
  fail "resolve active control-plane unit" "got '$active_unit'"
fi

section "3. placement-aware host-agent restart"
PLACEMENT_IPS=()
for host_id in "${CREATION_HOST_IDS[@]}"; do
  host_ip=$(host_ip_for_id "$host_id")
  [ -n "$host_ip" ] && PLACEMENT_IPS+=("$host_ip")
done
UNIQUE_PLACEMENT_IPS=()
while IFS= read -r host_ip; do
  [ -n "$host_ip" ] && UNIQUE_PLACEMENT_IPS+=("$host_ip")
done < <(printf '%s\n' "${PLACEMENT_IPS[@]}" | sed '/^$/d' | sort -u)
PLACEMENT_IPS=("${UNIQUE_PLACEMENT_IPS[@]}")
if [ "${#PLACEMENT_IPS[@]}" -eq 0 ]; then
  fail "resolve placement hosts" "no host IPs"
else
  host_restart_fail=0
  host_restart_rtos=()
  for host_ip in "${PLACEMENT_IPS[@]}"; do
    host_restart_started_ms=$(date +%s%3N)
    if ssh_host_ip "$host_ip" "sudo -n systemctl restart platinum-host-agent && sudo -n systemctl is-active platinum-host-agent" >/dev/null 2>&1; then
      if rto_ms=$(wait_all_exec "host-agent-$host_ip" 30 "$host_restart_started_ms"); then
        host_restart_rtos+=("${rto_ms}ms")
      else
        host_restart_fail=$((host_restart_fail + 1))
      fi
    else
      host_restart_fail=$((host_restart_fail + 1))
    fi
  done
  if [ "$host_restart_fail" -eq 0 ]; then
    pass "guests recover after placement-agent restarts" "${#PLACEMENT_IPS[@]} host(s), RTO=${host_restart_rtos[*]}, ${#IDS[@]} guests"
  else
    fail "guests recover after placement-agent restarts" "$host_restart_fail/${#PLACEMENT_IPS[@]} exceeded 30s"
  fi
fi

section "4. single-VM process death isolation and convergence"
HOSTS_BEFORE=$(api_get /v1/admin/hosts 2>/dev/null || printf '[]')
ALLOC_BEFORE=$(printf '%s' "$HOSTS_BEFORE" | jq -r --arg id "$VICTIM_HOST_ID" '.[] | select(.id == $id) | (.cpu_allocated // .cpuAllocated // -1)')

if [ -z "$VICTIM_HOST_IP" ]; then
  fail "resolve victim placement" "$VICTIM"
else
  fault_at=$(date +%s%3N)
  if ssh_host_ip "$VICTIM_HOST_IP" \
    "pid=\$(pgrep -f 'cloud-hypervisor.*$VICTIM' | head -1); test -n \"\$pid\"; sudo -n kill -9 \"\$pid\"" \
    >/dev/null 2>&1; then
    converged=false
    state=unknown
    for _ in $(seq 1 30); do
      detail=$(sandbox_detail "$VICTIM" 2>/dev/null || printf '{}')
      state=$(printf '%s' "$detail" | jq -r '.state // "unknown"')
      if [ "$state" = "failed-start" ]; then converged=true; break; fi
      sleep 1
    done
    detected_ms=$(( $(date +%s%3N) - fault_at ))
    [ "$converged" = true ] && pass "dead VM converges to failed-start" "${detected_ms}ms" || fail "dead VM converges to failed-start" "state=$state after 30s"

    HOSTS_AFTER=$(api_get /v1/admin/hosts 2>/dev/null || printf '[]')
    ALLOC_AFTER=$(printf '%s' "$HOSTS_AFTER" | jq -r --arg id "$VICTIM_HOST_ID" '.[] | select(.id == $id) | (.cpu_allocated // .cpuAllocated // -1)')
    if [ "$ALLOC_BEFORE" -ge 0 ] && [ "$ALLOC_AFTER" -eq $((ALLOC_BEFORE - CPU)) ]; then
      pass "dead VM releases exact CPU allocation" "$ALLOC_BEFORE → $ALLOC_AFTER"
    else
      fail "dead VM releases exact CPU allocation" "$ALLOC_BEFORE → $ALLOC_AFTER, expected -$CPU"
    fi

    survivors=()
    for id in "${IDS[@]:1}"; do survivors+=("$id"); done
    IDS=("${survivors[@]}")
    if probe_all ch-death-neighbours; then
      pass "neighbours survive VM process death" "${#IDS[@]}/${#IDS[@]}"
    else
      fail "neighbours survive VM process death"
    fi
    IDS=("$VICTIM" "${survivors[@]}")
  else
    fail "inject VM process death" "$VICTIM on $VICTIM_HOST_IP"
  fi
fi

echo
echo "PASS: $PASS  FAIL: $FAIL"
[ "$FAIL" -eq 0 ]

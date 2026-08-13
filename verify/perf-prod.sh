#!/usr/bin/env bash
# Bounded, lane-aware public-edge latency/reliability snapshot.
#
# This is deliberately API-only: it never rewrites database capacity or assumes
# a historical production template. Absolute latency thresholds belong in
# PlatinumBench L1; this verification slice requires every measured operation
# to succeed and publishes tails so five identical runs can expose flakes.

set -uo pipefail

API="${PT_API_URL:-${API:-https://api.platinum.dev}}"
TOK="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
[ -n "$TOK" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN to the lane ADMIN_TOKEN" >&2; exit 2; }
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
SAMPLES="${PT_PERF_SAMPLES:-10}"

PASS=0
FAIL=0
SBX_TO_DEL=()

pass() { printf "  ✓ %-48s %s\n" "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf "  ✗ %-48s %s\n" "$1" "${2:-}"; FAIL=$((FAIL + 1)); }

cleanup() {
  local -a pids=()
  local id pid
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    (curl --max-time 15 -fsSL -X DELETE "$API/v1/sandboxes/$id" -H "$H" -o /dev/null 2>/dev/null) &
    pids+=("$!")
  done < <(printf '%s\n' "${SBX_TO_DEL[@]}" | sed '/^$/d' | sort -u)
  for pid in "${pids[@]}"; do wait "$pid" || true; done
}
trap cleanup EXIT

percentile() {
  local q="$1"; shift
  printf '%s\n' "$@" | sort -n | awk -v p="$q" '
    { a[n++]=$1 }
    END { if (!n) exit 1; i=int((p/100)*(n-1)); if (i>=n) i=n-1; print a[i] }
  '
}

summary() {
  local -a values=("${@:2}")
  printf 'n=%d p50=%dms p95=%dms p99=%dms max=%dms' \
    "${#values[@]}" \
    "$(percentile 50 "${values[@]}")" \
    "$(percentile 95 "${values[@]}")" \
    "$(percentile 99 "${values[@]}")" \
    "$(percentile 100 "${values[@]}")"
}

now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

TEMPLATES=$(curl --max-time 15 -fsSL -H "$H" "$API/v1/templates") || {
  echo "cannot list ready templates from $API" >&2
  exit 2
}
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template on $API (set PT_TEMPLATE explicitly)" >&2; exit 2; }
template_field() {
  printf '%s' "$TEMPLATES" | jq -r --arg name "$TPL" --arg field "$1" --argjson fallback "$2" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }
CPU=$(at_least 1 "$(template_field defaultCpu 1)")
RAM=$(at_least 256 "$(template_field defaultRamMb 256)")
DISK=$(at_least 2 "$(template_field defaultDiskGb 2)")
pass "ready lane template discovered" "$TPL cpu=$CPU ram=${RAM}MiB disk=${DISK}GiB"

echo "═══ public create acceptance ($TPL, n=$SAMPLES) ═══"
CREATE_MS=()
for i in $(seq 1 "$SAMPLES"); do
  t1=$(now_ms)
  response=$(curl --max-time 20 -sSL -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
    -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"metadata\":{\"verify\":\"perf\"}}")
  t2=$(now_ms)
  id=$(printf '%s' "$response" | jq -r '.id // empty' 2>/dev/null)
  if [ -n "$id" ]; then
    SBX_TO_DEL+=("$id")
    CREATE_MS+=("$((t2 - t1))")
  else
    fail "create $i accepted" "no id returned"
  fi
done
if [ "${#CREATE_MS[@]}" -eq "$SAMPLES" ]; then
  pass "all creates accepted" "$(summary create "${CREATE_MS[@]}")"
else
  fail "all creates accepted" "${#CREATE_MS[@]}/$SAMPLES"
fi

echo
echo "═══ create-to-exec readiness (n=${#SBX_TO_DEL[@]}) ═══"
READY_MS=()
READY_IDS=()
for id in "${SBX_TO_DEL[@]}"; do
  t1=$(now_ms)
  deadline=$(( $(date +%s) + 90 ))
  ready=false
  while [ "$(date +%s)" -lt "$deadline" ]; do
    result=$(curl --max-time 10 -sSL -X POST "$API/v1/sandboxes/$id/exec" -H "$H" -H "$J" -d '{"cmd":["true"]}' 2>/dev/null)
    if printf '%s' "$result" | jq -e '(.result.ok // .ok) == true' >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 0.25
  done
  t2=$(now_ms)
  if [ "$ready" = true ]; then
    READY_IDS+=("$id")
    READY_MS+=("$((t2 - t1))")
  else
    fail "sandbox reached exec-ready" "$id timed out after 90s"
  fi
done
if [ "${#READY_IDS[@]}" -eq "$SAMPLES" ]; then
  pass "all sandboxes exec-ready" "$(summary ready "${READY_MS[@]}")"
else
  fail "all sandboxes exec-ready" "${#READY_IDS[@]}/$SAMPLES"
fi

echo
echo "═══ /exec public roundtrip (n=20) ═══"
EXEC_MS=()
fixture="${READY_IDS[0]:-}"
if [ -n "$fixture" ]; then
  for i in $(seq 1 20); do
    t1=$(now_ms)
    result=$(curl --max-time 10 -sSL -X POST "$API/v1/sandboxes/$fixture/exec" -H "$H" -H "$J" \
      -d '{"cmd":["printf","perf-ok"]}' 2>/dev/null)
    t2=$(now_ms)
    if printf '%s' "$result" | jq -e \
      '((.result.ok // .ok) == true) and ((.result.stdout // .stdout // "") | contains("perf-ok"))' \
      >/dev/null 2>&1; then
      EXEC_MS+=("$((t2 - t1))")
    else
      fail "exec $i returned exact marker" "operation failed"
    fi
  done
fi
if [ "${#EXEC_MS[@]}" -eq 20 ]; then
  pass "all exec roundtrips succeeded" "$(summary exec "${EXEC_MS[@]}")"
else
  fail "all exec roundtrips succeeded" "${#EXEC_MS[@]}/20"
fi

echo
printf "PASS: %d  FAIL: %d\n" "$PASS" "$FAIL"
exit "$FAIL"

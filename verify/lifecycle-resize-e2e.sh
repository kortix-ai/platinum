#!/usr/bin/env bash
# Lane-aware live guard for pause/resume aliases and cold resize topology.
#
# One verifier-owned sandbox is paused and resized twice through the public API:
# grow cpu/ram/disk, then return cpu/ram to the original shape while retaining
# the grown disk. Persistent bytes, guest-visible topology, authoritative row
# state, host capacity accounting, clean disk-shrink refusal, and teardown are
# all mandatory.

set -uo pipefail

API="${PT_API_URL:-${API:-}}"
TOK="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
CP_SSH="${PT_CP_SSH:-}"
DB_NAME="${PT_DB_NAME:-}"
[ -n "$API" ] || { echo "set PT_API_URL or API" >&2; exit 2; }
[ -n "$TOK" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN" >&2; exit 2; }
[ -n "$CP_SSH" ] || { echo "set PT_CP_SSH" >&2; exit 2; }
[ -n "$DB_NAME" ] || { echo "set PT_DB_NAME" >&2; exit 2; }

H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
PASS=0
FAIL=0
SBX=""
HOST_ID=""
RUN="lifecycle-resize-$(date +%s)-$$"

pass() { printf '  ✓ %-56s %s\n' "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf '  ✗ %-56s %s\n' "$1" "${2:-}"; FAIL=$((FAIL + 1)); }
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

psql_q() {
  printf '%s\n' "$1" | ssh -o LogLevel=quiet "$CP_SSH" \
    "sudo -u postgres psql -d '$DB_NAME' -A -t -F '|'" 2>/dev/null
}

cleanup() {
  if [ -n "$SBX" ]; then
    curl --max-time 20 -fsSL -X DELETE "$API/v1/sandboxes/$SBX" -H "$H" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

state_of() {
  curl --max-time 10 -fsSL -H "$H" "$API/v1/sandboxes/$SBX" 2>/dev/null \
    | jq -r '.state // "unknown"' 2>/dev/null || printf 'unknown\n'
}

wait_state() {
  local want="$1" timeout="$2" started now state
  started=$(date +%s)
  while true; do
    state=$(state_of)
    [ "$state" = "$want" ] && return 0
    case "$state" in failed*|lost|deleted) printf '%s\n' "$state"; return 1 ;; esac
    now=$(date +%s)
    [ $((now - started)) -ge "$timeout" ] && { printf '%s\n' "$state"; return 1; }
    sleep 1
  done
}

detail_shape() {
  curl --max-time 10 -fsSL -H "$H" "$API/v1/sandboxes/$SBX" 2>/dev/null \
    | jq -r '[.state, (.cpu|tostring), ((.ram_mb // .ramMb)|tostring), ((.disk_gb // .diskGb)|tostring), (.host_id // .hostId // "")] | join("|")'
}

capacity_matches() {
  psql_q "SELECT
      (h.cpu_allocated = COALESCE(SUM(s.cpu) FILTER (WHERE s.id IS NOT NULL), 0))::text || '|' ||
      (h.ram_allocated_mb = COALESCE(SUM(s.ram_mb) FILTER (WHERE s.id IS NOT NULL), 0))::text || '|' ||
      (h.disk_allocated_gb = COALESCE(SUM(s.disk_gb) FILTER (WHERE s.id IS NOT NULL), 0))::text
    FROM hosts h
    LEFT JOIN sandboxes s ON s.host_id = h.id
      AND s.deleted_at IS NULL
      AND s.state NOT IN ('failed-start','archived','archiving','stopped','deleted')
    WHERE h.id = '$HOST_ID'
    GROUP BY h.id, h.cpu_allocated, h.ram_allocated_mb, h.disk_allocated_gb;" \
    | tail -1 | tr -d '[:space:]'
}

assert_capacity() {
  local label="$1" timeout="${2:-30}" started got
  started=$(date +%s)
  while true; do
    got=$(capacity_matches)
    if [ "$got" = "true|true|true" ]; then
      pass "$label" "cpu/ram/disk match live-state sum"
      return
    fi
    [ $(( $(date +%s) - started )) -ge "$timeout" ] && break
    sleep 1
  done
  fail "$label" "proof=${got:-missing}"
}

assert_guest_shape() {
  local label="$1" cpu="$2" ram="$3" disk="$4" body resp stdout got_marker got_cpu got_mem got_disk
  body=$(jq -cn '{cmd:["sh","-c","printf \u0027%s|%s|%s|%s\\n\u0027 \"$(cat /root/lifecycle-resize-marker)\" \"$(getconf _NPROCESSORS_ONLN)\" \"$(awk \u0027/MemTotal/ {print $2}\u0027 /proc/meminfo)\" \"$(df -B1 --output=size / | tail -1 | tr -d \u0027 \u0027)\""]}')
  resp=$(curl --max-time 20 -fsSL -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" --data-binary "$body" 2>/dev/null || true)
  # jq emits its own newline after the guest stdout, whose value also ends in
  # a newline. `tail -1` therefore selected the synthetic blank line and made
  # every truthful response look empty; this probe emits one bounded record, so
  # strip only CR/LF framing and retain the complete value.
  stdout=$(printf '%s' "$resp" | jq -r '.result.stdout // .stdout // empty' 2>/dev/null | tr -d '\r\n')
  IFS='|' read -r got_marker got_cpu got_mem got_disk <<EOF
$stdout
EOF
  if [ "$got_marker" = "$MARKER" ] \
    && [ "${got_cpu:-0}" -eq "$cpu" ] 2>/dev/null \
    && [ "${got_mem:-0}" -ge $((ram * 850)) ] 2>/dev/null \
    && [ "${got_mem:-0}" -le $((ram * 1100)) ] 2>/dev/null \
    && [ "${got_disk:-0}" -ge $((disk * 900000000)) ] 2>/dev/null; then
    pass "$label" "marker exact cpu=$got_cpu mem_kib=$got_mem disk_bytes=$got_disk"
  else
    fail "$label" "stdout=${stdout:-missing} expected=$cpu/${ram}MiB/${disk}GiB"
  fi
}

TEMPLATES=$(curl --max-time 15 -fsSL -H "$H" "$API/v1/templates") || {
  echo "cannot list templates from $API" >&2
  exit 2
}
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template on $API" >&2; exit 2; }
template_field() {
  printf '%s' "$TEMPLATES" | jq -r --arg name "$TPL" --arg field "$1" --argjson fallback "$2" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }
CPU=$(at_least 1 "$(template_field defaultCpu 1)")
RAM=$(at_least 256 "$(template_field defaultRamMb 256)")
DISK=$(at_least 2 "$(template_field defaultDiskGb 2)")
UP_CPU=$((CPU + 1))
UP_RAM=$((RAM + 256))
UP_DISK=$((DISK + 1))
if [ "$UP_CPU" -gt 16 ] || [ "$UP_RAM" -gt 32768 ] || [ "$UP_DISK" -gt 100 ]; then
  echo "ready template leaves no legal resize headroom: $CPU/${RAM}MiB/${DISK}GiB" >&2
  exit 2
fi
pass "ready template and resize shapes discovered" "$TPL $CPU/${RAM}MiB/${DISK}GiB -> $UP_CPU/${UP_RAM}MiB/${UP_DISK}GiB"

CREATE=$(curl --max-time 30 -fsSL -X POST \
  "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" \
  -H "$H" -H "$J" \
  -d "{\"template\":\"$TPL\",\"type\":\"persistent\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"metadata\":{\"verify\":\"lifecycle-resize\",\"run\":\"$RUN\"}}") || {
  echo "sandbox create failed" >&2
  exit 1
}
SBX=$(printf '%s' "$CREATE" | jq -r '.id // empty')
case "$SBX" in sbx_[A-Z0-9]*) ;; *) echo "invalid sandbox id returned" >&2; exit 1 ;; esac
if [ "$(printf '%s' "$CREATE" | jq -r '.state // empty')" = "running" ]; then
  pass "sandbox reached running" "$SBX"
else
  fail "sandbox reached running" "response state missing"
  exit 1
fi

DETAIL=$(curl --max-time 10 -fsSL -H "$H" "$API/v1/sandboxes/$SBX")
HOST_ID=$(printf '%s' "$DETAIL" | jq -r '.host_id // .hostId // empty')
case "$HOST_ID" in host_[A-Za-z0-9_-]*) pass "authoritative placement resolved" "$HOST_ID" ;; *) fail "authoritative placement resolved" "missing host id" ;; esac

MARKER="resize-$RUN"
WRITE_BODY=$(jq -cn --arg marker "$MARKER" '{cmd:["sh","-c",("printf %s " + ($marker|@sh) + " > /root/lifecycle-resize-marker && sync")]}')
WRITE=$(curl --max-time 20 -fsSL -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" --data-binary "$WRITE_BODY" 2>/dev/null || true)
if printf '%s' "$WRITE" | jq -e '(.result.ok // .ok) == true' >/dev/null 2>&1; then
  pass "persistent marker committed before lifecycle changes" "$MARKER"
else
  fail "persistent marker committed before lifecycle changes" "exec failed"
fi
assert_guest_shape "initial guest topology is authoritative" "$CPU" "$RAM" "$DISK"
assert_capacity "initial host capacity reconciled"

echo "═══ pause + grow cpu/ram/disk ═══"
PAUSE_START=$(now_ms)
PAUSE=$(curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/pause" -H "$H" 2>/dev/null || true)
PAUSE_LAST=$(wait_state stopped 120) && PAUSE_OK=true || PAUSE_OK=false
PAUSE_MS=$(( $(now_ms) - PAUSE_START ))
if [ "$PAUSE_OK" = true ]; then
  pass "pause alias converged to stopped" "rto=${PAUSE_MS}ms"
else
  fail "pause alias converged to stopped" "last=${PAUSE_LAST:-unknown} response=$PAUSE"
fi
assert_capacity "pause released host capacity"

GROW_BODY=$(jq -cn --argjson cpu "$UP_CPU" --argjson ram "$UP_RAM" --argjson disk "$UP_DISK" '{cpu:$cpu,ram_mb:$ram,disk_gb:$disk}')
GROW_START=$(now_ms)
GROW=$(curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/resize" -H "$H" -H "$J" --data-binary "$GROW_BODY" 2>/dev/null || true)
GROW_LAST=$(wait_state running 120) && GROW_OK=true || GROW_OK=false
GROW_MS=$(( $(now_ms) - GROW_START ))
if [ "$GROW_OK" = true ]; then
  pass "cpu/ram/disk growth converged to running" "rto=${GROW_MS}ms"
else
  fail "cpu/ram/disk growth converged to running" "last=${GROW_LAST:-unknown} response=$GROW"
fi
GROW_SHAPE=$(detail_shape)
if [ "$GROW_SHAPE" = "running|$UP_CPU|$UP_RAM|$UP_DISK|$HOST_ID" ]; then
  pass "grown authoritative shape and placement match" "$GROW_SHAPE"
else
  fail "grown authoritative shape and placement match" "got=${GROW_SHAPE:-missing}"
fi
assert_guest_shape "grown guest topology and bytes match" "$UP_CPU" "$UP_RAM" "$UP_DISK"
assert_capacity "grown host capacity reconciled"

echo "═══ pause + shrink cpu/ram only ═══"
PAUSE2_START=$(now_ms)
PAUSE2=$(curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/pause" -H "$H" 2>/dev/null || true)
PAUSE2_LAST=$(wait_state stopped 120) && PAUSE2_OK=true || PAUSE2_OK=false
PAUSE2_MS=$(( $(now_ms) - PAUSE2_START ))
if [ "$PAUSE2_OK" = true ]; then
  pass "second pause converged to stopped" "rto=${PAUSE2_MS}ms"
else
  fail "second pause converged to stopped" "last=${PAUSE2_LAST:-unknown} response=$PAUSE2"
fi
assert_capacity "second pause released host capacity"

DOWN_BODY=$(jq -cn --argjson cpu "$CPU" --argjson ram "$RAM" '{cpu:$cpu,ram_mb:$ram}')
DOWN_START=$(now_ms)
DOWN=$(curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/resize" -H "$H" -H "$J" --data-binary "$DOWN_BODY" 2>/dev/null || true)
DOWN_LAST=$(wait_state running 120) && DOWN_OK=true || DOWN_OK=false
DOWN_MS=$(( $(now_ms) - DOWN_START ))
if [ "$DOWN_OK" = true ]; then
  pass "cpu/ram shrink converged with grown disk retained" "rto=${DOWN_MS}ms"
else
  fail "cpu/ram shrink converged with grown disk retained" "last=${DOWN_LAST:-unknown} response=$DOWN"
fi
DOWN_SHAPE=$(detail_shape)
if [ "$DOWN_SHAPE" = "running|$CPU|$RAM|$UP_DISK|$HOST_ID" ]; then
  pass "downsized authoritative shape and placement match" "$DOWN_SHAPE"
else
  fail "downsized authoritative shape and placement match" "got=${DOWN_SHAPE:-missing}"
fi
assert_guest_shape "downsized guest topology and bytes match" "$CPU" "$RAM" "$UP_DISK"
assert_capacity "downsized host capacity reconciled"

echo "═══ disk shrink refusal + resume alias ═══"
curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/pause" -H "$H" -o /dev/null 2>/dev/null || true
PAUSE3_LAST=$(wait_state stopped 120) && PAUSE3_OK=true || PAUSE3_OK=false
if [ "$PAUSE3_OK" = true ]; then
  pass "pre-refusal pause converged to stopped"
else
  fail "pre-refusal pause converged to stopped" "last=${PAUSE3_LAST:-unknown}"
fi
assert_capacity "pre-refusal pause released host capacity"

SHRINK_OUT=$(mktemp)
SHRINK_BODY=$(jq -cn --argjson disk "$DISK" '{disk_gb:$disk}')
SHRINK_CODE=$(curl --max-time 15 -sS -o "$SHRINK_OUT" -w '%{http_code}' -X POST "$API/v1/sandboxes/$SBX/resize" -H "$H" -H "$J" --data-binary "$SHRINK_BODY" 2>/dev/null || true)
SHRINK_ERR=$(jq -r '.code // empty' < "$SHRINK_OUT" 2>/dev/null)
rm -f "$SHRINK_OUT"
if [ "$SHRINK_CODE" = "400" ] && [ "$SHRINK_ERR" = "disk_shrink_unsupported" ]; then
  pass "disk shrink refused cleanly" "http=400 code=$SHRINK_ERR"
else
  fail "disk shrink refused cleanly" "http=${SHRINK_CODE:-missing} code=${SHRINK_ERR:-missing}"
fi
REFUSED_SHAPE=$(detail_shape)
if [ "$REFUSED_SHAPE" = "stopped|$CPU|$RAM|$UP_DISK|$HOST_ID" ]; then
  pass "refused shrink left state and topology unchanged" "$REFUSED_SHAPE"
else
  fail "refused shrink left state and topology unchanged" "got=${REFUSED_SHAPE:-missing}"
fi

RESUME_START=$(now_ms)
RESUME=$(curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/resume" -H "$H" 2>/dev/null || true)
RESUME_LAST=$(wait_state running 120) && RESUME_OK=true || RESUME_OK=false
RESUME_MS=$(( $(now_ms) - RESUME_START ))
if [ "$RESUME_OK" = true ]; then
  pass "resume alias converged to running" "rto=${RESUME_MS}ms"
else
  fail "resume alias converged to running" "last=${RESUME_LAST:-unknown} response=$RESUME"
fi
assert_guest_shape "resume preserved bytes and final topology" "$CPU" "$RAM" "$UP_DISK"
assert_capacity "resumed host capacity reconciled"

DELETE_CODE=$(curl --max-time 20 -sS -o /dev/null -w '%{http_code}' -X DELETE "$API/v1/sandboxes/$SBX" -H "$H" 2>/dev/null || true)
if [ "$DELETE_CODE" = "200" ] || [ "$DELETE_CODE" = "204" ]; then
  pass "verifier sandbox deletion accepted" "http=$DELETE_CODE"
  SBX=""
else
  fail "verifier sandbox deletion accepted" "http=${DELETE_CODE:-missing}"
fi

LEAKS=$(psql_q "SELECT COUNT(*) FROM sandboxes WHERE deleted_at IS NULL AND metadata->>'run' = '$RUN';" | tail -1 | tr -d '[:space:]')
if [ "$LEAKS" = "0" ]; then
  pass "no live verifier sandbox remains" "run=$RUN"
else
  fail "no live verifier sandbox remains" "count=${LEAKS:-missing}"
fi

echo
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
exit "$FAIL"

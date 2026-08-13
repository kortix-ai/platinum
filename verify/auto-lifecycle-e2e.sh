#!/usr/bin/env bash
# Lane-aware, clock-driven guard for the abandoned-sandbox lifecycle.
#
# The public API deliberately exposes minute/day policy units. Waiting thirty
# real days in a release gate would be useless, so this verifier creates one
# real sandbox through the public edge and advances only that row's lifecycle
# clocks in the selected lane database. The reconciler and host-agent still do
# every transition normally: stop -> archive to S3 -> soft-delete + host purge.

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
RUN="auto-lifecycle-$(date +%s)-$$"

pass() { printf '  ✓ %-52s %s\n' "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf '  ✗ %-52s %s\n' "$1" "${2:-}"; FAIL=$((FAIL + 1)); }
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
  local out code
  out=$(mktemp)
  code=$(curl --max-time 10 -sS -o "$out" -w '%{http_code}' -H "$H" "$API/v1/sandboxes/$SBX" 2>/dev/null || true)
  if [ "$code" = "404" ]; then
    printf 'missing\n'
  else
    jq -r '.state // "unknown"' < "$out" 2>/dev/null || printf 'unknown\n'
  fi
  rm -f "$out"
}

wait_state() {
  local want="$1" timeout="$2" started now state
  started=$(date +%s)
  while true; do
    state=$(state_of)
    [ "$state" = "$want" ] && return 0
    now=$(date +%s)
    [ $((now - started)) -ge "$timeout" ] && { printf '%s\n' "$state"; return 1; }
    sleep 1
  done
}

wait_sql() {
  local sql="$1" want="$2" timeout="$3" started now got
  started=$(date +%s)
  while true; do
    got=$(psql_q "$sql" | tail -1 | tr -d '[:space:]')
    [ "$got" = "$want" ] && return 0
    now=$(date +%s)
    [ $((now - started)) -ge "$timeout" ] && { printf '%s\n' "$got"; return 1; }
    sleep 1
  done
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
pass "ready lane template discovered" "$TPL cpu=$CPU ram=${RAM}MiB disk=${DISK}GiB"

CREATE=$(curl --max-time 30 -fsSL -X POST \
  "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" \
  -H "$H" -H "$J" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"auto_stop_minutes\":1,\"auto_archive_days\":1,\"auto_delete_days\":0,\"metadata\":{\"verify\":\"auto-lifecycle\",\"run\":\"$RUN\"}}") || {
  echo "sandbox create failed" >&2
  exit 1
}
SBX=$(printf '%s' "$CREATE" | jq -r '.id // empty')
STATE=$(printf '%s' "$CREATE" | jq -r '.state // empty')
case "$SBX" in sbx_[A-Z0-9]*) ;; *) echo "invalid sandbox id returned" >&2; exit 1 ;; esac
if [ "$STATE" = "running" ]; then
  pass "sandbox reached running" "$SBX"
else
  fail "sandbox reached running" "state=${STATE:-missing}"
  exit 1
fi

DETAIL=$(curl --max-time 10 -fsSL -H "$H" "$API/v1/sandboxes/$SBX")
HOST_ID=$(printf '%s' "$DETAIL" | jq -r '.hostId // .host_id // empty')
case "$HOST_ID" in host_[A-Za-z0-9_-]*) pass "authoritative placement resolved" "$HOST_ID" ;; *) fail "authoritative placement resolved" "missing host id" ;; esac

MARKER="lifecycle-$RUN"
EXEC=$(curl --max-time 15 -fsSL -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" \
  --data-binary "{\"cmd\":[\"sh\",\"-c\",\"printf %s '$MARKER' > /root/lifecycle-marker && sync\"]}" 2>/dev/null || true)
if printf '%s' "$EXEC" | jq -e '(.result.ok // .ok) == true' >/dev/null 2>&1; then
  pass "persistent marker committed before TTL" "$MARKER"
else
  fail "persistent marker committed before TTL" "exec failed"
fi

echo "═══ auto-stop ═══"
FAULT_MS=$(now_ms)
psql_q "UPDATE sandboxes
           SET created_at = NOW() - INTERVAL '2 minutes',
               started_at = NOW() - INTERVAL '2 minutes',
               last_activity_at = NOW() - INTERVAL '2 minutes'
         WHERE id = '$SBX' AND deleted_at IS NULL;" >/dev/null
STOP_LAST=$(wait_state stopped 120) && STOP_OK=true || STOP_OK=false
STOP_MS=$(( $(now_ms) - FAULT_MS ))
if [ "$STOP_OK" = true ]; then
  pass "idle TTL converged to stopped" "rto=${STOP_MS}ms"
else
  fail "idle TTL converged to stopped" "last=${STOP_LAST:-unknown} bound=120s"
fi

if [ -n "$HOST_ID" ]; then
  CAP_SQL="SELECT (h.cpu_allocated = COALESCE((
                 SELECT SUM(s.cpu) FROM sandboxes s
                  WHERE s.host_id = h.id AND s.deleted_at IS NULL
                    AND s.state NOT IN ('failed-start','archived','archiving','stopped','deleted')
               ), 0))::text
             FROM hosts h WHERE h.id = '$HOST_ID';"
  CAP_LAST=$(wait_sql "$CAP_SQL" true 30) && CAP_OK=true || CAP_OK=false
  [ "$CAP_OK" = true ] && pass "stopped capacity accounting converged" "host allocation equals live-state sum" || fail "stopped capacity accounting converged" "last=${CAP_LAST:-missing}"
fi

echo "═══ auto-archive ═══"
ARCHIVE_START=$(now_ms)
psql_q "UPDATE sandboxes SET stopped_at = NOW() - INTERVAL '2 days' WHERE id = '$SBX' AND state = 'stopped';" >/dev/null
ARCHIVE_LAST=$(wait_state archived 120) && ARCHIVE_OK=true || ARCHIVE_OK=false
ARCHIVE_MS=$(( $(now_ms) - ARCHIVE_START ))
if [ "$ARCHIVE_OK" = true ]; then
  pass "retention TTL converged to archived" "rto=${ARCHIVE_MS}ms"
else
  fail "retention TTL converged to archived" "last=${ARCHIVE_LAST:-unknown} bound=120s"
fi

ARCHIVE_PROOF=$(psql_q "SELECT
    (archive_s3_key IS NOT NULL)::text || '|' ||
    EXISTS(SELECT 1 FROM host_commands c WHERE c.sandbox_id = '$SBX' AND c.op = 'sandbox.archive' AND c.status = 'done')::text
  FROM sandboxes WHERE id = '$SBX';" | tail -1 | tr -d '[:space:]')
if [ "$ARCHIVE_PROOF" = "true|true" ]; then
  pass "archive completed into remote durability" "s3 key + done command"
else
  fail "archive completed into remote durability" "proof=${ARCHIVE_PROOF:-missing}"
fi

echo "═══ auto-delete ═══"
DELETE_START=$(now_ms)
psql_q "UPDATE sandboxes
           SET auto_delete_days = 1,
               stopped_at = NOW() - INTERVAL '2 days'
         WHERE id = '$SBX' AND state = 'archived';" >/dev/null
DELETE_LAST=$(wait_state missing 60) && DELETE_OK=true || DELETE_OK=false
DELETE_MS=$(( $(now_ms) - DELETE_START ))
if [ "$DELETE_OK" = true ]; then
  pass "delete TTL removed public sandbox" "rto=${DELETE_MS}ms http=404"
else
  fail "delete TTL removed public sandbox" "last=${DELETE_LAST:-unknown} bound=60s"
fi

ROW_PROOF=$(psql_q "SELECT state || '|' || (deleted_at IS NOT NULL)::text FROM sandboxes WHERE id = '$SBX';" | tail -1 | tr -d '[:space:]')
if [ "$ROW_PROOF" = "deleted|true" ]; then
  pass "auto-delete is final in authoritative state" "$ROW_PROOF"
else
  fail "auto-delete is final in authoritative state" "proof=${ROW_PROOF:-missing}"
fi

QUIET_LAST=$(wait_sql "SELECT COUNT(*) FROM host_commands WHERE sandbox_id = '$SBX' AND status IN ('pending','in_progress');" 0 60) && QUIET_OK=true || QUIET_OK=false
if [ "$QUIET_OK" = true ]; then
  pass "lifecycle commands quiesced" "zero pending/in-progress"
else
  fail "lifecycle commands quiesced" "active=${QUIET_LAST:-unknown}"
fi

LEAKS=$(psql_q "SELECT COUNT(*) FROM sandboxes WHERE deleted_at IS NULL AND metadata->>'run' = '$RUN';" | tail -1 | tr -d '[:space:]')
if [ "$LEAKS" = "0" ]; then
  pass "no live verifier sandbox remains" "run=$RUN"
else
  fail "no live verifier sandbox remains" "count=${LEAKS:-unknown}"
fi

echo
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
exit "$FAIL"

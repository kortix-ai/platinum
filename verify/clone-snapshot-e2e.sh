#!/usr/bin/env bash
# Lane-aware live guard for explicit clone-from-snapshot state branching.
#
# The source commits one persistent version, snapshots it, then commits a newer
# version before cloning from the named snapshot. The child must see exactly the
# snapshot-time rootfs, exclude later parent bytes, and diverge independently.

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
SOURCE=""
CHILD=""
SNAP=""
RUN="clone-snapshot-$(date +%s)-$$"

pass() { printf '  ✓ %-58s %s\n' "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf '  ✗ %-58s %s\n' "$1" "${2:-}"; FAIL=$((FAIL + 1)); }
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

psql_q() {
  printf '%s\n' "$1" | ssh -o LogLevel=quiet "$CP_SSH" \
    "sudo -u postgres psql -d '$DB_NAME' -A -t -F '|'" 2>/dev/null
}

delete_one() {
  local id="$1"
  [ -n "$id" ] || return 0
  curl --max-time 20 -fsSL -X DELETE "$API/v1/sandboxes/$id" -H "$H" -o /dev/null 2>/dev/null || true
}

cleanup() {
  if [ -n "$SNAP" ] && [ -n "$SOURCE" ]; then
    curl --max-time 15 -fsSL -X DELETE "$API/v1/sandboxes/$SOURCE/snapshots/$SNAP" \
      -H "$H" -o /dev/null 2>/dev/null || true
  fi
  delete_one "$CHILD" &
  local child_pid=$!
  delete_one "$SOURCE" &
  local source_pid=$!
  wait "$child_pid" 2>/dev/null || true
  wait "$source_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

state_of() {
  curl --max-time 10 -fsSL -H "$H" "$API/v1/sandboxes/$1" 2>/dev/null \
    | jq -r '.state // "unknown"' 2>/dev/null || printf 'unknown\n'
}

wait_running() {
  local id="$1" timeout="$2" started state
  started=$(date +%s)
  while true; do
    state=$(state_of "$id")
    [ "$state" = "running" ] && return 0
    case "$state" in failed*|lost|deleted) printf '%s\n' "$state"; return 1 ;; esac
    [ $(( $(date +%s) - started )) -ge "$timeout" ] && { printf '%s\n' "$state"; return 1; }
    sleep 1
  done
}

put_file() {
  local id="$1" path="$2" value="$3"
  curl --max-time 20 -fsSL -X PUT "$API/v1/sandboxes/$id/files?path=$path" \
    -H "$H" --data-binary "$value" -o /dev/null
}

read_file() {
  curl --max-time 15 -fsSL -H "$H" "$API/v1/sandboxes/$1/files?path=$2" 2>/dev/null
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
pass "ready lane template and legal shape discovered" "$TPL $CPU/${RAM}MiB/${DISK}GiB"

CREATE=$(curl --max-time 30 -fsSL -X POST \
  "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" \
  -H "$H" -H "$J" \
  -d "{\"template\":\"$TPL\",\"type\":\"persistent\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"metadata\":{\"verify\":\"clone-snapshot\",\"run\":\"$RUN\"}}") || {
  echo "source sandbox create failed" >&2
  exit 1
}
SOURCE=$(printf '%s' "$CREATE" | jq -r '.id // empty')
case "$SOURCE" in sbx_[A-Z0-9]*) ;; *) echo "invalid source sandbox id returned" >&2; exit 1 ;; esac
if [ "$(printf '%s' "$CREATE" | jq -r '.state // empty')" = "running" ]; then
  pass "source reached running" "$SOURCE"
else
  fail "source reached running" "response state missing"
  exit 1
fi

STATE_FILE="/root/clone-snapshot-$RUN.txt"
LATE_FILE="/root/clone-snapshot-late-$RUN.txt"
AT_SNAPSHOT="snapshot-$RUN"
AFTER_SNAPSHOT="parent-after-$RUN"
CHILD_WRITE="child-write-$RUN"

if put_file "$SOURCE" "$STATE_FILE" "$AT_SNAPSHOT"; then
  pass "snapshot-time persistent marker committed" "$AT_SNAPSHOT"
else
  fail "snapshot-time persistent marker committed" "write failed"
fi

SNAP_START=$(now_ms)
SNAP_BODY=$(mktemp)
SNAP_CODE=$(curl --max-time 195 -sS -o "$SNAP_BODY" -w '%{http_code}' -X POST \
  "$API/v1/sandboxes/$SOURCE/snapshot" -H "$H" -H "$J" -d '{}' 2>/dev/null || true)
SNAP_RESP=$(cat "$SNAP_BODY")
rm -f "$SNAP_BODY"
SNAP=$(printf '%s' "$SNAP_RESP" | jq -r '.id // .snapshot_id // empty' 2>/dev/null)
SNAP_ACCEPT_MS=$(( $(now_ms) - SNAP_START ))
if { [ "$SNAP_CODE" = "200" ] || [ "$SNAP_CODE" = "202" ]; } && [[ "$SNAP" == snap_* ]]; then
  pass "named snapshot accepted" "$SNAP http=$SNAP_CODE accept=${SNAP_ACCEPT_MS}ms"
else
  fail "named snapshot accepted" "http=${SNAP_CODE:-missing} id=${SNAP:-missing}"
  exit 1
fi

SNAP_READY=false
for _ in $(seq 1 120); do
  LIST=$(curl --max-time 10 -fsSL -H "$H" "$API/v1/sandboxes/$SOURCE/snapshots" 2>/dev/null || printf '[]')
  if printf '%s' "$LIST" | jq -e --arg id "$SNAP" '.[] | select(.id == $id)' >/dev/null 2>&1; then
    SNAP_READY=true
    break
  fi
  sleep 1
done
SNAP_READY_MS=$(( $(now_ms) - SNAP_START ))
if [ "$SNAP_READY" = true ]; then
  pass "snapshot became clone-readable" "ready=${SNAP_READY_MS}ms"
else
  fail "snapshot became clone-readable" "not listed inside 120s"
  exit 1
fi

if put_file "$SOURCE" "$STATE_FILE" "$AFTER_SNAPSHOT" && put_file "$SOURCE" "$LATE_FILE" "$AFTER_SNAPSHOT"; then
  pass "post-snapshot parent bytes committed" "$AFTER_SNAPSHOT"
else
  fail "post-snapshot parent bytes committed" "write failed"
fi

CLONE_START=$(now_ms)
CLONE_BODY=$(mktemp)
CLONE_CODE=$(curl --max-time 20 -sS -o "$CLONE_BODY" -w '%{http_code}' -X POST \
  "$API/v1/sandboxes/$SOURCE/clone" -H "$H" -H "$J" \
  -d "{\"snapshot_id\":\"$SNAP\"}" 2>/dev/null || true)
CLONE_RESP=$(cat "$CLONE_BODY")
rm -f "$CLONE_BODY"
CHILD=$(printf '%s' "$CLONE_RESP" | jq -r '.id // empty' 2>/dev/null)
CLONE_ACCEPT_MS=$(( $(now_ms) - CLONE_START ))
if [ "$CLONE_CODE" = "201" ] && [[ "$CHILD" == sbx_* ]] \
  && [ "$(printf '%s' "$CLONE_RESP" | jq -r '.cloned_from // empty')" = "$SOURCE" ] \
  && [ "$(printf '%s' "$CLONE_RESP" | jq -r '.snapshot_id // empty')" = "$SNAP" ]; then
  pass "explicit clone accepted with truthful lineage" "$CHILD accept=${CLONE_ACCEPT_MS}ms"
else
  fail "explicit clone accepted with truthful lineage" "http=${CLONE_CODE:-missing} response=$(printf '%s' "$CLONE_RESP" | head -c 160)"
  exit 1
fi

CHILD_LAST=$(wait_running "$CHILD" 120) && CHILD_OK=true || CHILD_OK=false
CLONE_READY_MS=$(( $(now_ms) - CLONE_START ))
if [ "$CHILD_OK" = true ]; then
  pass "clone reached running within fixed bound" "rto=${CLONE_READY_MS}ms"
else
  fail "clone reached running within fixed bound" "last=${CHILD_LAST:-unknown} rto=${CLONE_READY_MS}ms"
  exit 1
fi

CHILD_STATE=$(read_file "$CHILD" "$STATE_FILE" || true)
PARENT_STATE=$(read_file "$SOURCE" "$STATE_FILE" || true)
if [ "$CHILD_STATE" = "$AT_SNAPSHOT" ] && [ "$PARENT_STATE" = "$AFTER_SNAPSHOT" ]; then
  pass "clone restored exact snapshot-time bytes" "child=$CHILD_STATE parent=$PARENT_STATE"
else
  fail "clone restored exact snapshot-time bytes" "child=${CHILD_STATE:-missing} parent=${PARENT_STATE:-missing}"
fi

LATE_BODY=$(mktemp)
LATE_CODE=$(curl --max-time 15 -sS -o "$LATE_BODY" -w '%{http_code}' -H "$H" \
  "$API/v1/sandboxes/$CHILD/files?path=$LATE_FILE" 2>/dev/null || true)
rm -f "$LATE_BODY"
if [ "$LATE_CODE" = "404" ]; then
  pass "clone excluded post-snapshot parent file" "http=404"
else
  fail "clone excluded post-snapshot parent file" "http=${LATE_CODE:-missing}"
fi

if put_file "$CHILD" "$STATE_FILE" "$CHILD_WRITE"; then
  CHILD_AFTER=$(read_file "$CHILD" "$STATE_FILE" || true)
  PARENT_AFTER=$(read_file "$SOURCE" "$STATE_FILE" || true)
  if [ "$CHILD_AFTER" = "$CHILD_WRITE" ] && [ "$PARENT_AFTER" = "$AFTER_SNAPSHOT" ]; then
    pass "child write diverged without mutating parent" "child=$CHILD_AFTER parent=$PARENT_AFTER"
  else
    fail "child write diverged without mutating parent" "child=${CHILD_AFTER:-missing} parent=${PARENT_AFTER:-missing}"
  fi
else
  fail "child write diverged without mutating parent" "child write failed"
fi

LINEAGE=$(psql_q "SELECT
    (c.host_id = p.host_id)::text || '|' ||
    (c.vsock_cid <> p.vsock_cid)::text || '|' ||
    (c.cpu = p.cpu AND c.ram_mb = p.ram_mb AND c.disk_gb = p.disk_gb)::text || '|' ||
    (c.metadata->>'clonedFrom' = p.id)::text || '|' ||
    (c.metadata->>'snapshotId' = '$SNAP')::text
  FROM sandboxes c JOIN sandboxes p ON p.id = '$SOURCE'
  WHERE c.id = '$CHILD';" | tail -1 | tr -d '[:space:]')
if [ "$LINEAGE" = "true|true|true|true|true" ]; then
  pass "authoritative placement, identity, shape, lineage agree" "$LINEAGE"
else
  fail "authoritative placement, identity, shape, lineage agree" "proof=${LINEAGE:-missing}"
fi

HOST_ID=$(psql_q "SELECT host_id FROM sandboxes WHERE id = '$SOURCE';" | tail -1 | tr -d '[:space:]')
CAPACITY=$(psql_q "SELECT
    (h.cpu_allocated = COALESCE(SUM(s.cpu) FILTER (WHERE s.id IS NOT NULL), 0))::text || '|' ||
    (h.ram_allocated_mb = COALESCE(SUM(s.ram_mb) FILTER (WHERE s.id IS NOT NULL), 0))::text || '|' ||
    (h.disk_allocated_gb = COALESCE(SUM(s.disk_gb) FILTER (WHERE s.id IS NOT NULL), 0))::text
  FROM hosts h
  LEFT JOIN sandboxes s ON s.host_id = h.id
    AND s.deleted_at IS NULL
    AND s.state NOT IN ('failed-start','archived','archiving','stopped','deleted')
  WHERE h.id = '$HOST_ID'
  GROUP BY h.id, h.cpu_allocated, h.ram_allocated_mb, h.disk_allocated_gb;" | tail -1 | tr -d '[:space:]')
if [ "$CAPACITY" = "true|true|true" ]; then
  pass "source-host capacity reconciled with both guests" "$CAPACITY"
else
  fail "source-host capacity reconciled with both guests" "proof=${CAPACITY:-missing}"
fi

cleanup
CLEAN_PROOF=""
for _ in $(seq 1 30); do
  CLEAN_PROOF=$(psql_q "SELECT
      (SELECT count(*) FROM sandboxes WHERE deleted_at IS NULL AND metadata->>'run' = '$RUN')::text || '|' ||
      (SELECT count(*) FROM snapshots sn JOIN sandboxes s ON s.id = sn.sandbox_id
         WHERE s.metadata->>'run' = '$RUN')::text || '|' ||
      COALESCE((SELECT bool_and(
          h.cpu_allocated = COALESCE(x.cpu, 0) AND
          h.ram_allocated_mb = COALESCE(x.ram, 0) AND
          h.disk_allocated_gb = COALESCE(x.disk, 0))
        FROM hosts h
        LEFT JOIN (
          SELECT host_id, SUM(cpu) AS cpu, SUM(ram_mb) AS ram, SUM(disk_gb) AS disk
          FROM sandboxes
          WHERE deleted_at IS NULL
            AND state NOT IN ('failed-start','archived','archiving','stopped','deleted')
          GROUP BY host_id
        ) x ON x.host_id = h.id), false)::text;" | tail -1 | tr -d '[:space:]')
  [ "$CLEAN_PROOF" = "0|0|true" ] && break
  sleep 1
done
if [ "$CLEAN_PROOF" = "0|0|true" ]; then
  pass "snapshot, guests, and fleet capacity cleaned" "$CLEAN_PROOF"
  SOURCE=""
  CHILD=""
  SNAP=""
else
  fail "snapshot, guests, and fleet capacity cleaned" "proof=${CLEAN_PROOF:-missing}"
fi

echo
printf 'METRICS snapshot_ready_ms=%d clone_accept_ms=%d clone_ready_ms=%d\n' \
  "$SNAP_READY_MS" "$CLONE_ACCEPT_MS" "$CLONE_READY_MS"
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
exit "$FAIL"

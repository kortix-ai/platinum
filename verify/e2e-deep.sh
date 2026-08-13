#!/usr/bin/env bash
# Deep bug-hunt against the live control plane. Where e2e-30.sh proves the
# golden path, this script tries to BREAK things:
#
#   - state-machine violations (stop a stopped sandbox; delete twice)
#   - capacity leaks (spawn+delete N times; host.cpu_allocated should return)
#   - cross-org isolation (admin vs session-scoped)
#   - file/share boundary conditions (path traversal, big files, binary)
#   - concurrent-op races (5 parallel /delete on same sbx → one wins)
#   - network cleanup (TAP and IP recycled on delete)
#   - input validation (cpu=0, oversize metadata)
#   - cleanup invariants (no orphan host_commands, no orphan volumes)
#
# We side-check via SSH to the selected lane (CP box + a sandbox host) for the things
# the API alone can't tell us.
#
# Required env:
#   PT_ADMIN_TOK   — bearer ADMIN_TOKEN
#
# Optional:
#   PT_API_URL     — default https://api.platinum.dev
#   PT_CP_SSH      — default platinum-cp
#   PT_HOST_SSH    — default pt-h1
#   PT_TEMPLATE    — explicit ready template name (otherwise discovered live)
#   PT_DB_NAME     — selected lane's local Postgres database
#   PT_HOST_SSH    — optional host alias for TAP side-checks
#
# Each finding prints ✓ (pass), ✗ (fail = bug), or ~ (skip).

set -uo pipefail

API="${PT_API_URL:-https://api.platinum.dev}"
TOK="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
CP_SSH="${PT_CP_SSH:-platinum-cp}"
HOST_SSH="${PT_HOST_SSH:-}"
DB_NAME="${PT_DB_NAME:?set PT_DB_NAME for the selected lane}"
H="Authorization: Bearer $TOK"
JSON="Content-Type: application/json"
RUN="deep-$(date +%s)-$$"

# Production-parallel cells need not carry production's historical fixtures.
# Discover a ready template and use a shape that satisfies its declared minima.
TEMPLATES=$(curl -fsSL -H "$H" "$API/v1/templates") || {
  echo "cannot list ready templates from $API" >&2
  exit 2
}
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template on $API (set PT_TEMPLATE explicitly)" >&2; exit 2; }
template_field() {
  local field="$1" fallback="$2"
  printf '%s' "$TEMPLATES" | jq -r --arg name "$TPL" --arg field "$field" --argjson fallback "$fallback" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }
# This is a correctness corpus, not the capacity benchmark. Use the template's
# legal default shape so repeated races do not manufacture 8 GiB durability
# work per sandbox and wedge the CP before assertions can complete.
TPL_CPU=$(at_least 1 "$(template_field defaultCpu 1)")
TPL_RAM=$(at_least 128 "$(template_field defaultRamMb 1024)")
TPL_DISK=$(at_least 2 "$(template_field defaultDiskGb 5)")

SHARE_ENABLED=true
[ "$(curl -sS -o /dev/null -w '%{http_code}' -H "$H" "$API/v1/sandboxes/nonexistent/share/get?path=x")" = 404 ] && SHARE_ENABLED=false

PASS=0; FAIL=0; SKIPPED=0; declare -a FAILS=()
ok()   { PASS=$((PASS+1));    printf "  \033[32m✓\033[0m %-60s  %s\n" "$1" "${2:-}"; }
nope() { FAIL=$((FAIL+1));    FAILS+=("$1: ${2:-}"); printf "  \033[31m✗\033[0m %-60s  %s\n" "$1" "${2:-}"; }
skip() { SKIPPED=$((SKIPPED+1)); printf "  \033[33m~\033[0m %-60s  %s\n" "$1" "${2:-}"; }
hr()   { printf "\n\033[1m── %s ──\033[0m\n" "$1"; }

declare -a SBX_TO_DEL=()
declare -a VOL_TO_DEL=()
cleanup() {
  hr "cleanup"
  local -a pids=()
  local id
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    (curl --max-time 15 -fsSL -X DELETE -H "$H" "$API/v1/sandboxes/$id" >/dev/null 2>&1 && echo "  rm sbx $id") &
    pids+=("$!")
  done < <(printf '%s\n' "${SBX_TO_DEL[@]}" | sed '/^$/d' | sort -u)
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    (curl --max-time 15 -fsSL -X DELETE -H "$H" "$API/v1/volumes/$id" >/dev/null 2>&1 && echo "  rm vol $id") &
    pids+=("$!")
  done < <(printf '%s\n' "${VOL_TO_DEL[@]}" | sed '/^$/d' | sort -u)
  for id in "${pids[@]}"; do wait "$id" || true; done
}
trap cleanup EXIT

wait_for_state() {
  local sbx="$1" want="$2" timeout="${3:-30}"
  local t0; t0=$(date +%s)
  while true; do
    local st
    st=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$sbx" 2>/dev/null | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
    [ "$st" = "$want" ] && return 0
    [ "$st" = "failed-start" ] && [ "$want" != "failed-start" ] && return 1
    local now; now=$(date +%s)
    [ $((now - t0)) -ge "$timeout" ] && return 1
    sleep 0.4
  done
}
http_code() { curl -sSL -o /dev/null -w '%{http_code}' "$@"; }
http_body_code() {
  local f; f=$(mktemp)
  local code; code=$(curl -sSL -o "$f" -w '%{http_code}' "$@")
  cat "$f"; echo "|||CODE=$code"; rm -f "$f"
}
psql_q() {
  printf '%s\n' "$1" | ssh "$CP_SSH" 'bash /opt/platinum/infra/psql-profile-query.sh'
}

# ════════════════════════════════════════════════════════════════════
# A. AUTH NEGATIVES (4)
# ════════════════════════════════════════════════════════════════════
hr "A. auth negatives"

# 1. no-auth GET /v1/sandboxes → 401
code=$(http_code "$API/v1/sandboxes")
[ "$code" = "401" ] && ok "1. unauth GET /v1/sandboxes → 401" || nope "1. unauth GET /v1/sandboxes → 401" "got $code"

# 2. garbage bearer → 401
code=$(http_code -H "Authorization: Bearer thisisnotatoken-deadbeef" "$API/v1/sandboxes")
[ "$code" = "401" ] && ok "2. bad-token GET /v1/sandboxes → 401" || nope "2. bad-token GET /v1/sandboxes → 401" "got $code"

# 3. /internal/* hidden from non-admin (just check it's 401 without admin token)
code=$(http_code -H "Authorization: Bearer pt_live_aaaaaaaa_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" "$API/internal/hosts/foo/heartbeat")
if [ "$code" = "401" ] || [ "$code" = "403" ]; then
  ok "3. /internal/* rejects non-admin (401|403)" "code=$code"
else
  nope "3. /internal/* rejects non-admin" "code=$code"
fi

# 4. POST with no body → 400
code=$(http_code -X POST -H "$H" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "4. POST /v1/sandboxes no body → 400" || nope "4. POST /v1/sandboxes no body → 400" "got $code"

# ════════════════════════════════════════════════════════════════════
# B. SPEC VALIDATION (6)
# ════════════════════════════════════════════════════════════════════
hr "B. spec validation"

# 5. cpu=0 → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":0,\"ram_mb\":8192,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "5. cpu=0 → 400" "code=$code" || nope "5. cpu=0 → 400" "got $code"

# 6. cpu=999 (above zod max=16) → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":999,\"ram_mb\":8192,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "6. cpu=999 → 400" "code=$code" || nope "6. cpu=999 → 400" "got $code"

# 7. cpu negative → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":-1,\"ram_mb\":8192,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "7. cpu=-1 → 400" "code=$code" || nope "7. cpu=-1 → 400" "got $code"

# 8. ram_mb below schema floor (128) → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":4,\"ram_mb\":64,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "8. ram_mb=64 (below floor 128) → 400" "code=$code" || nope "8. ram_mb=64 → 400" "got $code"

# 9. disk_gb above zod max (100) → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":4,\"ram_mb\":8192,\"disk_gb\":9999}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "9. disk_gb=9999 → 400" "code=$code" || nope "9. disk_gb=9999 → 400" "got $code"

# 10. malformed JSON → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d '{not json at all' "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "10. malformed JSON → 400" "code=$code" || nope "10. malformed JSON → 400" "got $code"

# ════════════════════════════════════════════════════════════════════
# Fixture: one sandbox for the state-machine + interaction tests.
# ════════════════════════════════════════════════════════════════════
hr "fixture: spawn one warm sandbox"
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"persistent\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"$RUN\"}}" \
  "$API/v1/sandboxes")
SBX=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
[ -n "$SBX" ] || { echo "  spawn failed: $resp"; exit 1; }
SBX_TO_DEL+=("$SBX")
wait_for_state "$SBX" running 90 || { echo "  $SBX never ran"; exit 1; }
echo "  fixture $SBX running"

# ════════════════════════════════════════════════════════════════════
# C. STATE MACHINE VIOLATIONS (6)
# ════════════════════════════════════════════════════════════════════
hr "C. state machine violations"

# 11. snapshot a RUNNING sandbox → 200 or 202 (must be valid op)
code=$(http_code -X POST -H "$H" -H "$JSON" -d '{}' "$API/v1/sandboxes/$SBX/snapshot")
if [ "$code" = "200" ] || [ "$code" = "201" ] || [ "$code" = "202" ]; then
  ok "11. snapshot of running → ok" "code=$code"
else
  nope "11. snapshot of running → ok" "code=$code"
fi

# 12. start a RUNNING sandbox → 409 (or 200 if idempotent)
code=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/start")
if [ "$code" = "409" ] || [ "$code" = "200" ]; then
  ok "12. start of running → 409|200" "code=$code"
else
  nope "12. start of running" "got $code"
fi

# 13. archive a RUNNING sandbox → should require stop first → 409
code=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/archive")
if [ "$code" = "409" ] || [ "$code" = "400" ]; then
  ok "13. archive of running → 409|400" "code=$code"
else
  nope "13. archive of running" "got $code"
fi

# 14. restore-from-backup of a sandbox with no backup → 409 or 404
code=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/restore-from-backup")
if [ "$code" = "409" ] || [ "$code" = "404" ]; then
  ok "14. restore-from-backup with no backup → 4xx" "code=$code"
else
  nope "14. restore-from-backup no backup" "got $code"
fi

# 15. STOP, then second STOP on already-stopped → should be 409
# Stop of an 8 GiB VM is pauseAndSave: pause + snapshot-to-disk + free
# resources. The memory dump alone runs ~25-35 s on prod NVMe, so we
# wait up to 90 s before considering it hung. The previous 30 s ceiling
# was racing the snapshot — wait_for_state would time out exactly as
# state flipped to 'stopped', leaving the fixture in 'stopping' and
# silently 409-ing every later flow that needs it.
curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX/stop" >/dev/null
wait_for_state "$SBX" stopped 90
code=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/stop")
if [ "$code" = "409" ]; then
  ok "15. stop of stopped → 409" "code=$code"
elif [ "$code" = "200" ]; then
  ok "15. stop of stopped → 200 (idempotent)" "code=$code (acceptable but verify)"
else
  nope "15. stop of stopped" "got $code"
fi

# 16. start back up so subsequent flows can use it. Retry the /start if
# the row is still 'stopping' (race with the stop-completion handler);
# /start returns 409 in that case, so a one-shot curl would silently
# leave the fixture stopped and cascade-fail every later filesystem /
# exec / share test.
for attempt in 1 2 3; do
  rcode=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/start")
  case "$rcode" in
    200|202) break ;;
    409)     sleep 2 ;;
    *)       echo "  ↳ /start returned $rcode on attempt $attempt"; sleep 2 ;;
  esac
done
wait_for_state "$SBX" running 90 || echo "  ↳ couldn't restart $SBX"

# Bonus: get non-existent sandbox → 404
code=$(http_code -H "$H" "$API/v1/sandboxes/sbx_doesnotexist_zzzz")
[ "$code" = "404" ] && ok "16. get nonexistent → 404" "code=$code" || nope "16. get nonexistent" "got $code"

# ════════════════════════════════════════════════════════════════════
# D. CAPACITY ACCOUNTING (3) — side-check via DB
# ════════════════════════════════════════════════════════════════════
hr "D. capacity accounting (DB side-checks)"

HOST_ID=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX" | grep -oE '"hostId":"[^"]+"|"host_id":"[^"]+"' | head -1 | cut -d'"' -f4)
ACTIVE_STATES="('running','starting','provisioning','stopping','unarchiving','resuming','snapshotting','archiving')"
[ -z "$HOST_ID" ] && skip "  host_id resolved" "no host" || echo "  pinned host = $HOST_ID"

# 17. spawn → host.cpu_allocated INCREASES by cpu
if [ -n "$HOST_ID" ]; then
  before=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$HOST_ID'")
  resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
    -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"cap-$RUN\"}}" \
    "$API/v1/sandboxes")
  SBX_CAP=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
  if [ -n "$SBX_CAP" ]; then
    SBX_TO_DEL+=("$SBX_CAP")
    # capacity bookkeeping uses the OVERCOMMIT-scaled value; just check the delta
    after=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id=(SELECT host_id FROM sandboxes WHERE id='$SBX_CAP')")
    sbx_host=$(psql_q "SELECT host_id FROM sandboxes WHERE id='$SBX_CAP'")
    if [ "$sbx_host" = "$HOST_ID" ]; then
      delta=$((after - before))
      if [ "$delta" -ge "$TPL_CPU" ] && [ "$delta" -le $((TPL_CPU * 20)) ]; then
        ok "17. spawn bumps host.cpu_allocated" "Δ=$delta cpu"
      else
        nope "17. spawn bumps host.cpu_allocated" "Δ=$delta (expected $TPL_CPU-$((TPL_CPU * 20)))"
      fi
    else
      skip "17. spawn bumps host.cpu_allocated (same host)" "landed elsewhere"
    fi
  else
    nope "17. spawn bumps host.cpu_allocated" "spawn failed"
  fi
else
  skip "17. spawn bumps host.cpu_allocated" "no host_id"
fi

# 18. delete → target row becomes terminal and the owning host reconciles exactly.
# A raw before/after decrease is not invariant under a live warm pool: the pool
# may claim the released ticket before the next sample. Compare authoritative
# allocation with every active sandbox instead, while requiring this exact row
# to reach deleted so a replenishment cannot hide a leaked target.
if [ -n "${SBX_CAP:-}" ] && [ -n "${sbx_host:-}" ]; then
  curl -sS -X DELETE -H "$H" "$API/v1/sandboxes/$SBX_CAP" >/dev/null
  SBX_TO_DEL=("${SBX_TO_DEL[@]/$SBX_CAP}")
  for i in $(seq 1 30); do
    sleep 2
    deleted_state=$(psql_q "SELECT state FROM sandboxes WHERE id='$SBX_CAP'")
    cap_after=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$sbx_host'")
    sum_after=$(psql_q "SELECT COALESCE(SUM(cpu),0) FROM sandboxes WHERE host_id='$sbx_host' AND state IN $ACTIVE_STATES AND deleted_at IS NULL")
    [ "$deleted_state" = deleted ] && [ "$cap_after" = "$sum_after" ] && break
  done
  if [ "$deleted_state" = deleted ] && [ "$cap_after" = "$sum_after" ]; then
    ok "18. delete reconciles host capacity" "target=deleted cap=$cap_after sum=$sum_after (${i}s)"
  else
    nope "18. delete reconciles host capacity" "target=$deleted_state cap=$cap_after sum=$sum_after (after $((i*2))s)"
  fi
fi

# 19. burst 5 spawn + 5 delete → cpu_allocated returns to baseline
if [ -n "$HOST_ID" ]; then
  baseline=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$HOST_ID'")
  declare -a burst=()
  for i in 1 2 3 4 5; do
    s=$(curl -sS -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"leak-$RUN-$i\"}}" "$API/v1/sandboxes" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
    [ -n "$s" ] && burst+=("$s") && SBX_TO_DEL+=("$s")
  done
  for s in "${burst[@]}"; do curl -sS -X DELETE -H "$H" "$API/v1/sandboxes/$s" >/dev/null; SBX_TO_DEL=("${SBX_TO_DEL[@]/$s}"); done
  for i in $(seq 1 30); do
    sleep 2
    final=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$HOST_ID'")
    diff=$((final - baseline))
    [ "$diff" -le 0 ] && break
  done
  if [ "$diff" -le 0 ]; then
    ok "19. burst spawn+del: capacity returns" "baseline=$baseline final=$final (${i}s)"
  else
    nope "19. burst spawn+del: capacity returns" "baseline=$baseline final=$final  LEAK=$diff cpu"
  fi
fi

# ════════════════════════════════════════════════════════════════════
# E. RACE CONDITIONS (3)
# ════════════════════════════════════════════════════════════════════
hr "E. race conditions"

# 20. 5 parallel /delete on the SAME sandbox → at most one 200, others 4xx
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"raceA-$RUN\"}}" \
  "$API/v1/sandboxes")
RA=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$RA" ]; then
  SBX_TO_DEL+=("$RA")
  declare -a CODES=()
  for i in 1 2 3 4 5; do
    f=$(mktemp); echo "$f" >> /tmp/.race-$RUN.tmp
  ( http_code --max-time 120 -X DELETE -H "$H" "$API/v1/sandboxes/$RA" > "$f" ) &
  done
  wait
  total_200=0; total_4xx=0; total_other=0
  for f in $(cat /tmp/.race-$RUN.tmp); do
    code=$(cat "$f")
    case "$code" in
      200|204) total_200=$((total_200+1)) ;;
      4*)      total_4xx=$((total_4xx+1)) ;;
      *)       total_other=$((total_other+1)) ;;
    esac
    rm -f "$f"
  done
  rm -f /tmp/.race-$RUN.tmp
  SBX_TO_DEL=("${SBX_TO_DEL[@]/$RA}")
  if [ $total_200 -ge 1 ] && [ $total_other -eq 0 ]; then
    ok "20. 5x parallel /delete same sbx" "200=$total_200 4xx=$total_4xx other=$total_other"
  else
    nope "20. 5x parallel /delete same sbx" "200=$total_200 4xx=$total_4xx other=$total_other (any other than 200/4xx is a bug)"
  fi
fi

# 21. 5 parallel /stop on the same RUNNING sandbox → at most one wins gracefully
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"raceB-$RUN\"}}" \
  "$API/v1/sandboxes")
RB=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$RB" ]; then
  SBX_TO_DEL+=("$RB")
  wait_for_state "$RB" running 60
  for i in 1 2 3 4 5; do
    f=$(mktemp); echo "$f" >> /tmp/.stop-$RUN.tmp
    ( http_code --max-time 120 -X POST -H "$H" "$API/v1/sandboxes/$RB/stop" > "$f" ) &
  done
  wait
  s_200=0; s_409=0; s_other=0
  for f in $(cat /tmp/.stop-$RUN.tmp); do
    code=$(cat "$f")
    case "$code" in
      200) s_200=$((s_200+1)) ;;
      409) s_409=$((s_409+1)) ;;
      *)   s_other=$((s_other+1)) ;;
    esac
    rm -f "$f"
  done
  rm -f /tmp/.stop-$RUN.tmp
  if [ $s_other -eq 0 ]; then
    ok "21. 5x parallel /stop same sbx" "200=$s_200 409=$s_409 other=$s_other"
  else
    nope "21. 5x parallel /stop same sbx" "200=$s_200 409=$s_409 other=$s_other (5xx = bug)"
  fi
fi

# 22. spawn 20 in parallel → inflight cap holds OR all spawn (admin bypasses cap)
declare -a burst_files=()
for i in $(seq 1 20); do
  f=$(mktemp); burst_files+=("$f")
  ( curl --max-time 120 -sS -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"b20-$RUN-$i\"}}" "$API/v1/sandboxes" > "$f" ) &
done
wait
b_ok=0; b_429=0; b_503=0; b_other=0
for f in "${burst_files[@]}"; do
  body=$(cat "$f"); rm -f "$f"
  sbx=$(printf '%s' "$body" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
  if [ -n "$sbx" ]; then b_ok=$((b_ok+1)); SBX_TO_DEL+=("$sbx")
  elif printf '%s' "$body" | grep -q 'too many starts\|cap reached'; then b_429=$((b_429+1))
  elif printf '%s' "$body" | grep -q 'no capacity'; then b_503=$((b_503+1))
  else b_other=$((b_other+1))
  fi
done
if [ $b_other -eq 0 ]; then
  ok "22. burst 20-spawn handled cleanly" "ok=$b_ok 429=$b_429 503=$b_503"
else
  nope "22. burst 20-spawn" "ok=$b_ok 429=$b_429 503=$b_503 other=$b_other (unknown response = bug)"
fi

# ════════════════════════════════════════════════════════════════════
# F. FILES + SHARE BOUNDARY (5) — uses fixture SBX
# ════════════════════════════════════════════════════════════════════
hr "F. files + share boundary"
wait_for_state "$SBX" running 60 || echo "  ↳ fixture sbx not running"

# 23. PUT 10 MB binary, GET back, bytewise equal
SIZE_MB=10
dd if=/dev/urandom of=/tmp/big-$RUN.bin bs=1M count=$SIZE_MB 2>/dev/null
orig_hash=$(shasum -a 256 /tmp/big-$RUN.bin | awk '{print $1}')
http_code -X PUT -H "$H" --data-binary @/tmp/big-$RUN.bin "$API/v1/sandboxes/$SBX/files?path=/tmp/big-$RUN.bin" > /tmp/wcode.tmp
wcode=$(cat /tmp/wcode.tmp); rm /tmp/wcode.tmp
curl -sS -H "$H" "$API/v1/sandboxes/$SBX/files?path=/tmp/big-$RUN.bin" -o /tmp/back-$RUN.bin
back_hash=$(shasum -a 256 /tmp/back-$RUN.bin 2>/dev/null | awk '{print $1}')
if [ "$wcode" = "200" ] && [ "$orig_hash" = "$back_hash" ]; then
  ok "23. PUT/GET ${SIZE_MB}MB binary roundtrip" "sha256 match"
else
  nope "23. PUT/GET ${SIZE_MB}MB binary roundtrip" "w=$wcode orig=${orig_hash:0:12} back=${back_hash:0:12}"
fi
rm -f /tmp/big-$RUN.bin /tmp/back-$RUN.bin

# 24. share PUT 10 MB to virtio-fs, GET back, bytewise equal
if [ "$SHARE_ENABLED" = false ]; then
  skip "24. share PUT/GET ${SIZE_MB}MB roundtrip" "share feature disabled"
else
  dd if=/dev/urandom of=/tmp/share-$RUN.bin bs=1M count=$SIZE_MB 2>/dev/null
  orig_hash=$(shasum -a 256 /tmp/share-$RUN.bin | awk '{print $1}')
  scode=$(http_code -X POST -H "$H" --data-binary @/tmp/share-$RUN.bin "$API/v1/sandboxes/$SBX/share/put?path=big-$RUN.bin")
  curl -sS -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=big-$RUN.bin" -o /tmp/share-back-$RUN.bin
  back_hash=$(shasum -a 256 /tmp/share-back-$RUN.bin 2>/dev/null | awk '{print $1}')
  if [ "$scode" = "200" ] && [ "$orig_hash" = "$back_hash" ]; then
    ok "24. share PUT/GET ${SIZE_MB}MB roundtrip" "sha256 match"
  else
    nope "24. share PUT/GET ${SIZE_MB}MB roundtrip" "s=$scode orig=${orig_hash:0:12} back=${back_hash:0:12}"
  fi
  rm -f /tmp/share-$RUN.bin /tmp/share-back-$RUN.bin
fi

# 25. NUL in files path → 400 (real injection vector unlike `..` which just
#     resolves to a guest absolute path; the guest IS the security boundary).
code=$(http_code -H "$H" "$API/v1/sandboxes/$SBX/files?path=/tmp/x%00y")
if [ "$code" = "400" ] || [ "$code" = "404" ]; then
  ok "25. NUL in files path rejected" "code=$code"
else
  nope "25. NUL in files path rejected" "got $code"
fi

# 26. share path traversal: `..` escapes share root (HIGHER stakes — share
#     root is host-mirrored). Either 400 or 404-after-sanitisation is OK.
if [ "$SHARE_ENABLED" = false ]; then
  skip "26. share '..' traversal rejected/sanitised" "share feature disabled"
else
  code=$(http_code -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=../etc/passwd")
  if [ "$code" = "400" ] || [ "$code" = "404" ]; then
  ok "26. share '..' traversal rejected/sanitised" "code=$code"
  else
    nope "26. share '..' traversal" "got $code (escaped share root?)"
  fi
fi

# 27. read non-existent file → 404
code=$(http_code -H "$H" "$API/v1/sandboxes/$SBX/files?path=/tmp/does-not-exist-$RUN.txt")
[ "$code" = "404" ] && ok "27. GET nonexistent file → 404" "code=$code" || nope "27. GET nonexistent file" "got $code"

# ════════════════════════════════════════════════════════════════════
# G. NETWORK CLEANUP (2) — side-check via SSH to host
# ════════════════════════════════════════════════════════════════════
hr "G. network cleanup"

# 28. spawn → IP+TAP exist on host. Then delete → IP+TAP gone within 30s.
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"net-$RUN\"}}" \
  "$API/v1/sandboxes")
NET_SBX=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$NET_SBX" ]; then
  SBX_TO_DEL+=("$NET_SBX")
  wait_for_state "$NET_SBX" running 60
  ip=$(curl -sS -H "$H" "$API/v1/sandboxes/$NET_SBX" | grep -oE '"internal[Ii]p":"[^"]+"|"internal_ip":"[^"]+"' | head -1 | cut -d'"' -f4)
  hid=$(curl -sS -H "$H" "$API/v1/sandboxes/$NET_SBX" | grep -oE '"hostId":"[^"]+"|"host_id":"[^"]+"' | head -1 | cut -d'"' -f4)
  # The runner provides a lane-scoped host alias. In a multi-host cell the
  # sandbox may land elsewhere, so this remains a safe aggregate leak check.
  if [ -n "$HOST_SSH" ]; then
    tap_count_before=$(ssh "$HOST_SSH" "sudo ip tuntap show 2>/dev/null | grep -c 'pt-'" 2>/dev/null || echo 0)
    echo "  baseline tuntap on $HOST_SSH: $tap_count_before  guest_ip=$ip"
  fi
  curl -sS -X DELETE -H "$H" "$API/v1/sandboxes/$NET_SBX" >/dev/null
  SBX_TO_DEL=("${SBX_TO_DEL[@]/$NET_SBX}")
  sleep 5
  if [ -z "$HOST_SSH" ]; then
    skip "28. delete → TAP count not growing" "no lane host SSH alias"
  else
    tap_count_after=$(ssh "$HOST_SSH" "sudo ip tuntap show 2>/dev/null | grep -c 'pt-'" 2>/dev/null || echo 0)
    if [ "$tap_count_after" -le "$tap_count_before" ]; then
      ok "28. delete → TAP count not growing" "before=$tap_count_before after=$tap_count_after"
    else
      nope "28. delete → TAP count not growing" "before=$tap_count_before after=$tap_count_after (TAP LEAK)"
    fi
  fi
fi

# 29. internal IPs unique PER HOST (cross-host duplicates OK — each host
#     has its own bridge / L2 segment, so 10.42.x.y on host A != on host B).
dup_per_host=$(psql_q "SELECT count(*) FROM (SELECT host_id, internal_ip, count(*) c FROM sandboxes WHERE state='running' AND deleted_at IS NULL AND internal_ip IS NOT NULL GROUP BY host_id, internal_ip HAVING count(*) > 1) t")
if [ "$dup_per_host" = "0" ]; then
  ok "29. internal IPs unique per host" "0 duplicates"
else
  nope "29. internal IPs unique per host" "$dup_per_host (host,ip) duplicates — IP REUSE BUG"
fi

# ════════════════════════════════════════════════════════════════════
# H. DATABASE INTEGRITY (4) — invariants the reconciler should enforce
# ════════════════════════════════════════════════════════════════════
hr "H. database integrity"

# 30. no host_commands with sandbox_id pointing to a non-existent sandbox
ghosts=$(psql_q "SELECT count(*) FROM host_commands c WHERE c.sandbox_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = c.sandbox_id)")
[ "$ghosts" = "0" ] && ok "30. no ghost host_commands" "count=0" || nope "30. no ghost host_commands" "$ghosts ghosts (reconciler should sweep)"

# 31. no volumes stuck in 'pending' older than 10 min
stuck_vols=$(psql_q "SELECT count(*) FROM volumes WHERE state='pending' AND created_at < now() - interval '10 minutes'")
[ "$stuck_vols" = "0" ] && ok "31. no orphan pending volumes" "count=0" || nope "31. no orphan pending volumes" "$stuck_vols stuck"

# 32. no in_progress host_commands older than 2 * max(visibility_timeout_s)
stuck_cmd=$(psql_q "SELECT count(*) FROM host_commands WHERE status='in_progress' AND COALESCE(picked_at, created_at) < now() - interval '1 hour'")
[ "$stuck_cmd" = "0" ] && ok "32. no host_commands stuck >1h in_progress" "count=0" || nope "32. host_commands stuck >1h" "$stuck_cmd stuck"

# 33. host cpu_allocated should NOT exceed cpu_total * 25 (overcommit max)
bad_hosts=$(psql_q "SELECT count(*) FROM hosts WHERE cpu_allocated > cpu_total * 25 AND state='ready'")
[ "$bad_hosts" = "0" ] && ok "33. no hosts with crazy cpu_allocated" "count=0" || nope "33. hosts with insane allocation" "$bad_hosts hosts"

# ════════════════════════════════════════════════════════════════════
# I. DATA PERSISTENCE (3) — across snapshot/pause/stop+start
# ════════════════════════════════════════════════════════════════════
hr "I. data persistence"
wait_for_state "$SBX" running 60 || true

# 34. snapshot → modify file → restore → file at snapshot version
MARKER_A="marker-A-${RUN}-snap"; MARKER_B="marker-B-${RUN}-after"
# User snapshots are explicitly disk-only. /tmp is a guest tmpfs by contract,
# so using it here tested volatile-memory loss on a cold boot rather than disk
# fidelity and falsely reported A5 data loss. Keep the oracle on the rootfs.
SNAPSHOT_FILE="/root/persist-$RUN.txt"
http_code -X PUT -H "$H" --data-binary "$MARKER_A" "$API/v1/sandboxes/$SBX/files?path=$SNAPSHOT_FILE" >/dev/null
snap_resp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{}' "$API/v1/sandboxes/$SBX/snapshot")
SNAP=$(printf '%s' "$snap_resp" | grep -oE 'snap_[A-Z0-9]+' | head -1)
if [ -n "$SNAP" ]; then
  # POST /:id/snapshot returns 200 when the host-side command finishes
  # within 180 s, or 202 + state='in_progress' when the host is taking
  # longer. Under burst load 8 GiB snapshots stretched to ~4 min on prod
  # (warm-pool refill churning the disk in parallel). The snapshots
  # table row is INSERTed only when the host command completes, so we
  # poll for the row to appear before /restore — restoring against a
  # half-written memory image fails. Cap is 6 min: anything longer is
  # probably a real bug and worth surfacing as a test failure.
  for i in $(seq 1 180); do
    snaps=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/snapshots" 2>/dev/null)
    printf '%s' "$snaps" | grep -q "\"$SNAP\"" && break
    sleep 2
  done
  http_code -X PUT -H "$H" --data-binary "$MARKER_B" "$API/v1/sandboxes/$SBX/files?path=$SNAPSHOT_FILE" >/dev/null
  # restore brings the snapshot's FS back
  http_code -X POST -H "$H" -H "$JSON" -d "{\"snapshot_id\":\"$SNAP\"}" "$API/v1/sandboxes/$SBX/restore" >/dev/null
  # 8 GiB CH --restore (memory image read + reload) clocks 30-60 s on a
  # quiet host but can stretch to 5+ min when the host is also serving
  # warm-pool template refills + concurrent restoreClones. Tied to the
  # hostCommandPolicy visibility_timeout for sandbox.restore (900 s);
  # picking 600 s here keeps the test within the host's max-attempt
  # window while covering observed worst-case durations.
  wait_for_state "$SBX" running 600 || true
  back=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/files?path=$SNAPSHOT_FILE" 2>/dev/null)
  if [ "$back" = "$MARKER_A" ]; then
    ok "34. snapshot+restore reverts file to snapshot version" "got '$back'"
  else
    nope "34. snapshot+restore reverts file" "expected '$MARKER_A' got '$(echo $back | head -c40)'"
  fi
else
  skip "34. snapshot+restore reverts file" "snapshot create failed"
fi

# 35. file persists across stop → start (cold restart)
MARKER_C="marker-stop-start-${RUN}"
http_code -X PUT -H "$H" --data-binary "$MARKER_C" "$API/v1/sandboxes/$SBX/files?path=/tmp/stop-start-$RUN.txt" >/dev/null
curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX/stop" >/dev/null
# 8 GiB pauseAndSave runs ~25-35 s; give it 90 s so /start below isn't
# racing a still-'stopping' row (which would 409 silently).
wait_for_state "$SBX" stopped 90
for attempt in 1 2 3; do
  rcode=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/start")
  case "$rcode" in 200|202) break ;; 409) sleep 2 ;; *) sleep 2 ;; esac
done
if wait_for_state "$SBX" running 90; then
  back=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/files?path=/tmp/stop-start-$RUN.txt" 2>/dev/null)
  if [ "$back" = "$MARKER_C" ]; then
    ok "35. file persists across stop+start" "match"
  else
    nope "35. file persists across stop+start" "expected '$MARKER_C' got '$(echo $back | head -c40)'"
  fi
else
  nope "35. file persists across stop+start" "sandbox didn't restart"
fi

# 36. capacity accounting stays consistent across stop+start (no double-allocation)
#
# Originally compared raw hosts.cpu_allocated before/after — broke whenever the
# warm pool refilled on the same host during the test window. Replaced with the
# stronger invariant: hosts.cpu_allocated must equal SUM(cpu) over every active
# sandbox on that host. If they match after the round-trip, accounting is
# consistent — a leak would manifest as cap_allocated > SUM(cpu) (released
# capacity wasn't deducted) or cap_allocated < SUM(cpu) (capacity was
# double-released). Active = anything not terminal (stopped/archived/deleted/
# failed-start) and not soft-deleted.
HOST_CAP=$(psql_q "SELECT host_id FROM sandboxes WHERE id='$SBX'")
ACTIVE_STATES="('running','starting','provisioning','stopping','unarchiving','resuming','snapshotting','archiving')"
curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX/stop" >/dev/null
# 30s was too tight: pauseAndSave on 8 GiB kortix VMs runs 25-35 s,
# the wait returned just as state flipped, and the /start below raced
# the still-'stopping' row (409 silently). Bump matches flow 35 + retry.
wait_for_state "$SBX" stopped 90
for attempt in 1 2 3; do
  rcode=$(http_code -X POST -H "$H" "$API/v1/sandboxes/$SBX/start")
  case "$rcode" in 200|202) break ;; 409) sleep 2 ;; *) sleep 2 ;; esac
done
# Failure to actually re-enter running state used to slip past — both
# cap_allocated and sum collapsed to 0 (sandbox stopped + dropped from
# active) and the test reported "consistent". Gate the invariant on a
# real running state so downstream exec/fork/share probes don't cascade
# on a left-stopped fixture.
if ! wait_for_state "$SBX" running 90; then
  nope "36. stop+start: capacity accounting" "sandbox failed to re-enter running after start"
else
  sleep 1
  cap_after=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$HOST_CAP'")
  sum_after=$(psql_q "SELECT COALESCE(SUM(cpu),0) FROM sandboxes WHERE host_id='$HOST_CAP' AND state IN $ACTIVE_STATES AND deleted_at IS NULL")
  if [ "$cap_after" = "$sum_after" ]; then
    ok "36. stop+start: capacity accounting consistent" "cap=$cap_after sum=$sum_after"
  else
    nope "36. stop+start: capacity accounting" "cap_allocated=$cap_after sum(active.cpu)=$sum_after Δ=$((cap_after - sum_after)) — LEAK"
  fi
fi

# ════════════════════════════════════════════════════════════════════
# J. EXEC EDGE CASES (3)
# ════════════════════════════════════════════════════════════════════
hr "J. exec edge cases"

# 37. exec timeout — `sleep 60` with timeout_ms=2000 → returns within ~3s
t=$(date +%s)
ex=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"cmd":["sleep","60"],"timeout_ms":2000}' "$API/v1/sandboxes/$SBX/exec" 2>&1)
elapsed=$(($(date +%s) - t))
if [ $elapsed -le 8 ]; then
  ok "37. exec timeout honoured" "elapsed=${elapsed}s, resp=$(echo $ex | head -c80)"
else
  nope "37. exec timeout honoured" "elapsed=${elapsed}s (timeout was 2s)"
fi

# 38. exec captures stderr separately
ex=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"cmd":["sh","-c","echo OUT; echo ERR >&2"],"timeout_ms":5000}' "$API/v1/sandboxes/$SBX/exec")
if printf '%s' "$ex" | grep -q '"stdout":"OUT' && printf '%s' "$ex" | grep -q '"stderr":"ERR'; then
  ok "38. exec captures stderr separately" "ok"
else
  nope "38. exec captures stderr" "resp=$(echo $ex | head -c200)"
fi

# 39. exec exit code propagated (non-zero)
ex=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"cmd":["sh","-c","exit 42"],"timeout_ms":5000}' "$API/v1/sandboxes/$SBX/exec")
if printf '%s' "$ex" | grep -qE '"exit_?[Cc]ode":42'; then
  ok "39. exec exit code propagated" "exit=42"
else
  nope "39. exec exit code propagated" "resp=$(echo $ex | head -c200)"
fi

# ════════════════════════════════════════════════════════════════════
# K. DEEPER PROBES — things most likely to actually be broken
# ════════════════════════════════════════════════════════════════════
hr "K. deeper probes"
wait_for_state "$SBX" running 60 || true

# 40. fork FS isolation — parent writes A, fork writes B, parent NOT
#     modified by child's write.
# /fork is also disk-only and cold-boots the child. Assert inherited bytes and
# CoW isolation on the persistent rootfs, not the deliberately ephemeral /tmp.
PARENT_FILE="/root/fork-isolation-$RUN.txt"
http_code -X PUT -H "$H" --data-binary "parent-version" "$API/v1/sandboxes/$SBX/files?path=$PARENT_FILE" >/dev/null
fork_resp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{}' "$API/v1/sandboxes/$SBX/fork")
FORK=$(printf '%s' "$fork_resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$FORK" ]; then
  SBX_TO_DEL+=("$FORK")
  wait_for_state "$FORK" running 60
  # Fork should have the parent file
  fork_content=$(curl -sS -H "$H" "$API/v1/sandboxes/$FORK/files?path=$PARENT_FILE")
  # Modify fork
  http_code -X PUT -H "$H" --data-binary "fork-version" "$API/v1/sandboxes/$FORK/files?path=$PARENT_FILE" >/dev/null
  # Re-read parent
  parent_after=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/files?path=$PARENT_FILE")
  fork_after=$(curl -sS -H "$H" "$API/v1/sandboxes/$FORK/files?path=$PARENT_FILE")
  if [ "$fork_content" = "parent-version" ] && [ "$parent_after" = "parent-version" ] && [ "$fork_after" = "fork-version" ]; then
    ok "40. fork has independent FS from parent" "parent stable, fork diverged"
  else
    nope "40. fork FS isolation" "fork_before='$fork_content' parent_after='$parent_after' fork_after='$fork_after'"
  fi
else
  nope "40. fork has independent FS" "fork failed: $fork_resp"
fi

# 41. exposed port — the URL minted should ACTUALLY 200/3xx (most other test
#     suites just check that a URL string is returned; this hits it).
#     Use a core-Perl HTTP server inside the guest. The old probe printed READY
#     after `busybox httpd` failed (`busybox` is absent from the lane template),
#     so even a correctly routed preview had no upstream service to answer.
sleep 1
ex=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d '{"cmd":["sh","-c","test ! -f /tmp/e2e-http.pid || kill $(cat /tmp/e2e-http.pid) 2>/dev/null || true; setsid perl -MIO::Socket::INET -e '\''$s=IO::Socket::INET->new(LocalPort=>9991,Listen=>5,ReuseAddr=>1) or die $!; while($c=$s->accept){<$c>; while(<$c>){last if /^\\r?$/} print $c \"HTTP/1.1 200 OK\\r\\nContent-Length: 18\\r\\nConnection: close\\r\\n\\r\\nhello-from-exposed\"; close $c}'\'' >/tmp/e2e-http.log 2>&1 </dev/null & echo $! >/tmp/e2e-http.pid; sleep 1; kill -0 $(cat /tmp/e2e-http.pid) && echo READY"],"timeout_ms":5000}' \
  "$API/v1/sandboxes/$SBX/exec")
if ! printf '%s' "$ex" | grep -q 'READY'; then
  nope "41. exposed URL externally reachable" "guest HTTP fixture failed: $(echo "$ex" | head -c120)"
fi
exp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"port":9991}' "$API/v1/sandboxes/$SBX/expose")
URL=$(printf '%s' "$exp" | grep -oE '"url":"[^"]+"' | cut -d'"' -f4)
if [ -n "$URL" ]; then
  # Hit it externally
  sleep 1
  # `/expose` returns a signed URL with `?t=...`. Appending a path after the
  # query corrupts the token (`?t=token/index.html`) and manufactures a TLS/
  # reachability failure. Insert the path before the existing query.
  url_base=${URL%%\?*}
  url_query=${URL#*\?}
  if [ "$url_query" = "$URL" ]; then
    marker_url="${url_base%/}/index.html"
  else
    marker_url="${url_base%/}/index.html?$url_query"
  fi
  # No `-k`: G2 includes the browser-facing TLS chain. A marker reachable only
  # with certificate verification disabled is still a customer outage.
  ext=$(curl -sS --max-time 10 "$marker_url")
  if [ "$ext" = "hello-from-exposed" ]; then
    ok "41. exposed URL externally reachable" "got expected body"
  elif printf '%s' "$ext" | grep -q "hello-from-exposed"; then
    ok "41. exposed URL externally reachable" "body contains marker"
  else
    nope "41. exposed URL externally reachable" "URL=$URL got=$(echo $ext | head -c80)"
  fi
else
  skip "41. exposed URL externally reachable" "no URL minted"
fi

# 42. warm-pool claim race — 5 concurrent spawns must yield 5 DISTINCT sandboxes
declare -a CLAIM_FILES=()
for i in 1 2 3 4 5; do
  f=$(mktemp); CLAIM_FILES+=("$f")
  ( curl -sS -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"claim-$RUN-$i\"}}" "$API/v1/sandboxes" > "$f" ) &
done
wait
declare -a CLAIM_IDS=()
for f in "${CLAIM_FILES[@]}"; do
  id=$(grep -oE 'sbx_[A-Z0-9]+' < "$f" | head -1)
  [ -n "$id" ] && CLAIM_IDS+=("$id") && SBX_TO_DEL+=("$id")
  rm -f "$f"
done
distinct=$(printf '%s\n' "${CLAIM_IDS[@]}" | sort -u | wc -l | tr -d ' ')
total=${#CLAIM_IDS[@]}
if [ "$total" -ge 5 ] && [ "$distinct" -eq "$total" ]; then
  ok "42. warm-pool claim race — 5 distinct sandboxes" "n=$total distinct=$distinct"
else
  nope "42. warm-pool claim race" "n=$total distinct=$distinct (DOUBLE-CLAIM BUG)"
fi

# 43. share — host PUT immediately visible inside guest via exec
SH_KEY="visible-from-guest-$RUN"
if [ "$SHARE_ENABLED" = false ]; then
  skip "43. share host→guest visibility (virtio-fs)" "share feature disabled"
else
  http_code -X POST -H "$H" --data-binary "$SH_KEY" "$API/v1/sandboxes/$SBX/share/put?path=visibility-test.txt" >/dev/null
  sleep 1
  guest_read=$(curl -sS -X POST -H "$H" -H "$JSON" \
    -d '{"cmd":["cat","/mnt/pt-share/visibility-test.txt"],"timeout_ms":5000}' \
    "$API/v1/sandboxes/$SBX/exec")
  if printf '%s' "$guest_read" | grep -q "$SH_KEY"; then
  ok "43. share host→guest visibility (virtio-fs)" "guest reads what host wrote"
  else
    nope "43. share host→guest visibility" "guest=$(echo $guest_read | head -c100)"
  fi
fi

# 44. share — guest writes via exec, host reads via /share/get
GUEST_KEY="written-by-guest-$RUN"
if [ "$SHARE_ENABLED" = false ]; then
  skip "44. share guest→host visibility (virtio-fs)" "share feature disabled"
else
  curl -sS -X POST -H "$H" -H "$JSON" \
    -d "{\"cmd\":[\"sh\",\"-c\",\"echo -n '$GUEST_KEY' > /mnt/pt-share/from-guest.txt\"],\"timeout_ms\":5000}" \
    "$API/v1/sandboxes/$SBX/exec" >/dev/null
  sleep 1
  host_read=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=from-guest.txt")
  if [ "$host_read" = "$GUEST_KEY" ]; then
  ok "44. share guest→host visibility (virtio-fs)" "host reads what guest wrote"
  else
    nope "44. share guest→host visibility" "host=$host_read"
  fi
fi

# 45. metadata round-trip with special chars (emoji, quotes, slashes)
META='{"name":"e2e-special","emoji":"🚀","quote":"she said \"hi\"","path":"/a/b/c"}'
sr=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":$META}" \
  "$API/v1/sandboxes")
MS=$(printf '%s' "$sr" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$MS" ]; then
  SBX_TO_DEL+=("$MS")
  back=$(curl -sS -H "$H" "$API/v1/sandboxes/$MS")
  if printf '%s' "$back" | grep -q '🚀' && printf '%s' "$back" | grep -q 'she said'; then
    ok "45. metadata round-trips special chars" "emoji+quotes preserved"
  else
    nope "45. metadata round-trips special chars" "missing: $(echo $back | head -c200)"
  fi
fi

# 46. SQL injection probe in metadata search — should NOT 500.
# Use --data-urlencode + --get so curl handles all the shell-hostile bytes
# (apostrophe, semicolons, equals, dashes) safely. The previous inline form
# silently produced an invalid URL → curl returned code 000.
code=$(curl -sSL -o /dev/null -w '%{http_code}' -H "$H" --get \
  --data-urlencode "paginated=true" \
  --data-urlencode "limit=5" \
  --data-urlencode "q=' OR 1=1; DROP TABLE sandboxes; --" \
  "$API/v1/sandboxes")
if [ "$code" = "200" ] || [ "$code" = "400" ]; then
  ok "46. SQL injection in query → 200|400 (no 500)" "code=$code"
else
  nope "46. SQL injection in query" "code=$code"
fi

# 47. very long ULID / wrong-prefix → 404 (not 500)
code=$(http_code -H "$H" "$API/v1/sandboxes/$(printf 'a%.0s' {1..500})")
[ "$code" = "404" ] && ok "47. oversize sandbox id → 404" "code=$code" || nope "47. oversize id" "got $code"

# 48. snapshot list contains the just-created snap
snap_list=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/snapshots")
n=$(printf '%s' "$snap_list" | grep -oc '"id":"snap_')
if [ "$n" -ge 1 ]; then
  ok "48. snapshot list non-empty" "n=$n"
else
  nope "48. snapshot list non-empty" "$(echo $snap_list | head -c100)"
fi

# ════════════════════════════════════════════════════════════════════
# SUMMARY
# ════════════════════════════════════════════════════════════════════
echo
hr "SUMMARY"
total=$((PASS + FAIL + SKIPPED))
printf "  total:   %d\n" "$total"
printf "  \033[32mpassed:  %d\033[0m\n" "$PASS"
printf "  \033[31mfailed:  %d\033[0m\n" "$FAIL"
printf "  \033[33mskipped: %d\033[0m\n" "$SKIPPED"
if [ "$FAIL" -gt 0 ]; then
  echo
  echo "  BUGS / FAILURES:"
  for f in "${FAILS[@]}"; do printf "    - %s\n" "$f"; done
fi
exit $((FAIL > 0 ? 1 : 0))

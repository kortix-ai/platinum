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
# We side-check via SSH to prod (CP box + a sandbox host) for the things
# the API alone can't tell us.
#
# Required env:
#   PT_ADMIN_TOK   — bearer ADMIN_TOKEN
#
# Optional:
#   PT_API_URL     — default https://api.platinum.dev
#   PT_CP_SSH      — default platinum-cp
#   PT_HOST_SSH    — default pt-h1
#   PT_TEMPLATE    — default kortix-computer
#   PT_SMALL_TPL   — default pt-base
#
# Each finding prints ✓ (pass), ✗ (fail = bug), or ~ (skip).

set -uo pipefail

API="${PT_API_URL:-https://api.platinum.dev}"
TOK="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
CP_SSH="${PT_CP_SSH:-platinum-cp}"
HOST_SSH="${PT_HOST_SSH:-pt-h1}"
# kortix-computer no longer exists in the catalogue (docs/us-east-readiness.md
# says so outright), so the default aborted at the first fixture with
# "template not found" and nothing after it ran. Ask the deployment.
TPL="${PT_TEMPLATE:-}"
# Every spawn below asked for 8 GiB. A fleet whose per-host headroom is smaller
# refuses ALL of them with "no capacity", the fixture exits 1, and the other
# forty checks never run — which is what development does under a 0.8
# ram_alloc_ratio. The figure is incidental to what this file tests (state
# machine, races, capacity accounting, boundaries), so let it be set.
RAM_MB="${PT_RAM_MB:-8192}"
SMALL_TPL="${PT_SMALL_TPL:-pt-base}"
H="Authorization: Bearer $TOK"
JSON="Content-Type: application/json"

# Discovery needs $H and $API, so it runs AFTER they exist — it used $H two
# dozen lines too early and sent an empty Authorization header, which 401s and
# leaves TPL empty: "one of `template`, `templateID`, or `image` is required".
if [ -z "$TPL" ]; then
  TPL=$(curl -s -m 20 -H "$H" "$API/v1/templates" 2>/dev/null | python3 -c "
import json,sys
try: rows=json.load(sys.stdin)
except Exception: raise SystemExit
rows=rows if isinstance(rows,list) else rows.get('templates',[])
ready=[t for t in rows if t.get('state')=='ready']
for pref in ('pt-base','kortix-default'):
    for t in ready:
        if str(t.get('name','')).startswith(pref): print(t['name']); raise SystemExit
if ready: print(ready[0]['name'])
" 2>/dev/null)
fi
RUN="deep-$(date +%s)-$$"

PASS=0; FAIL=0; SKIPPED=0; declare -a FAILS=()
ok()   { PASS=$((PASS+1));    printf "  \033[32m✓\033[0m %-60s  %s\n" "$1" "${2:-}"; }
nope() { FAIL=$((FAIL+1));    FAILS+=("$1: ${2:-}"); printf "  \033[31m✗\033[0m %-60s  %s\n" "$1" "${2:-}"; }
skip() { SKIPPED=$((SKIPPED+1)); printf "  \033[33m~\033[0m %-60s  %s\n" "$1" "${2:-}"; }
hr()   { printf "\n\033[1m── %s ──\033[0m\n" "$1"; }

declare -a SBX_TO_DEL=()
declare -a VOL_TO_DEL=()
cleanup() {
  hr "cleanup"
  for s in "${SBX_TO_DEL[@]:-}"; do curl -fsSL -X DELETE -H "$H" "$API/v1/sandboxes/$s" >/dev/null 2>&1 && echo "  rm sbx $s" || true; done
  for v in "${VOL_TO_DEL[@]:-}"; do curl -fsSL -X DELETE -H "$H" "$API/v1/volumes/$v"   >/dev/null 2>&1 && echo "  rm vol $v" || true; done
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
# ASK THE DATABASE THE CONTROL PLANE IS ACTUALLY USING.
#
# This used to assume a local Postgres on the CP box (-h 127.0.0.1 -d platinum).
# In a region whose database is managed and remote, that address still answers —
# it is whatever else happens to run there — so every check below would have been
# reading the wrong database and passing. Read the CP's own DATABASE_URL instead,
# from the per-node file first (a regional control plane keeps it there), and
# fall back to the legacy local shape only if no URL is configured at all.
PT_DB_URL="${PT_DB_URL:-}"
psql_q() {
  if [ -z "$PT_DB_URL" ]; then
    PT_DB_URL=$(ssh "$CP_SSH" "sudo grep -h -m1 '^DATABASE_URL=' /etc/platinum/node.env /etc/platinum.env 2>/dev/null | head -1 | cut -d= -f2-")
  fi
  # A dotenv value is frequently QUOTED and the quotes are NOT part of the URL.
  # `cut` leaves them on; libpq then reads `"postgresql` as the scheme and every
  # query in this file silently returns the empty string.
  PT_DB_URL=${PT_DB_URL#[\"\']}; PT_DB_URL=${PT_DB_URL%[\"\']}
  if [ -n "$PT_DB_URL" ]; then
    # A managed endpoint needs the system trust store, and the URL usually
    # already carries a query string.
    local url="$PT_DB_URL"
    # This exported PGSSLMODE=require AND appended sslrootcert=system, which
    # libpq REFUSES: `weak sslmode "require" may not be used with
    # sslrootcert=system`. Every psql_q returned the empty string, so
    # `[ "$x" = "0" ]` was false for every database assertion here and checks
    # 18-19 and 29-33 reported "IP REUSE BUG"/"capacity LEAK"/"ghosts" against a
    # database they had never reached. Those seven have never once executed.
    # A CP-local endpoint has no TLS to verify; a managed one needs verify-full.
    case "$url" in
      *sslmode=*|*sslrootcert=*) : ;;
      *127.0.0.1*|*localhost*)   : ;;
      *\?*) url="$url&sslmode=verify-full&sslrootcert=system" ;;
      *)    url="$url?sslmode=verify-full&sslrootcert=system" ;;
    esac
    ssh "$CP_SSH" "psql '$url' -A -t -F '|' -c \"$1\""
  else
    local pw; pw=$(ssh "$CP_SSH" "sudo grep -oP 'DATABASE_URL=postgres://[^:]+:\K[^@]+' /etc/platinum.env" 2>/dev/null)
    ssh "$CP_SSH" "PGPASSWORD=$pw psql -U platinum_admin -d platinum -h 127.0.0.1 -A -t -F '|' -c \"$1\""
  fi
}

# A DB side-check that could not REACH the database is UNKNOWN, not a finding.
# psql_q echoes the empty string on any failure, so `[ "$x" = "0" ]` is FALSE and
# the check reports a product bug. Probe once; let each check SKIP, not accuse.
DB_REACHABLE=
DB_WHY="no database reachable — set PT_DB_URL, or PT_CP_SSH to a host that can reach it"
db_count() {
  if [ -z "$DB_REACHABLE" ]; then
    if [ -n "$(psql_q 'SELECT 1' 2>/dev/null)" ]; then DB_REACHABLE=yes; else DB_REACHABLE=no; fi
  fi
  [ "$DB_REACHABLE" = yes ] || return 1
  psql_q "$1"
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
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":0,\"ram_mb\":$RAM_MB,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "5. cpu=0 → 400" "code=$code" || nope "5. cpu=0 → 400" "got $code"

# 6. cpu=999 (above zod max=16) → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":999,\"ram_mb\":$RAM_MB,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "6. cpu=999 → 400" "code=$code" || nope "6. cpu=999 → 400" "got $code"

# 7. cpu negative → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":-1,\"ram_mb\":$RAM_MB,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "7. cpu=-1 → 400" "code=$code" || nope "7. cpu=-1 → 400" "got $code"

# 8. ram_mb below schema floor (128) → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":4,\"ram_mb\":64,\"disk_gb\":4}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "8. ram_mb=64 (below floor 128) → 400" "code=$code" || nope "8. ram_mb=64 → 400" "got $code"

# 9. disk_gb above zod max (100) → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":9999}" "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "9. disk_gb=9999 → 400" "code=$code" || nope "9. disk_gb=9999 → 400" "got $code"

# 10. malformed JSON → 400
code=$(http_code -X POST -H "$H" -H "$JSON" -d '{not json at all' "$API/v1/sandboxes")
[ "$code" = "400" ] && ok "10. malformed JSON → 400" "code=$code" || nope "10. malformed JSON → 400" "got $code"

# ════════════════════════════════════════════════════════════════════
# Fixture: one sandbox for the state-machine + interaction tests.
# ════════════════════════════════════════════════════════════════════
hr "fixture: spawn one warm sandbox"
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"persistent\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"$RUN\"}}" \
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
[ -z "$HOST_ID" ] && skip "  host_id resolved" "no host" || echo "  pinned host = $HOST_ID"

# 17. spawn → host.cpu_allocated INCREASES by cpu
if [ -n "$HOST_ID" ]; then
  resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
    -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"cap-$RUN\"}}" \
    "$API/v1/sandboxes")
  SBX_CAP=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
  if [ -n "$SBX_CAP" ]; then
    SBX_TO_DEL+=("$SBX_CAP")
    # AN INVARIANT, NOT A DELTA ACROSS TIME. This used to read cpu_allocated
    # before and after the spawn and require the difference to be the 4 vCPU it
    # asked for. Every other check in this file is creating and deleting on the
    # same host, so a delete landing inside that window subtracts from the same
    # counter: measured here as delta=2, which is +4 for this sandbox and -2 for
    # someone else's teardown, and reported as a capacity bug that did not exist
    # (verified in isolation on us-east: 0 -> 4 -> 0, exactly right).
    #
    # So compare the host's allocation against what its OWN live rows account
    # for. Concurrent churn moves both sides together and the invariant holds.
    after=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id=(SELECT host_id FROM sandboxes WHERE id='$SBX_CAP')")
    sbx_host=$(psql_q "SELECT host_id FROM sandboxes WHERE id='$SBX_CAP'")
    if [ "$sbx_host" = "$HOST_ID" ]; then
      # RUNNING only. cpu_allocated books what is actually occupying cores: a
      # stopped sandbox has given its reservation back and an archived one lives
      # in object storage. Summing every non-deleted row instead compared the
      # booking against the whole history of the host — on production that is
      # allocated=100 against a raw sum of 13616, and this check would have
      # called perfect accounting a 13,000-core leak. Measured on all six
      # production hosts and both development hosts: cpu_allocated equals the
      # running sum EXACTLY, every one.
      raw_sum=$(psql_q "SELECT COALESCE(SUM(cpu),0) FROM sandboxes WHERE host_id='$HOST_ID' AND deleted_at IS NULL AND state='running'")
      mine=$(psql_q "SELECT cpu FROM sandboxes WHERE id='$SBX_CAP'")
      # Overcommit only ever scales the booked figure UP, so allocated must cover
      # the running sum; and this sandbox must be inside that sum.
      if [ "${raw_sum:-0}" -ge "${mine:-4}" ] && [ "${after:-0}" -ge "${raw_sum:-0}" ]; then
        ok "17. spawn bumps host.cpu_allocated" "allocated=$after covers raw sum=$raw_sum (this sbx ${mine} cpu)"
      else
        nope "17. spawn bumps host.cpu_allocated" "allocated=$after raw_sum=$raw_sum mine=$mine (allocated must cover the sum, and the sum must include this sandbox)"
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

# 18. delete → host.cpu_allocated DECREASES back. Use the SANDBOX's actual
#     host (sbx_host from flow 17), not $HOST_ID (fixture's host).
if [ -n "${SBX_CAP:-}" ] && [ -n "${sbx_host:-}" ]; then
  before=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$sbx_host'")
  curl -sS -X DELETE -H "$H" "$API/v1/sandboxes/$SBX_CAP" >/dev/null
  SBX_TO_DEL=("${SBX_TO_DEL[@]/$SBX_CAP}")
  for i in $(seq 1 30); do
    sleep 2
    after=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$sbx_host'")
    [ "$after" -lt "$before" ] && break
  done
  delta=$((before - after))
  if [ "$delta" -ge 4 ]; then
    ok "18. delete drops host.cpu_allocated" "Δ=$delta cpu (${i}s) on $sbx_host"
  else
    nope "18. delete drops host.cpu_allocated" "Δ=$delta (after $((i*2))s) — capacity LEAK"
  fi
fi

# 19. burst 5 spawn + 5 delete → cpu_allocated returns to baseline
if [ -n "$HOST_ID" ]; then
  baseline=$(psql_q "SELECT cpu_allocated FROM hosts WHERE id='$HOST_ID'")
  declare -a burst=()
  for i in 1 2 3 4 5; do
    s=$(curl -sS -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"leak-$RUN-$i\"}}" "$API/v1/sandboxes" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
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
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"raceA-$RUN\"}}" \
  "$API/v1/sandboxes")
RA=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$RA" ]; then
  SBX_TO_DEL+=("$RA")
  declare -a CODES=()
  for i in 1 2 3 4 5; do
    f=$(mktemp); echo "$f" >> /tmp/.race-$RUN.tmp
    ( http_code -X DELETE -H "$H" "$API/v1/sandboxes/$RA" > "$f" ) &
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
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"raceB-$RUN\"}}" \
  "$API/v1/sandboxes")
RB=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$RB" ]; then
  SBX_TO_DEL+=("$RB")
  wait_for_state "$RB" running 60
  for i in 1 2 3 4 5; do
    f=$(mktemp); echo "$f" >> /tmp/.stop-$RUN.tmp
    ( http_code -X POST -H "$H" "$API/v1/sandboxes/$RB/stop" > "$f" ) &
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
  ( curl -sS -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"b20-$RUN-$i\"}}" "$API/v1/sandboxes" > "$f" ) &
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

# ASK THE ENDPOINT, NOT A FLAG. These three exercise the virtio-fs per-sandbox
# share, whose routes are commented out in apps/api/src/api/sandboxes.ts
# ("DISABLED 2026-07-15 ... NOT registered"). This used to be gated on
# flags.shared_volumes_enabled, which is a DIFFERENT feature — JuiceFS shared
# volumes — and when that flag was turned on fleet-wide these three started
# running against a feature that does not exist and reported the region broken.
# A capability check asks the deployment what it actually serves, and starts
# passing by itself the day someone uncomments the routes.
SHARE_PROBE=$(curl -sS -o /dev/null -w '%{http_code}' -H "$H" "$API/v1/sandboxes/$SBX/share/info" 2>/dev/null || echo 000)
if [ "$SHARE_PROBE" = "404" ] || [ "$SHARE_PROBE" = "000" ]; then
  SHARES_ON=0; SHARE_WHY="virtio-fs share routes are not registered in this build (share/info -> $SHARE_PROBE)"
else
  SHARES_ON=1
fi

# 24. share PUT 10 MB to virtio-fs, GET back, bytewise equal
if [ "${SHARES_ON:-0}" = "0" ]; then
  skip "24. share PUT/GET ${SIZE_MB}MB roundtrip" "$SHARE_WHY"
else
dd if=/dev/urandom of=/tmp/share-$RUN.bin bs=1M count=$SIZE_MB 2>/dev/null
orig_hash=$(shasum -a 256 /tmp/share-$RUN.bin | awk '{print $1}')
http_code -X POST -H "$H" --data-binary @/tmp/share-$RUN.bin "$API/v1/sandboxes/$SBX/share/put?path=big-$RUN.bin" > /tmp/scode.tmp
scode=$(cat /tmp/scode.tmp); rm /tmp/scode.tmp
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
code=$(http_code -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=../etc/passwd")
if [ "$code" = "400" ] || [ "$code" = "404" ]; then
  ok "26. share '..' traversal rejected/sanitised" "code=$code"
else
  nope "26. share '..' traversal" "got $code (escaped share root?)"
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
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"net-$RUN\"}}" \
  "$API/v1/sandboxes")
NET_SBX=$(printf '%s' "$resp" | grep -oE 'sbx_[A-Z0-9]+' | head -1)
if [ -n "$NET_SBX" ]; then
  SBX_TO_DEL+=("$NET_SBX")
  wait_for_state "$NET_SBX" running 60
  ip=$(curl -sS -H "$H" "$API/v1/sandboxes/$NET_SBX" | grep -oE '"internal[Ii]p":"[^"]+"|"internal_ip":"[^"]+"' | head -1 | cut -d'"' -f4)
  hid=$(curl -sS -H "$H" "$API/v1/sandboxes/$NET_SBX" | grep -oE '"hostId":"[^"]+"|"host_id":"[^"]+"' | head -1 | cut -d'"' -f4)
  # pick the host ssh alias based on host_id (heuristic via region or just try both)
  for H_TRY in pt-h1 pt-h2; do
    found=$(ssh "$H_TRY" "sudo ip -br addr | grep -c '$ip' 2>/dev/null" 2>/dev/null || echo 0)
    [ "$found" -gt 0 ] && break
  done
  # actually the IP lives inside the guest; on host the TAP exists. Check tuntap.
  tap_count_before=$(ssh "$H_TRY" "sudo ip tuntap show 2>/dev/null | grep -c 'pt-'" 2>/dev/null || echo 0)
  echo "  baseline tuntap on $H_TRY: $tap_count_before  guest_ip=$ip"
  curl -sS -X DELETE -H "$H" "$API/v1/sandboxes/$NET_SBX" >/dev/null
  SBX_TO_DEL=("${SBX_TO_DEL[@]/$NET_SBX}")
  sleep 5
  tap_count_after=$(ssh "$H_TRY" "sudo ip tuntap show 2>/dev/null | grep -c 'pt-'" 2>/dev/null || echo 0)
  if [ "$tap_count_after" -le "$tap_count_before" ]; then
    ok "28. delete → TAP count not growing" "before=$tap_count_before after=$tap_count_after"
  else
    nope "28. delete → TAP count not growing" "before=$tap_count_before after=$tap_count_after (TAP LEAK)"
  fi
fi

# 29. internal IPs unique PER HOST (cross-host duplicates OK — each host
#     has its own bridge / L2 segment, so 10.42.x.y on host A != on host B).
if dup_per_host=$(db_count "SELECT count(*) FROM (SELECT host_id, internal_ip, count(*) c FROM sandboxes WHERE state='running' AND deleted_at IS NULL AND internal_ip IS NOT NULL GROUP BY host_id, internal_ip HAVING count(*) > 1) t"); then
  if [ "$dup_per_host" = "0" ]; then
    ok "29. internal IPs unique per host" "0 duplicates"
  else
    nope "29. internal IPs unique per host" "$dup_per_host (host,ip) duplicates — IP REUSE BUG"
  fi
else
  skip "29. internal IPs unique per host" "$DB_WHY"
fi

# ════════════════════════════════════════════════════════════════════
# H. DATABASE INTEGRITY (4) — invariants the reconciler should enforce
# ════════════════════════════════════════════════════════════════════
hr "H. database integrity"

# 30. no host_commands with sandbox_id pointing to a non-existent sandbox
if ghosts=$(db_count "SELECT count(*) FROM host_commands c WHERE c.sandbox_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = c.sandbox_id)"); then
  [ "$ghosts" = "0" ] && ok "30. no ghost host_commands" "count=0" || nope "30. no ghost host_commands" "$ghosts ghosts (reconciler should sweep)"
else skip "30. no ghost host_commands" "$DB_WHY"; fi

# 31. no volumes stuck in 'pending' older than 10 min
if stuck_vols=$(db_count "SELECT count(*) FROM volumes WHERE state='pending' AND created_at < now() - interval '10 minutes'"); then
  [ "$stuck_vols" = "0" ] && ok "31. no orphan pending volumes" "count=0" || nope "31. no orphan pending volumes" "$stuck_vols stuck"
else skip "31. no orphan pending volumes" "$DB_WHY"; fi

# 32. no in_progress host_commands older than 2 * max(visibility_timeout_s)
if stuck_cmd=$(db_count "SELECT count(*) FROM host_commands WHERE status='in_progress' AND COALESCE(picked_at, created_at) < now() - interval '1 hour'"); then
  [ "$stuck_cmd" = "0" ] && ok "32. no host_commands stuck >1h in_progress" "count=0" || nope "32. host_commands stuck >1h" "$stuck_cmd stuck"
else skip "32. no host_commands stuck >1h in_progress" "$DB_WHY"; fi

# 33. host cpu_allocated should NOT exceed cpu_total * 25 (overcommit max)
if bad_hosts=$(db_count "SELECT count(*) FROM hosts WHERE cpu_allocated > cpu_total * 25 AND state='ready'"); then
  [ "$bad_hosts" = "0" ] && ok "33. no hosts with crazy cpu_allocated" "count=0" || nope "33. hosts with insane allocation" "$bad_hosts hosts"
else skip "33. no hosts with crazy cpu_allocated" "$DB_WHY"; fi

# ════════════════════════════════════════════════════════════════════
# I. DATA PERSISTENCE (3) — across snapshot/pause/stop+start
# ════════════════════════════════════════════════════════════════════
hr "I. data persistence"
wait_for_state "$SBX" running 60 || true

# 34. snapshot → modify file → restore → file at snapshot version
MARKER_A="marker-A-${RUN}-snap"; MARKER_B="marker-B-${RUN}-after"
# /root, not /tmp: the guest's /tmp is a tmpfs (pt-init), and a disk snapshot
# cannot revert what was never on the disk. The old path made this check and
# the fork-isolation one below unpassable on every deployment.
http_code -X PUT -H "$H" --data-binary "$MARKER_A" "$API/v1/sandboxes/$SBX/files?path=/root/persist-$RUN.txt" >/dev/null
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
  http_code -X PUT -H "$H" --data-binary "$MARKER_B" "$API/v1/sandboxes/$SBX/files?path=/root/persist-$RUN.txt" >/dev/null
  # restore brings the snapshot's FS back
  http_code -X POST -H "$H" -H "$JSON" -d "{\"snapshot_id\":\"$SNAP\"}" "$API/v1/sandboxes/$SBX/restore" >/dev/null
  # 8 GiB CH --restore (memory image read + reload) clocks 30-60 s on a
  # quiet host but can stretch to 5+ min when the host is also serving
  # warm-pool template refills + concurrent restoreClones. Tied to the
  # hostCommandPolicy visibility_timeout for sandbox.restore (900 s);
  # picking 600 s here keeps the test within the host's max-attempt
  # window while covering observed worst-case durations.
  wait_for_state "$SBX" running 600 || true
  back=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX/files?path=/root/persist-$RUN.txt" 2>/dev/null)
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
# NOT /tmp: pt-init mounts a tmpfs there in every Platinum guest, so a
# snapshot — which is a DISK snapshot — cannot contain it and a fork cannot
# inherit it. Written to /root, which is on the rootfs the snapshot captures.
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
#     NO pre-kill. It used to run `pkill -f e2e-http`, which matched THIS
#     command line too — the shell killed its own process group and the exec
#     came back as a timeout with nothing started, reading as a broken preview.
#     Bracketing the pattern does not save it either: any pattern that matches
#     the server matches the shell that contains the server's command. The
#     sandbox is fresh, so there is nothing to kill.
#
#     A STRING cmd, not an argv array, and the server's stdio goes to a file.
#     With an argv array the exec waits on the backgrounded server and times out
#     without ever confirming it — which reads as a broken preview when the
#     preview is fine. Verified both ways on us-east before choosing this one.
#     The server is whatever the guest has: busybox on the minimal images,
#     python3 on the fuller ones. Hardcoding busybox made this check report a
#     broken preview on any template without it — the URL was fine and nothing
#     was listening behind it.
sleep 1
ex=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d '{"cmd":"if command -v busybox >/dev/null 2>&1; then setsid busybox httpd -p 9991 -f -h /tmp </dev/null >/tmp/pt-preview.log 2>&1 & elif command -v python3 >/dev/null 2>&1; then cd /tmp && setsid python3 -m http.server 9991 </dev/null >/tmp/pt-preview.log 2>&1 & else echo NO_SERVER; exit 0; fi; sleep 1; echo READY","timeout_ms":20000}' \
  "$API/v1/sandboxes/$SBX/exec")
sleep 1
exp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"port":9991}' "$API/v1/sandboxes/$SBX/expose")
URL=$(printf '%s' "$exp" | grep -oE '"url":"[^"]+"' | cut -d'"' -f4)
if [ -n "$URL" ]; then
  # Make a guest file the http server will serve
  http_code -X PUT -H "$H" --data-binary "hello-from-exposed" "$API/v1/sandboxes/$SBX/files?path=/tmp/index.html" >/dev/null
  # The minted URL carries its auth token in the query string. Appending the
  # path to it directly ("$URL/index.html") puts the path INSIDE the token —
  # the edge rejects the token and answers its own 404, which reads as a broken
  # preview when the preview is fine. Splice the path in before the query.
  base=${URL%%\?*}
  if [ "$base" = "$URL" ]; then hit="${base%/}/index.html"; else hit="${base%/}/index.html?${URL#*\?}"; fi
  # Hit it externally
  sleep 1
  ext=$(curl -sSk --max-time 10 "$hit")
  if [ "$ext" = "hello-from-exposed" ]; then
    ok "41. exposed URL externally reachable" "got expected body"
  elif printf '%s' "$ext" | grep -q "hello-from-exposed"; then
    ok "41. exposed URL externally reachable" "body contains marker"
  else
    nope "41. exposed URL externally reachable" "hit=$hit got=$(echo $ext | head -c80)"
  fi
else
  skip "41. exposed URL externally reachable" "no URL minted"
fi

# 42. warm-pool claim race — 5 concurrent spawns must yield 5 DISTINCT sandboxes
declare -a CLAIM_FILES=()
for i in 1 2 3 4 5; do
  f=$(mktemp); CLAIM_FILES+=("$f")
  ( curl -sS -X POST -H "$H" -H "$JSON" -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":{\"e2e\":\"claim-$RUN-$i\"}}" "$API/v1/sandboxes" > "$f" ) &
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
if [ "${SHARES_ON:-0}" = "0" ]; then
  skip "43. share host->guest visibility (virtio-fs)" "$SHARE_WHY"
else
SH_KEY="visible-from-guest-$RUN"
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
if [ "${SHARES_ON:-0}" = "0" ]; then
  skip "44. share guest->host visibility (virtio-fs)" "$SHARE_WHY"
else
GUEST_KEY="written-by-guest-$RUN"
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
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":4,\"ram_mb\":$RAM_MB,\"disk_gb\":4,\"metadata\":$META}" \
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

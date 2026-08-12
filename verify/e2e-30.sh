#!/usr/bin/env bash
# 30 end-to-end flows against the live control plane.
#
# Covers: auth + sandbox create paths + lifecycle + interactions +
# snapshots/archive + volumes + concurrent burst.
#
# Required env:
#   PT_API_URL    — defaults to https://api.platinum.dev
#   PT_ADMIN_TOK or PT_TOKEN — bearer ADMIN_TOKEN; used for the bulk of flows
#
# Optional:
#   PT_TEMPLATE   — explicit ready template name (otherwise discovered live)
#   PT_SMALL_TPL  — explicit small template name (otherwise PT_TEMPLATE)
#
# Each flow prints ✓ or ✗ + duration. Final summary table at bottom.
# Exit 0 if all pass, 1 if any failed.

set -uo pipefail

API="${PT_API_URL:-https://api.platinum.dev}"
TOK="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
[ -n "$TOK" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN to the lane ADMIN_TOKEN" >&2; exit 2; }
H="Authorization: Bearer $TOK"
JSON="Content-Type: application/json"
RUN="e2e30-$(date +%s)-$$"

# A production-parallel cell is not required to carry prod's historical
# template names. Resolve an actually-ready template and its minimum resource
# shape from the lane rather than turning a missing fixture into 20+ cascading
# "no such route" failures on an empty sandbox id.
TEMPLATES=$(curl -fsSL -H "$H" "$API/v1/templates") || {
  echo "cannot list ready templates from $API" >&2
  exit 2
}
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template on $API (set PT_TEMPLATE explicitly)" >&2; exit 2; }
SMALL_TPL="${PT_SMALL_TPL:-$TPL}"

template_field() {
  local name="$1" field="$2" fallback="$3"
  printf '%s' "$TEMPLATES" | jq -r --arg name "$name" --arg field "$field" --argjson fallback "$fallback" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }

TPL_CPU=$(at_least 4 "$(template_field "$TPL" defaultCpu 1)")
TPL_RAM=$(at_least 8192 "$(template_field "$TPL" defaultRamMb 1024)")
TPL_DISK=$(at_least 4 "$(template_field "$TPL" defaultDiskGb 5)")
SMALL_CPU=$(at_least 1 "$(template_field "$SMALL_TPL" defaultCpu 1)")
SMALL_RAM=$(at_least 256 "$(template_field "$SMALL_TPL" defaultRamMb 1024)")
SMALL_DISK=$(at_least 2 "$(template_field "$SMALL_TPL" defaultDiskGb 5)")

# Volumes are an explicit feature flag and disappear as an honest 404 while
# disabled. Probe once so the smoke corpus records those flows as unsupported,
# not as platform failures.
VOLUMES_ENABLED=true
[ "$(curl -sS -o /dev/null -w '%{http_code}' -H "$H" "$API/v1/volumes")" = 404 ] && VOLUMES_ENABLED=false

# ── helpers ───────────────────────────────────────────────────────────
PASS=0; FAIL=0; SKIPPED=0; declare -a FAILS=(); declare -a FLOWS=()
ok()    { PASS=$((PASS+1));    FLOWS+=("PASS|$1|${2:-}");      printf "  \033[32m✓\033[0m %-50s  %s\n" "$1" "${2:-}"; }
nope()  { FAIL=$((FAIL+1));    FLOWS+=("FAIL|$1|${2:-}");      FAILS+=("$1: ${2:-}"); printf "  \033[31m✗\033[0m %-50s  %s\n" "$1" "${2:-}"; }
skip()  { SKIPPED=$((SKIPPED+1)); FLOWS+=("SKIP|$1|${2:-}");   printf "  \033[33m~\033[0m %-50s  %s\n" "$1" "${2:-}"; }
hr()    { printf "\n\033[1m── %s ──\033[0m\n" "$1"; }
clock() { date +%s%N | cut -b1-13; }

declare -a SBX_TO_DEL=()
declare -a VOL_TO_DEL=()
declare -a USR_TO_DEL=()
cleanup() {
  echo
  hr "cleanup"
  # Cleanup must never be able to wedge the lane or the runner. Delete the
  # unique non-empty ids concurrently with a hard client deadline; the API
  # makes deletion final in the database before returning, so no serial wait is
  # required here.
  local -a pids=()
  local s v
  while IFS= read -r s; do
    [ -n "$s" ] || continue
    (curl --max-time 15 -fsSL -X DELETE -H "$H" "$API/v1/sandboxes/$s" >/dev/null 2>&1 && echo "  rm sbx $s") &
    pids+=("$!")
  done < <(printf '%s\n' "${SBX_TO_DEL[@]}" | sed '/^$/d' | sort -u)
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    (curl --max-time 15 -fsSL -X DELETE -H "$H" "$API/v1/volumes/$v" >/dev/null 2>&1 && echo "  rm vol $v") &
    pids+=("$!")
  done < <(printf '%s\n' "${VOL_TO_DEL[@]}" | sed '/^$/d' | sort -u)
  for s in "${pids[@]}"; do wait "$s" || true; done
}
trap cleanup EXIT

# Wait until sandbox reaches a given state (or timeout).
wait_for_state() {
  local sbx="$1" want="$2" timeout="${3:-30}"
  local t0; t0=$(date +%s)
  while true; do
    local st
    st=$(curl -fsSL -H "$H" "$API/v1/sandboxes/$sbx" 2>/dev/null | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
    [ "$st" = "$want" ] && return 0
    [ "$st" = "failed-start" ] && [ "$want" != "failed-start" ] && { echo "  ↳ failed-start while waiting for $want"; return 1; }
    local now; now=$(date +%s)
    [ $((now - t0)) -ge "$timeout" ] && { echo "  ↳ timeout ($timeout s); current=$st"; return 1; }
    sleep 0.5
  done
}

extract_id() { grep -oE "${1}_[A-Z0-9]+" | head -1; }
http_code() { curl -sSL -o /dev/null -w '%{http_code}' "$@"; }

# ════════════════════════════════════════════════════════════════════
# A. AUTH (3)
# ════════════════════════════════════════════════════════════════════
hr "A. auth"

# Detect signup availability from the full config contract. `signupMode=open`
# can still have a domain allowlist, and some cells deliberately omit the
# Better Auth signup route entirely.
AUTH_CONFIG=$(curl -sS "$API/v1/auth/config")
SIGNUP_MODE=$(printf '%s' "$AUTH_CONFIG" | jq -r '.signupMode // "unknown"')
SIGNUPS_OPEN="false"
[ "$(printf '%s' "$AUTH_CONFIG" | jq -r '.signupsOpen // false')" = true ] && SIGNUPS_OPEN="true"

# 1. signup → user account
t=$(clock); EMAIL="e2e-${RUN}@aec.test"; PW="ZxK9$(date +%s)QQqq"
if [ "$SIGNUPS_OPEN" = "true" ]; then
  resp=$(curl -sS -X POST -H "$JSON" -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\",\"name\":\"E2E Bot\"}" "$API/v1/auth/signup")
  USR_ID=$(printf '%s' "$resp" | extract_id user)
  if [ -n "$USR_ID" ]; then
    USR_TO_DEL+=("$USR_ID")
    ok "1. signup creates user"          "${USR_ID}  $(($(clock)-t))ms"
  else
    nope "1. signup creates user"        "no user_id in resp: $resp"
  fi
else
  skip "1. signup creates user"          "signups disabled (mode=$SIGNUP_MODE)"
fi

# 2. login → session cookie
t=$(clock)
if [ "$SIGNUPS_OPEN" = "true" ] && [ -n "${USR_ID:-}" ]; then
  login=$(curl -sS -i -X POST -H "$JSON" -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" "$API/v1/auth/login")
  if echo "$login" | grep -qi '^Set-Cookie: pt_session='; then
    SESSION=$(echo "$login" | grep -i '^Set-Cookie: pt_session=' | head -1 | sed 's/.*pt_session=\([^;]*\).*/\1/')
    ok "2. login returns session cookie" "len=${#SESSION}  $(($(clock)-t))ms"
  else
    nope "2. login returns session cookie" "no Set-Cookie"
  fi
else
  skip "2. login returns session cookie" "no fresh user (signups disabled)"
fi

# 3. api key mint + use to read /me. Requires a session (auth.userId);
#    ADMIN_TOKEN by itself has no user. If we have a SESSION cookie from
#    flow 2, use it; else skip.
t=$(clock)
if [ -n "${SESSION:-}" ]; then
  key_resp=$(curl -sS -X POST -H "Cookie: pt_session=$SESSION" -H "$JSON" -d '{"name":"e2e-30 key","scopes":["*"]}' "$API/v1/api-keys")
  KEY=$(printf '%s' "$key_resp" | grep -oE '"token":"[^"]+"' | head -1 | cut -d'"' -f4)
  KEY_ID=$(printf '%s' "$key_resp" | extract_id key)
  if [ -n "$KEY" ]; then
    me=$(curl -sS -H "Authorization: Bearer $KEY" "$API/v1/me" || true)
    if printf '%s' "$me" | grep -q '"orgId"\|"org_id"'; then
      ok "3. api key mint + /me reads it"  "key=${KEY:0:20}…  $(($(clock)-t))ms"
    else
      nope "3. api key mint + /me reads it" "/me did not return org: $me"
    fi
    [ -n "$KEY_ID" ] && curl -sS -X DELETE -H "Cookie: pt_session=$SESSION" "$API/v1/api-keys/$KEY_ID" >/dev/null
  else
    nope "3. api key mint + /me reads it" "$key_resp"
  fi
else
  skip "3. api key mint + /me reads it"   "no user session (signups disabled)"
fi

# ════════════════════════════════════════════════════════════════════
# B. SANDBOX CREATE (5)
# ════════════════════════════════════════════════════════════════════
hr "B. sandbox create"

# 4. primary ready-template spawn at the requested benchmark shape
t=$(clock)
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK}" \
  "$API/v1/sandboxes")
SBX_WARM=$(printf '%s' "$resp" | extract_id sbx)
WARM_FLAG=$(printf '%s' "$resp" | grep -oE '"warm":true' || true)
if [ -n "$SBX_WARM" ]; then
  SBX_TO_DEL+=("$SBX_WARM")
  if [ -n "$WARM_FLAG" ]; then
    ok "4. warm spawn ($TPL)"           "$SBX_WARM warm  $(($(clock)-t))ms"
  else
    ok "4. warm spawn ($TPL)"           "$SBX_WARM cold-via-restore  $(($(clock)-t))ms"
  fi
else
  nope "4. warm spawn ($TPL)"           "$resp"
fi

# 5. cold-boot spawn — small template, NOT in warm pool config (or unique spec to skip warm)
t=$(clock)
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$SMALL_TPL\",\"type\":\"ephemeral\",\"cpu\":$SMALL_CPU,\"ram_mb\":$SMALL_RAM,\"disk_gb\":$SMALL_DISK,\"metadata\":{\"e2e\":\"cold-$RUN\"}}" \
  "$API/v1/sandboxes")
SBX_COLD=$(printf '%s' "$resp" | extract_id sbx)
if [ -n "$SBX_COLD" ]; then
  SBX_TO_DEL+=("$SBX_COLD")
  via=$(printf '%s' "$resp" | grep -oE '"via":"[^"]+"|"warm":true' | head -1)
  ok "5. cold-boot spawn ($SMALL_TPL)"  "$SBX_COLD $via  $(($(clock)-t))ms"
else
  nope "5. cold-boot spawn ($SMALL_TPL)" "$resp"
fi

# 6. spawn with volume cold-attach. Create vol first (no sandbox so it lands anywhere),
#    then spawn pinned to that vol via volume_ids.
t=$(clock)
if [ "$VOLUMES_ENABLED" != true ]; then
  skip "6. spawn with volume cold-attach" "volumes disabled on lane"
elif vol_resp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"size_gb":1}' "$API/v1/volumes") && \
     VID_PRE=$(printf '%s' "$vol_resp" | extract_id vol) && [ -n "$VID_PRE" ]; then
  VOL_TO_DEL+=("$VID_PRE")
  resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
    -d "{\"template\":\"$SMALL_TPL\",\"type\":\"ephemeral\",\"cpu\":$SMALL_CPU,\"ram_mb\":$SMALL_RAM,\"disk_gb\":$SMALL_DISK,\"volume_ids\":[\"$VID_PRE\"]}" \
    "$API/v1/sandboxes")
  SBX_VOL=$(printf '%s' "$resp" | extract_id sbx)
  if [ -n "$SBX_VOL" ]; then
    SBX_TO_DEL+=("$SBX_VOL")
    ok "6. spawn with volume cold-attach" "$SBX_VOL vol=$VID_PRE  $(($(clock)-t))ms"
  else
    nope "6. spawn with volume cold-attach" "$resp"
  fi
else
  nope "6. spawn with volume cold-attach" "volume create failed: $vol_resp"
fi

# 7. spawn invalid template → 404
t=$(clock)
code=$(http_code -X POST -H "$H" -H "$JSON" \
  -d '{"template":"this-template-does-not-exist-z9","type":"ephemeral","cpu":1,"ram_mb":256,"disk_gb":2}' \
  "$API/v1/sandboxes")
if [ "$code" = "404" ]; then
  ok "7. spawn invalid template → 404"  "$(($(clock)-t))ms"
else
  nope "7. spawn invalid template → 404" "got $code"
fi

# 8. spawn invalid region → clean client error
t=$(clock)
code=$(http_code -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"region\":\"nowhere-region-z9\"}" \
  "$API/v1/sandboxes")
if [ "$code" = "400" ]; then
  ok "8. spawn invalid region → 400"    "$(($(clock)-t))ms"
else
  nope "8. spawn invalid region → 400"  "got $code"
fi

# Wait for SBX_WARM to be running before doing interaction flows
wait_for_state "$SBX_WARM" running 60 && echo "  ↳ $SBX_WARM running" || { echo "  ↳ $SBX_WARM never ran — interaction flows may fail"; }

# ════════════════════════════════════════════════════════════════════
# C. SANDBOX READ (3)
# ════════════════════════════════════════════════════════════════════
hr "C. sandbox read"

# 9. list paginated
t=$(clock)
resp=$(curl -sS -H "$H" "$API/v1/sandboxes?paginated=true&limit=5")
if printf '%s' "$resp" | grep -q '"total":' && printf '%s' "$resp" | grep -q '"has_more":'; then
  ok "9. list paginated"                "limit=5  $(($(clock)-t))ms"
else
  nope "9. list paginated"              "$resp"
fi

# 10. get by id
t=$(clock)
resp=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_WARM")
if printf '%s' "$resp" | grep -q "\"id\":\"$SBX_WARM\""; then
  ok "10. get sandbox by id"            "$(($(clock)-t))ms"
else
  nope "10. get sandbox by id"          "$resp"
fi

# 11. list with state filter — admin token without active org sees own org
#     only; use org_id=* to see across orgs (where running pool VMs live).
t=$(clock)
resp=$(curl -sS -H "$H" "$API/v1/sandboxes?state=running&limit=5&org_id=*")
n=$(printf '%s' "$resp" | grep -oc '"state":"running"')
if [ "$n" -ge 1 ]; then
  ok "11. list state=running (cross-org)" "n=$n  $(($(clock)-t))ms"
else
  nope "11. list state=running (cross-org)" "no running rows in: $resp"
fi

# ════════════════════════════════════════════════════════════════════
# D. INTERACTIONS (6) — on SBX_WARM
# ════════════════════════════════════════════════════════════════════
hr "D. interactions (on $SBX_WARM)"

# 12. exec command
t=$(clock)
exec_resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d '{"cmd":["sh","-c","echo hello-e2e && hostname"],"timeout_ms":5000}' \
  "$API/v1/sandboxes/$SBX_WARM/exec")
if printf '%s' "$exec_resp" | grep -q 'hello-e2e'; then
  ok "12. exec command"                 "$(($(clock)-t))ms"
else
  nope "12. exec command"               "$exec_resp"
fi

# 13. run-code using the portable shell contract. Python is template-specific;
# a discovered minimal Debian template is allowed not to carry it.
t=$(clock)
rc_resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d '{"code":"printf 4","lang":"sh"}' "$API/v1/sandboxes/$SBX_WARM/run-code")
if printf '%s' "$rc_resp" | grep -q '"4"\|^4$\|"stdout":"4'; then
  ok "13. run-code shell"               "$(($(clock)-t))ms"
else
  nope "13. run-code shell"             "$rc_resp"
fi

# 14. files: PUT write → GET read → list → DELETE
t=$(clock)
FPATH="/tmp/e2e30-${RUN}.txt"
CONTENT="content-${RUN}"
wcode=$(http_code -X PUT -H "$H" --data-binary "$CONTENT" "$API/v1/sandboxes/$SBX_WARM/files?path=$FPATH")
rcontent=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_WARM/files?path=$FPATH" 2>/dev/null)
lresp=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_WARM/files/list?path=/tmp" 2>/dev/null)
dcode=$(http_code -X DELETE -H "$H" "$API/v1/sandboxes/$SBX_WARM/files?path=$FPATH")
if [ "$wcode" = "200" ] && [ "$rcontent" = "$CONTENT" ] && \
   printf '%s' "$lresp" | grep -q "e2e30-${RUN}" && [ "$dcode" = "200" ]; then
  ok "14. files write/read/list/delete" "$(($(clock)-t))ms"
else
  nope "14. files write/read/list/delete" "w=$wcode r='$(echo $rcontent | head -c30)' d=$dcode"
fi

# 15. share put → get → list (virtio-fs)
t=$(clock)
SH_CONTENT="share-content-${RUN}"
pcode=$(http_code -X POST -H "$H" --data-binary "$SH_CONTENT" "$API/v1/sandboxes/$SBX_WARM/share/put?path=hello-$RUN.txt")
if [ "$pcode" = "404" ]; then
  skip "15. share put/get/list (virtio-fs)" "share feature disabled"
else
  gresp=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_WARM/share/get?path=hello-$RUN.txt" 2>/dev/null)
  lresp=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_WARM/share/list?path=" 2>/dev/null)
fi
if [ "$pcode" = "200" ] && [ "${gresp:-}" = "$SH_CONTENT" ] && printf '%s' "${lresp:-}" | grep -q "hello-$RUN"; then
  ok "15. share put/get/list (virtio-fs)" "$(($(clock)-t))ms"
elif [ "$pcode" != "404" ]; then
  nope "15. share put/get/list (virtio-fs)" "p=$pcode g='$(echo $gresp | head -c30)'"
fi

# 16. ssh key inject + verify via exec
t=$(clock)
PUBKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA${RUN}e2etest e2e@aec.test"
skcode=$(http_code -X POST -H "$H" -H "$JSON" -d "{\"keys\":[\"$PUBKEY\"]}" "$API/v1/sandboxes/$SBX_WARM/ssh-keys")
sleep 1
verify=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d '{"cmd":["cat","/root/.ssh/authorized_keys"],"timeout_ms":5000}' \
  "$API/v1/sandboxes/$SBX_WARM/exec")
if [ "$skcode" = "200" ] && printf '%s' "$verify" | grep -q "$RUN"; then
  ok "16. ssh key inject + verify"      "$(($(clock)-t))ms"
else
  nope "16. ssh key inject + verify"    "sk=$skcode verify=$(echo $verify | head -c100)"
fi

# 17. expose port + reach via public URL (sanity — just check the URL is minted)
t=$(clock)
exresp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"port":8000}' "$API/v1/sandboxes/$SBX_WARM/expose")
URL=$(printf '%s' "$exresp" | grep -oE '"url":"https?://[^"]+"' | cut -d'"' -f4)
if [ -n "$URL" ]; then
  ok "17. expose port → URL minted"     "$URL  $(($(clock)-t))ms"
else
  nope "17. expose port → URL minted"   "$exresp"
fi

# ════════════════════════════════════════════════════════════════════
# E. LIFECYCLE (5) — use SBX_COLD if running, else SBX_WARM
# ════════════════════════════════════════════════════════════════════
hr "E. lifecycle"

# Pick a sacrificial sandbox for lifecycle: spawn a small one.
t=$(clock)
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$SMALL_TPL\",\"type\":\"persistent\",\"cpu\":$SMALL_CPU,\"ram_mb\":$SMALL_RAM,\"disk_gb\":$SMALL_DISK,\"metadata\":{\"e2e\":\"life-$RUN\"}}" \
  "$API/v1/sandboxes")
SBX_LIFE=$(printf '%s' "$resp" | extract_id sbx)
if [ -n "$SBX_LIFE" ]; then
  SBX_TO_DEL+=("$SBX_LIFE")
  wait_for_state "$SBX_LIFE" running 60 && ok "  fixture: lifecycle sbx running" "$SBX_LIFE  $(($(clock)-t))ms" || nope "  fixture: lifecycle sbx running" "stuck"
else
  nope "  fixture: lifecycle sbx running" "spawn failed: $resp"
fi

# 18. stop running → stopped
t=$(clock)
stop_resp=$(curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX_LIFE/stop")
# A stop includes the remote durability snapshot. With new rootfs/memory
# chunks, the live host has measured ~44s before command completion; later
# deduplicated runs are sub-second. A 30s client assumption therefore flakes on
# legitimate first-write work. Bound the real operation at 120s instead.
if wait_for_state "$SBX_LIFE" stopped 120; then
  ok "18. stop → stopped"               "$(($(clock)-t))ms"
else
  nope "18. stop → stopped"             "$stop_resp"
fi

# 19. start stopped → running
t=$(clock)
start_resp=$(curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX_LIFE/start")
if wait_for_state "$SBX_LIFE" running 60; then
  ok "19. start → running"              "$(($(clock)-t))ms"
else
  nope "19. start → running"            "$start_resp"
fi

# 20. pause → resume
t=$(clock)
pause_resp=$(curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX_LIFE/pause")
if wait_for_state "$SBX_LIFE" stopped 120; then
  paused_state=stopped
  resume_resp=$(curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX_LIFE/resume")
else
  paused_state=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_LIFE" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  resume_resp="pause did not reach stopped: $pause_resp"
fi
if [ "$paused_state" = stopped ] && wait_for_state "$SBX_LIFE" running 60; then
  ok "20. pause/resume cycle"           "paused=$paused_state  $(($(clock)-t))ms"
else
  nope "20. pause/resume cycle"         "paused=$paused_state resume=$resume_resp"
fi

# 21. fork running → new sandbox
t=$(clock)
fork_resp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{}' "$API/v1/sandboxes/$SBX_LIFE/fork")
SBX_FORK=$(printf '%s' "$fork_resp" | extract_id sbx)
if [ -n "$SBX_FORK" ] && [ "$SBX_FORK" != "$SBX_LIFE" ]; then
  SBX_TO_DEL+=("$SBX_FORK")
  ok "21. fork → new sandbox"           "$SBX_FORK  $(($(clock)-t))ms"
else
  nope "21. fork → new sandbox"         "$fork_resp"
fi

# 22. delete sandbox → state=deleted
t=$(clock)
dcode=$(http_code -X DELETE -H "$H" "$API/v1/sandboxes/$SBX_LIFE")
sleep 1
final=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_LIFE" | head -c 200)
if [ "$dcode" = "200" ] || [ "$dcode" = "204" ]; then
  # remove from cleanup list — already deleted
  SBX_TO_DEL=("${SBX_TO_DEL[@]/$SBX_LIFE}")
  ok "22. delete sandbox"               "code=$dcode  $(($(clock)-t))ms"
else
  nope "22. delete sandbox"             "code=$dcode resp=$final"
fi

# ════════════════════════════════════════════════════════════════════
# F. SNAPSHOTS + ARCHIVE (3)
# ════════════════════════════════════════════════════════════════════
hr "F. snapshots + archive"

# 23. snapshot → restore from snapshot
t=$(clock)
snap_resp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{}' "$API/v1/sandboxes/$SBX_WARM/snapshot")
SNAP_ID=$(printf '%s' "$snap_resp" | extract_id snap)
if [ -n "$SNAP_ID" ]; then
  # wait for snapshot completion
  for i in $(seq 1 30); do
    snap_st=$(curl -sS -H "$H" "$API/v1/sandboxes/$SBX_WARM/snapshots" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
    [ "$snap_st" = "ready" ] && break
    sleep 1
  done
  # restore creates a NEW sandbox typically, OR restores in-place. Either way the call should 200.
  restore_file=$(mktemp)
  rcode=$(curl --max-time 30 -sS -o "$restore_file" -w '%{http_code}' -X POST -H "$H" -H "$JSON" \
    -d "{\"snapshot_id\":\"$SNAP_ID\"}" "$API/v1/sandboxes/$SBX_WARM/restore")
  restore_resp=$(<"$restore_file")
  unlink "$restore_file"
  if [ "$rcode" = "200" ] || [ "$rcode" = "201" ] || [ "$rcode" = "202" ]; then
    ok "23. snapshot + restore"         "snap=$SNAP_ID code=$rcode  $(($(clock)-t))ms"
  else
    nope "23. snapshot + restore"       "snap=$SNAP_ID restore code=$rcode resp=$restore_resp"
  fi
else
  nope "23. snapshot + restore"         "$snap_resp"
fi

# 24. archive → state=archived
t=$(clock)
# need a separate sandbox; archive consumes the source
resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$SMALL_TPL\",\"type\":\"persistent\",\"cpu\":$SMALL_CPU,\"ram_mb\":$SMALL_RAM,\"disk_gb\":$SMALL_DISK,\"metadata\":{\"e2e\":\"arch-$RUN\"}}" \
  "$API/v1/sandboxes")
SBX_ARCH=$(printf '%s' "$resp" | extract_id sbx)
if [ -n "$SBX_ARCH" ]; then
  SBX_TO_DEL+=("$SBX_ARCH")
  wait_for_state "$SBX_ARCH" running 60
  curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX_ARCH/stop" >/dev/null
  wait_for_state "$SBX_ARCH" stopped 120
  archive_file=$(mktemp)
  acode=$(curl --max-time 30 -sS -o "$archive_file" -w '%{http_code}' -X POST -H "$H" "$API/v1/sandboxes/$SBX_ARCH/archive")
  archive_resp=$(<"$archive_file")
  unlink "$archive_file"
  # wait for archived state (S3 upload can take a bit)
  if wait_for_state "$SBX_ARCH" archived 120; then
    ok "24. archive → archived"         "$SBX_ARCH  $(($(clock)-t))ms"
  else
    nope "24. archive → archived"       "$SBX_ARCH code=$acode resp=$archive_resp"
  fi
else
  nope "24. archive → archived"         "$resp"
fi

# 25. unarchive → running. There's no /unarchive endpoint; POST /:id/start
#     on an archived sandbox implicitly unarchives then starts.
t=$(clock)
if [ -n "${SBX_ARCH:-}" ]; then
  ua_resp=$(curl -sS -X POST -H "$H" "$API/v1/sandboxes/$SBX_ARCH/start")
  if wait_for_state "$SBX_ARCH" running 180; then
    ok "25. unarchive → running (via /start)" "$SBX_ARCH  $(($(clock)-t))ms"
  else
    nope "25. unarchive → running (via /start)" "$ua_resp"
  fi
else
  skip "25. unarchive → running (via /start)" "no archived sandbox"
fi

# ════════════════════════════════════════════════════════════════════
# G. VOLUMES (4)
# ════════════════════════════════════════════════════════════════════
hr "G. volumes"

# 26. create-only volume → available
t=$(clock)
if [ "$VOLUMES_ENABLED" != true ]; then
  skip "26. create volume (no sandbox)" "volumes disabled on lane"
elif resp=$(curl -sS -X POST -H "$H" -H "$JSON" -d '{"size_gb":1}' "$API/v1/volumes") && \
     VID1=$(printf '%s' "$resp" | extract_id vol) && \
     state=$(printf '%s' "$resp" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4) && \
     [ -n "$VID1" ] && [ "$state" = "available" ]; then
  VOL_TO_DEL+=("$VID1")
  ok "26. create volume (no sandbox)"   "$VID1 state=$state  $(($(clock)-t))ms"
else
  nope "26. create volume (no sandbox)" "$resp"
fi

# 27. create + auto-attach in one call. Spawn a dedicated fresh sandbox
#     so we don't race with SBX_WARM's state. Use sandbox_id to pin host.
t=$(clock)
if [ "$VOLUMES_ENABLED" != true ]; then
  skip "27. create + auto-attach" "volumes disabled on lane"
elif spawn=$(curl -sS -X POST -H "$H" -H "$JSON" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK,\"metadata\":{\"e2e\":\"voltest-$RUN\"}}" \
  "$API/v1/sandboxes") && SBX_VOLTGT=$(printf '%s' "$spawn" | extract_id sbx) && [ -n "$SBX_VOLTGT" ]; then
  SBX_TO_DEL+=("$SBX_VOLTGT")
  wait_for_state "$SBX_VOLTGT" running 60 || true
  resp=$(curl -sS -X POST -H "$H" -H "$JSON" \
    -d "{\"size_gb\":1,\"sandbox_id\":\"$SBX_VOLTGT\"}" "$API/v1/volumes")
  VID2=$(printf '%s' "$resp" | extract_id vol)
  ok2=$(printf '%s' "$resp" | grep -oE '"auto_attach":\{"ok":true' || true)
  if [ -n "$VID2" ] && [ -n "$ok2" ]; then
    VOL_TO_DEL+=("$VID2")
    ok "27. create + auto-attach"         "$VID2  $(($(clock)-t))ms"
  else
    nope "27. create + auto-attach"       "$resp"
  fi
else
  nope "27. create + auto-attach"         "spawn failed: $spawn"
fi

# 28. detach → available
t=$(clock)
if [ -n "${VID2:-}" ]; then
  dt_resp=$(curl -sS -X POST -H "$H" "$API/v1/volumes/$VID2/detach")
  dt_state=$(printf '%s' "$dt_resp" | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  if [ "$dt_state" = "available" ]; then
    ok "28. detach → available"         "$VID2  $(($(clock)-t))ms"
  else
    nope "28. detach → available"       "$dt_resp"
  fi
elif [ "$VOLUMES_ENABLED" != true ]; then
  skip "28. detach → available"         "volumes disabled on lane"
else
  skip "28. detach → available"         "no attached vol"
fi

# 29. delete volume → state=deleted
t=$(clock)
if [ -n "${VID1:-}" ]; then
  del_resp=$(curl -sS -X DELETE -H "$H" "$API/v1/volumes/$VID1")
  if printf '%s' "$del_resp" | grep -q '"state":"deleted"'; then
    VOL_TO_DEL=("${VOL_TO_DEL[@]/$VID1}")  # already deleted
    ok "29. delete volume"              "$VID1  $(($(clock)-t))ms"
  else
    nope "29. delete volume"            "$del_resp"
  fi
elif [ "$VOLUMES_ENABLED" != true ]; then
  skip "29. delete volume"              "volumes disabled on lane"
else
  skip "29. delete volume"              "no vol created"
fi

# ════════════════════════════════════════════════════════════════════
# H. STRESS (1)
# ════════════════════════════════════════════════════════════════════
hr "H. concurrent burst"

# 30. spawn 10 sandboxes in parallel — all should succeed (warm pool or
#     cold-boot fallback), and the in-flight cap MUST NOT be exceeded.
t=$(clock)
declare -a BURST_PIDS=()
declare -a BURST_FILES=()
for i in $(seq 1 10); do
  f=$(mktemp); BURST_FILES+=("$f")
  ( curl -sS -X POST -H "$H" -H "$JSON" \
    -d "{\"template\":\"$SMALL_TPL\",\"type\":\"ephemeral\",\"cpu\":$SMALL_CPU,\"ram_mb\":$SMALL_RAM,\"disk_gb\":$SMALL_DISK,\"metadata\":{\"e2e\":\"burst-$RUN-$i\"}}" \
    "$API/v1/sandboxes" > "$f" ) &
  BURST_PIDS+=($!)
done
wait "${BURST_PIDS[@]}" 2>/dev/null || true
burst_pass=0; burst_429=0; burst_other=0
for f in "${BURST_FILES[@]}"; do
  body=$(cat "$f")
  sbx=$(printf '%s' "$body" | extract_id sbx)
  if [ -n "$sbx" ]; then
    SBX_TO_DEL+=("$sbx"); burst_pass=$((burst_pass+1))
  elif printf '%s' "$body" | grep -q '"error".*429\|in flight\|cap reached'; then
    burst_429=$((burst_429+1))
  else
    burst_other=$((burst_other+1))
  fi
  rm "$f"
done
# Smoke load is deliberately below the measured knee: every one of ten small
# creates must be accepted. Saturation/refusal belongs in the L1/L2 benchmark.
if [ $burst_pass -eq 10 ] && [ $burst_429 -eq 0 ] && [ $burst_other -eq 0 ]; then
  ok "30. concurrent 10-spawn burst"    "ok=$burst_pass cap429=$burst_429 other=$burst_other  $(($(clock)-t))ms"
else
  nope "30. concurrent 10-spawn burst"  "ok=$burst_pass cap429=$burst_429 other=$burst_other"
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
  echo "  failures:"
  for f in "${FAILS[@]}"; do printf "    - %s\n" "$f"; done
fi

exit $((FAIL > 0 ? 1 : 0))

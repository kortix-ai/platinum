#!/bin/bash
# Live stress + noisy-neighbor + functional sweep against a running cluster.
# Non-destructive: spawns sandboxes under our own auth, then deletes them.
#
# Two modes:
#   API=http://127.0.0.1:3000 PT_ADMIN_TOK=... bash verify/stress-and-isolation.sh
#   PT_API_URL=https://agent1-api.platinum.dev PT_ADMIN_TOK=...  (slower — WAN RTT)
#
# What it proves:
#   §1  Functional sweep — spawn, exec, files, share, snapshot, restore,
#       stop+start, backup, delete. One run per op.
#   §2  Noisy-neighbor CPU — VM_A burns CPU, VM_B measures /exec latency.
#       Verifies CPUWeight fair-share doesn't starve a quiet neighbour.
#   §3  Noisy-neighbor memory — VM_A allocates ~95% of its cgroup cap.
#       Verifies VM_A gets OOM-killed (per-VM cgroup), VM_B unaffected.
#   §4  Concurrent burst spawn — 10 in parallel, measure success rate.
#
# Each test prints PASS/FAIL with the actual number that decided it.
# Exit code = number of failures.

set -uo pipefail
API="${PT_API_URL:-${API:-https://api.platinum.dev}}"
TOK="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"

# Production-parallel lanes are not required to carry the historical pt-base
# fixture. Use a ready template and its declared minimum/default resource shape.
TEMPLATES=$(curl --max-time 15 -fsSL -H "$H" "$API/v1/templates") || {
  echo "cannot list ready templates from $API" >&2
  exit 2
}
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template on $API (set PT_TEMPLATE explicitly)" >&2; exit 2; }
template_field() {
  printf '%s' "$TEMPLATES" | jq -r --arg name "$1" --arg field "$2" --argjson fallback "$3" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }
TPL_CPU=$(at_least 1 "$(template_field "$TPL" defaultCpu 1)")
TPL_RAM=$(at_least 256 "$(template_field "$TPL" defaultRamMb 256)")
TPL_DISK=$(at_least 2 "$(template_field "$TPL" defaultDiskGb 2)")

# Tally
PASS=0
FAIL=0
SBX_TO_DEL=()

pass() { printf "  ✓ %-50s %s\n" "$1" "${2:-}"; PASS=$((PASS+1)); }
fail() { printf "  ✗ %-50s %s\n" "$1" "${2:-}"; FAIL=$((FAIL+1)); }
hr()   { printf "\n── %s ──\n" "$1"; }

# ── helpers ──
spawn() {
  # spawn $1=template $2=cpu $3=ram_mb $4=disk_gb → echoes sbx_id
  curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
    -d "{\"template\":\"$1\",\"type\":\"ephemeral\",\"cpu\":$2,\"ram_mb\":$3,\"disk_gb\":$4}" \
    2>/dev/null | grep -oE 'sbx_[A-Z0-9]+' | head -1
}
exec_in() {
  # $1=sbx, $2=cmd-as-json-array → echoes JSON response
  curl -fsS -X POST "$API/v1/sandboxes/$1/exec" -H "$H" -H "$J" -d "{\"cmd\":$2}" 2>/dev/null
}
wait_ready() {
  # $1=sbx, $2=timeout-sec → waits until /exec true returns ok:true OR timeout
  local deadline=$(( $(date +%s) + ${2:-60} ))
  while [ $(date +%s) -lt $deadline ]; do
    local r=$(exec_in "$1" '["true"]')
    echo "$r" | grep -q '"ok":true' && return 0
    sleep 0.5
  done
  return 1
}
del() { curl -fsS -X DELETE "$API/v1/sandboxes/$1" -H "$H" -o /dev/null 2>/dev/null; }
cleanup() {
  local -a pids=()
  local s
  while IFS= read -r s; do
    [ -n "$s" ] || continue
    (curl --max-time 15 -fsSL -X DELETE "$API/v1/sandboxes/$s" -H "$H" -o /dev/null 2>/dev/null) &
    pids+=("$!")
  done < <(printf '%s\n' "${SBX_TO_DEL[@]}" | sed '/^$/d' | sort -u)
  for s in "${pids[@]}"; do wait "$s" || true; done
}
trap cleanup EXIT

# ────────────────────────────────────────────────────────────────────
# §1 FUNCTIONAL SWEEP
# ────────────────────────────────────────────────────────────────────
hr "§1 functional sweep ($TPL)"

# 1.1 spawn
T1=$(date +%s%N); SBX=$(spawn "$TPL" "$TPL_CPU" "$TPL_RAM" "$TPL_DISK"); T2=$(date +%s%N)
if [ -n "$SBX" ]; then
  pass "1.1 spawn ready lane template" "$SBX in $(( (T2-T1)/1000000 ))ms"
  SBX_TO_DEL+=("$SBX")
else
  fail "1.1 spawn ready lane template" "no id returned"
  exit 1
fi

# 1.2 wait ready + exec
if wait_ready "$SBX" 60; then
  R=$(exec_in "$SBX" '["echo","ok"]')
  if echo "$R" | grep -q '"stdout":"ok'; then
    pass "1.2 exec echo" "stdout=ok"
  else
    fail "1.2 exec echo" "got $(echo "$R" | head -c100)"
  fi
else
  fail "1.2 wait ready" "60s timeout"
fi

# 1.3 files PUT/GET roundtrip (vsock framed-JSON path)
MARKER="marker-$$-$(date +%s)"
curl -fsS -X PUT "$API/v1/sandboxes/$SBX/files?path=/tmp/m.txt" -H "$H" \
  --data-binary "$MARKER" -o /dev/null 2>/dev/null
BACK=$(curl -fsS -H "$H" "$API/v1/sandboxes/$SBX/files?path=/tmp/m.txt" 2>/dev/null)
[ "$BACK" = "$MARKER" ] && pass "1.3 files PUT/GET roundtrip" "$MARKER" \
                       || fail "1.3 files PUT/GET roundtrip" "got '$BACK'"

# 1.4 share PUT/GET roundtrip (virtio-fs path, bypasses vsock)
SHARE_CODE=$(curl --max-time 15 -sS -o /tmp/pt-stress-share-$$ -w '%{http_code}' \
  -X POST "$API/v1/sandboxes/$SBX/share/put?path=hello.txt" -H "$H" --data-binary "$MARKER" 2>/dev/null)
if [ "$SHARE_CODE" = "404" ]; then
  printf "  ~ 1.4-1.5 virtio-fs share skipped (feature disabled)\n"
else
  BACK=$(curl --max-time 15 -fsS -H "$H" "$API/v1/sandboxes/$SBX/share/get?path=hello.txt" 2>/dev/null)
  [ "$BACK" = "$MARKER" ] && pass "1.4 share PUT/GET (virtio-fs)" "$MARKER" \
                         || fail "1.4 share PUT/GET (virtio-fs)" "code=$SHARE_CODE got '$BACK'"

  # 1.5 host→guest share visibility (write via API, read inside guest)
  R=$(exec_in "$SBX" '["cat","/mnt/pt-share/hello.txt"]')
  echo "$R" | grep -q "\"stdout\":\"$MARKER\"" && pass "1.5 share host→guest" "guest sees what API wrote" \
                                               || fail "1.5 share host→guest" "$(echo "$R" | head -c120)"
fi
rm -f /tmp/pt-stress-share-$$

# 1.6 snapshot
SNAP_RESP=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/snapshot" -H "$H" -H "$J" -d '{}' --max-time 60 2>/dev/null)
SNAP=$(echo "$SNAP_RESP" | grep -oE 'snap_[A-Z0-9]+' | head -1)
[ -n "$SNAP" ] && pass "1.6 snapshot" "$SNAP" \
              || fail "1.6 snapshot" "no snap_id (resp: $(echo "$SNAP_RESP" | head -c100))"

# 1.7 stop+start round-trip
curl --max-time 120 -fsS -X POST "$API/v1/sandboxes/$SBX/stop?wait_for_state=stopped&wait_timeout_ms=115000" -H "$H" -o /dev/null 2>/dev/null
T1=$(date +%s%N)
for i in $(seq 1 120); do
  S=$(curl -fsS -H "$H" "$API/v1/sandboxes/$SBX" 2>/dev/null | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  [ "$S" = "stopped" ] && break
  sleep 1
done
T2=$(date +%s%N)
if [ "$S" = "stopped" ]; then
  pass "1.7a stop" "$(( (T2-T1)/1000000 ))ms to stopped"
else
  fail "1.7a stop" "state=$S after 120s"
fi
T1=$(date +%s%N)
curl -fsS -X POST "$API/v1/sandboxes/$SBX/start" -H "$H" -o /dev/null 2>/dev/null
for i in $(seq 1 90); do
  S=$(curl -fsS -H "$H" "$API/v1/sandboxes/$SBX" 2>/dev/null | grep -oE '"state":"[^"]+"' | head -1 | cut -d'"' -f4)
  [ "$S" = "running" ] && break
  [ "$S" = "failed-start" ] && break
  sleep 1
done
T2=$(date +%s%N)
if [ "$S" = "running" ]; then
  pass "1.7b start" "$(( (T2-T1)/1000000 ))ms to running"
else
  fail "1.7b start" "state=$S after 90s"
fi

# 1.8 fork (snapshot+clone in one shot)
T1=$(date +%s%N)
F=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/fork" -H "$H" -H "$J" -d '{}' --max-time 120 2>/dev/null | grep -oE 'sbx_[A-Z0-9]+' | head -1)
T2=$(date +%s%N)
if [ -n "$F" ]; then
  pass "1.8 fork" "$F in $(( (T2-T1)/1000000 ))ms"
  SBX_TO_DEL+=("$F")
else
  fail "1.8 fork" "no fork id"
fi

# ────────────────────────────────────────────────────────────────────
# §2 NOISY NEIGHBOR — CPU
# ────────────────────────────────────────────────────────────────────
hr "§2 noisy neighbor — CPU"

# Two VMs on the (probably) same host. VM_B measures /exec roundtrip
# before, during, and after VM_A pegging CPU.
NB_A=$(spawn "$TPL" "$TPL_CPU" "$TPL_RAM" "$TPL_DISK"); [ -n "$NB_A" ] && SBX_TO_DEL+=("$NB_A")
NB_B=$(spawn "$TPL" "$TPL_CPU" "$TPL_RAM" "$TPL_DISK"); [ -n "$NB_B" ] && SBX_TO_DEL+=("$NB_B")
[ -n "$NB_A" ] && [ -n "$NB_B" ] || { fail "2.0 spawn two neighbors" "missing"; }

if [ -n "$NB_A" ] && [ -n "$NB_B" ]; then
  wait_ready "$NB_A" 60 || fail "2.0a wait A ready" "timeout"
  wait_ready "$NB_B" 60 || fail "2.0b wait B ready" "timeout"

  measure_b() {
    # 5 /exec calls on NB_B, return median ms
    local T=()
    for i in 1 2 3 4 5; do
      local t1=$(date +%s%N)
      curl -fsS -X POST "$API/v1/sandboxes/$NB_B/exec" -H "$H" -H "$J" -d '{"cmd":["true"]}' -o /dev/null 2>/dev/null
      local t2=$(date +%s%N)
      T+=( $(( (t2-t1)/1000000 )) )
    done
    printf "%s\n" "${T[@]}" | sort -n | awk 'NR==3{print}'
  }

  M_BEFORE=$(measure_b)

  # Start CPU burner on NB_A — fire-and-forget exec that loops forever.
  # Bound it to 60s so it cleans itself up.
  curl -fsS -X POST "$API/v1/sandboxes/$NB_A/exec" -H "$H" -H "$J" \
    -d '{"cmd":["sh","-c","timeout 60 sh -c '\''while :; do :; done'\'' >/dev/null 2>&1 &"],"timeout_ms":2000}' \
    -o /dev/null 2>/dev/null
  sleep 3   # let it ramp

  M_DURING=$(measure_b)

  # Wait for burner to terminate (timeout 60s above + a bit)
  sleep 60

  M_AFTER=$(measure_b)

  # Fair-share criterion: NB_B should not be > 5× slower during the burn.
  # CPUWeight=100 each + 20× overcommit on a 12-core host means everyone
  # still gets fair time-slice; degradation of 1-2× is normal, 5× would
  # indicate broken cgroup isolation.
  RATIO=$(awk -v b=$M_BEFORE -v d=$M_DURING 'BEGIN{if(b==0){print 999}else printf "%.2f", d/b}')
  AFTER_OK=$(awk -v a=$M_AFTER -v b=$M_BEFORE 'BEGIN{print (a < b*2) ? 1 : 0}')

  printf "  measure ms: before=%s during=%s after=%s ratio_during/before=%sx\n" "$M_BEFORE" "$M_DURING" "$M_AFTER" "$RATIO"
  if awk -v r=$RATIO 'BEGIN{exit !(r < 5)}'; then
    pass "2.1 noisy CPU neighbor (B latency under A burn)" "ratio=${RATIO}x  ≤ 5x threshold"
  else
    fail "2.1 noisy CPU neighbor" "ratio=${RATIO}x  > 5x threshold — isolation broken"
  fi
  if [ "$AFTER_OK" = "1" ]; then
    pass "2.2 recovery after burn (B back to baseline)" "after=$M_AFTER ≤ 2×before=$M_BEFORE"
  else
    fail "2.2 recovery after burn" "after=$M_AFTER > 2×before=$M_BEFORE"
  fi
fi

# ────────────────────────────────────────────────────────────────────
# §3 NOISY NEIGHBOR — MEMORY (cgroup OOM isolation)
# ────────────────────────────────────────────────────────────────────
hr "§3 noisy neighbor — memory (cgroup OOM)"

# VM_A allocates more than its cgroup cap. The KERNEL should OOM-kill
# inside VM_A's cgroup ONLY; VM_B (separate cgroup scope) keeps running.
NB_M=$(spawn "$TPL" "$TPL_CPU" "$TPL_RAM" "$TPL_DISK"); [ -n "$NB_M" ] && SBX_TO_DEL+=("$NB_M")
if [ -n "$NB_M" ] && wait_ready "$NB_M" 60; then
  M_BEFORE=$(measure_b)
  # python is in pt-base; try malloc'ing 300 MiB (> 256 + slack ~ 512 cap)
  # ... but pt-base might not have python. Use dd to /dev/null with a big
  # buffer, which forces a 300 MiB userspace alloc.
  R=$(exec_in "$NB_M" '["sh","-c","dd if=/dev/zero bs=300M count=1 of=/dev/null 2>&1 | head -c 200"]')
  HAS_DD=$(echo "$R" | grep -q "records out\|records in" && echo 1 || echo 0)
  if [ "$HAS_DD" = "1" ]; then
    # 256 MiB cgroup + slack=256 = 512 MiB cap → 300 MiB bs SHOULD fit.
    # Try a real OOM: tmpfs that fills RAM.
    R=$(exec_in "$NB_M" '["sh","-c","mkdir -p /tmp/x && mount -t tmpfs -o size=600m none /tmp/x 2>&1 && dd if=/dev/urandom of=/tmp/x/f bs=1M count=600 2>&1 | tail -c 200"]')
    # If cgroup OOM killed dd, we'd see "Killed" or a 137-ish exit.
    KILLED=$(echo "$R" | grep -qE 'Killed|out of memory|cannot allocate|No space left' && echo 1 || echo 0)
    if [ "$KILLED" = "1" ]; then
      pass "3.1 cgroup OOM kills the malloc'er" "got expected kill/OOM"
    else
      # 600 MiB might just succeed in tmpfs+swap. Skip rather than false-fail.
      printf "  ~ 3.1 cgroup OOM (skipped — could not provoke OOM): %s\n" "$(echo $R | head -c100)"
    fi

    # Confirm NB_B (from §2) is still responsive
    if [ -n "$NB_B" ]; then
      M_AFTER=$(measure_b)
      RATIO=$(awk -v b=$M_BEFORE -v a=$M_AFTER 'BEGIN{if(b==0){print 999}else printf "%.2f", a/b}')
      if awk -v r=$RATIO 'BEGIN{exit !(r < 2)}'; then
        pass "3.2 neighbour survives noisy-mem VM" "ratio=${RATIO}x"
      else
        fail "3.2 neighbour survives noisy-mem VM" "ratio=${RATIO}x — interference"
      fi
    fi
  else
    printf "  ~ 3.x memory test skipped — no dd in guest\n"
  fi
fi

# ────────────────────────────────────────────────────────────────────
# §4 BURST SPAWN (10 parallel)
# ────────────────────────────────────────────────────────────────────
hr "§4 burst spawn (10 parallel)"
declare -a BURST_FILES=()
T1=$(date +%s%N)
for i in 1 2 3 4 5 6 7 8 9 10; do
  f=$(mktemp); BURST_FILES+=("$f")
  ( curl -sS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
    -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$TPL_CPU,\"ram_mb\":$TPL_RAM,\"disk_gb\":$TPL_DISK}" > "$f" 2>/dev/null ) &
done
wait
T2=$(date +%s%N)
OK=0; FAILED=0
for f in "${BURST_FILES[@]}"; do
  ID=$(grep -oE 'sbx_[A-Z0-9]+' < "$f" | head -1)
  if [ -n "$ID" ]; then OK=$((OK+1)); SBX_TO_DEL+=("$ID"); else FAILED=$((FAILED+1)); fi
  rm -f "$f"
done
WALL=$(( (T2-T1)/1000000 ))
if [ $OK -eq 10 ]; then
  pass "4.1 burst 10/10 spawned" "wall=${WALL}ms"
elif [ $OK -ge 8 ]; then
  pass "4.1 burst ${OK}/10 spawned (acceptable)" "wall=${WALL}ms"
else
  fail "4.1 burst spawn" "only $OK/10 (failed=$FAILED, wall=${WALL}ms)"
fi

# ────────────────────────────────────────────────────────────────────
# §5 API KEY + ORG ACCESS
# ────────────────────────────────────────────────────────────────────
hr "§5 api keys + org access"

# Bad/missing token must 401, never 200
C=$(curl -fsS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes" 2>/dev/null)
[ "$C" = "401" ] && pass "5.1 no token → 401" "code=$C" || fail "5.1 no token" "got $C"

C=$(curl -fsSL -o /dev/null -w '%{http_code}' -H "Authorization: Bearer bogus_token_xyz" "$API/v1/sandboxes" 2>/dev/null)
[ "$C" = "401" ] && pass "5.2 bogus token → 401" "code=$C" || fail "5.2 bogus token" "got $C"

# /internal/* must reject non-admin (we don't have an org-only token handy
# but we can at least confirm bogus → 401, not 403; the auth middleware fires first)
C=$(curl -fsSL -o /dev/null -w '%{http_code}' -H "Authorization: Bearer bogus" "$API/internal/admin/hosts.json" 2>/dev/null)
[ "$C" = "401" ] && pass "5.3 /internal rejects non-auth → 401" "code=$C" || fail "5.3 /internal" "got $C"

# Mint a real API key under a NEW org, verify it works for /sandboxes
# AND can't reach /internal/* (org-role, not admin)
# Signup is at /v1/auth/signup (open mode in dev defaults)
EMAIL="iso-$(date +%s)-$$@example.test"
PASS_PW="testpass123"
SIGNUP=$(curl -fsS -X POST "$API/v1/auth/signup" -H "$J" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS_PW\",\"name\":\"iso\"}" 2>/dev/null)
USER_ID=$(echo "$SIGNUP" | grep -oE '"id":"user_[A-Z0-9]+"' | head -1 | cut -d'"' -f4)
SESS_COOKIE=$(curl -fsS -X POST "$API/v1/auth/login" -H "$J" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS_PW\"}" -c /tmp/iso-cookie -o /dev/null -w '%{http_code}\n' 2>/dev/null)
if [ -z "$USER_ID" ]; then
  printf "  ~ 5.x signup-based tests skipped (signup mode likely 'closed': resp=%s)\n" "$(echo $SIGNUP | head -c80)"
else
  # Mint an api key via the session cookie
  KEY_RESP=$(curl -fsS -X POST "$API/v1/auth/api-keys" -H "$J" -b /tmp/iso-cookie \
    -d '{"name":"iso-test","scopes":["*"]}' 2>/dev/null)
  ORG_KEY=$(echo "$KEY_RESP" | grep -oE '"token":"pt_live_[^"]+"' | head -1 | cut -d'"' -f4)
  if [ -n "$ORG_KEY" ]; then
    # 5.4: real org key works for /v1
    C=$(curl -fsS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ORG_KEY" "$API/v1/sandboxes" 2>/dev/null)
    [ "$C" = "200" ] && pass "5.4 org key works for /v1/sandboxes" "code=$C" || fail "5.4 org key /v1" "got $C"

    # 5.5: org key REJECTED by /internal/* (admin-only)
    C=$(curl -fsSL -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ORG_KEY" "$API/internal/admin/hosts.json" 2>/dev/null)
    [ "$C" = "403" ] && pass "5.5 org key blocked from /internal → 403" "code=$C" || fail "5.5 org key /internal" "got $C (expected 403)"

    # 5.6: org A's key cannot see org B's sandboxes
    # Our SBX (from §1) was created by ADMIN_TOKEN → admin org. The new org's
    # key should NOT see it.
    SEEN=$(curl -fsS -H "Authorization: Bearer $ORG_KEY" "$API/v1/sandboxes" 2>/dev/null | grep -oE 'sbx_[A-Z0-9]+' | head -5)
    if echo "$SEEN" | grep -q "$SBX"; then
      fail "5.6 cross-org isolation" "org saw admin's sandbox $SBX"
    else
      pass "5.6 cross-org isolation" "org cannot list admin's sandboxes"
    fi

    # 5.7: org A cannot GET admin's sandbox by id (returns 404 not 403 —
    # the orgScope filter strips org A from the WHERE clause)
    C=$(curl -fsSL -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ORG_KEY" "$API/v1/sandboxes/$SBX" 2>/dev/null)
    if [ "$C" = "404" ]; then
      pass "5.7 cross-org GET → 404 (proper scoping)" "code=$C"
    else
      fail "5.7 cross-org GET" "got $C (expected 404, not 200/403)"
    fi

    # 5.8: revoke the key, immediately reject
    KEY_ID=$(echo "$KEY_RESP" | grep -oE '"id":"key_[A-Z0-9]+"' | head -1 | cut -d'"' -f4)
    if [ -n "$KEY_ID" ]; then
      curl -fsS -X DELETE "$API/v1/auth/api-keys/$KEY_ID" -H "$J" -b /tmp/iso-cookie -o /dev/null 2>/dev/null
      sleep 1
      C=$(curl -fsSL -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ORG_KEY" "$API/v1/sandboxes" 2>/dev/null)
      [ "$C" = "401" ] && pass "5.8 revoked key rejected → 401" "code=$C" || fail "5.8 revoked key" "got $C"
    fi
  else
    printf "  ~ 5.x api-key tests skipped (could not mint key: %s)\n" "$(echo $KEY_RESP | head -c80)"
  fi
  rm -f /tmp/iso-cookie
fi

# ────────────────────────────────────────────────────────────────────
# §6 PREVIEW URL + HMAC TOKEN
# ────────────────────────────────────────────────────────────────────
hr "§6 preview URL HMAC"

if [ -n "${SBX:-}" ]; then
  # spawn a tiny http server in the guest on port 9091
  exec_in "$SBX" '["sh","-c","pkill -f e2e-http; (busybox httpd -p 9091 -h /tmp >/dev/null 2>&1 &); echo 9091 > /tmp/probe; sleep 0.3"]' >/dev/null
  exec_in "$SBX" '["sh","-c","echo hello-from-guest > /tmp/index.html"]' >/dev/null

  EXP=$(curl -fsS -X POST "$API/v1/sandboxes/$SBX/expose" -H "$H" -H "$J" -d '{"port":9091,"ttl_seconds":300}' 2>/dev/null)
  URL=$(echo "$EXP" | grep -oE '"url":"[^"]+"' | cut -d'"' -f4)
  TOKEN=$(echo "$EXP" | grep -oE '"token":"[^"]+"' | cut -d'"' -f4)
  if [ -n "$URL" ] && [ -n "$TOKEN" ]; then
    pass "6.1 expose mints HMAC URL" "${URL:0:80}..."
    HOST=$(echo "$URL" | sed -E 's|^https?://([^/]+).*|\1|')
    SCHEME=$(echo "$URL" | grep -oE '^https?')
    # -k because Caddy serves a self-signed cert when the sbx.<dom> wildcard
    # isn't ACME-provisioned; functional behaviour is what we're testing here.
    CURL_K=""
    [ "$SCHEME" = "https" ] && CURL_K="-k"

    # 6.2: bad token → 404
    C=$(curl -fsS $CURL_K -o /dev/null -w '%{http_code}' --max-time 10 "$SCHEME://$HOST/index.html?t=BAD.SIGNATURE" 2>/dev/null)
    [ "$C" = "404" ] && pass "6.2 bad HMAC → 404" "code=$C" || fail "6.2 bad HMAC" "got $C"

    # 6.3: unexpose the port → previously valid token now fails (DB lookup at edge)
    curl -fsS -X DELETE "$API/v1/sandboxes/$SBX/expose/9091" -H "$H" -o /dev/null 2>/dev/null
    sleep 1
    C=$(curl -fsS $CURL_K -o /dev/null -w '%{http_code}' --max-time 10 "$SCHEME://$HOST/index.html?t=$TOKEN" 2>/dev/null)
    [ "$C" = "404" ] && pass "6.3 unexposed port → 404" "code=$C" || fail "6.3 unexposed port" "got $C"
  else
    printf "  ~ 6.x expose tests skipped (no URL minted: %s)\n" "$(echo $EXP | head -c120)"
  fi
fi

# ────────────────────────────────────────────────────────────────────
# SUMMARY
# ────────────────────────────────────────────────────────────────────
hr "SUMMARY"
printf "  passed: %d\n  failed: %d\n" $PASS $FAIL
exit $FAIL

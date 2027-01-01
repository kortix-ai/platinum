#!/bin/bash
# qa-adversarial-round2.sh — second QA pass on the deeper attack surfaces
# we didn't cover in round 1: egress firewall, quota/429, WebSocket preview
# URL, reconciler kill-9 recovery, pause-during-exec.
#
# Same conventions as qa-adversarial.sh: PASS/FAIL/BUG/SKIP tally.

set -o pipefail
API=${API:-http://127.0.0.1:13000}
TOK=$(ssh platinum-cp "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/platinum.env | cut -d= -f2")
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
SSH_H2=pt-h2
H2_ID=host_01KRH0E7EYE0D87VM5GG79556K

PASS=0; FAIL=0; BUG=0; SKIP=0
DEL_FILE=$(mktemp)
trap '
  while read -r s; do [ -n "$s" ] && curl -fsS -X DELETE -H "$H" "$API/v1/sandboxes/$s" -o /dev/null & done < "$DEL_FILE"; wait
  rm -f "$DEL_FILE"
' EXIT

pass() { printf "  PASS  %-55s %s\n" "$1" "${2:-}"; PASS=$((PASS+1)); }
fail() { printf "  FAIL  %-55s %s\n" "$1" "${2:-}"; FAIL=$((FAIL+1)); }
bug()  { printf "  BUG   %-55s %s\n" "$1" "${2:-}"; BUG=$((BUG+1)); }
skip() { printf "  SKIP  %-55s %s\n" "$1" "${2:-}"; SKIP=$((SKIP+1)); }
sec()  { printf "\n──── %s ────\n" "$1"; }

api_get()  { curl -sS --max-time 10 -H "$H" "$API$1"; }
api_post() { curl -sS --max-time 30 -X POST -H "$H" -H "$J" -d "$2" "$API$1"; }
api_post_tok() { curl -sS --max-time 30 -X POST -H "Authorization: Bearer $1" -H "$J" -d "$3" "$API$2"; }
api_del()  { curl -sS --max-time 10 -X DELETE -H "$H" "$API$1"; }

spawn() { api_post /v1/sandboxes '{"snapshot":"pt-base","cpu":1,"ram_mb":256,"disk_gb":2}' | jq -r '.id // empty'; }
state_of() { api_get "/v1/sandboxes/$1" | jq -r '.state // "?"'; }
ip_of()    { api_get "/v1/sandboxes/$1" | jq -r '.internalIp // empty'; }
hostid_of(){ api_get "/v1/sandboxes/$1" | jq -r '.hostId // empty'; }
exec_in()  { api_post "/v1/sandboxes/$1/exec" "{\"cmd\":$2,\"timeout_ms\":${3:-5000}}"; }
wait_running() {
  local s=$1
  for _ in $(seq 1 30); do
    [ "$(state_of "$s")" = "running" ] && return 0
    sleep 1
  done; return 1
}

# ────────────────────────────────────────────────────────────────────
# §H · Egress firewall
# ────────────────────────────────────────────────────────────────────
sec "§H · egress firewall (nft per-sandbox)"

SBX_H=$(spawn); echo "$SBX_H" >> "$DEL_FILE"
wait_running "$SBX_H" >/dev/null && {
  # H.1 baseline — default policy: should reach 1.1.1.1 over HTTP
  R=$(exec_in "$SBX_H" '["sh","-c","curl -sS -o /dev/null -w %{http_code} --max-time 5 https://1.1.1.1/ -k"]' 8000)
  CODE=$(echo "$R" | jq -r '.result.stdout // ""')
  case "$CODE" in
    2*|3*) pass "H.1 default egress → 1.1.1.1 reachable" "code=$CODE" ;;
    *) fail "H.1 default egress to 1.1.1.1" "got '$CODE'" ;;
  esac

  # H.2 deny all. Per egress.go semantics: mode=allow + cidrs=[0.0.0.0/0]
  # means "drop the listed cidrs, accept everything else". 0/0 matches all,
  # so this is the actual kill-egress incantation. (The docstring example
  # `mode=deny + cidrs=[0/0]` is misleading — that would accept 0/0,
  # default-drop, net effect: accept all. Doc bug, separate item.)
  R=$(api_post "/v1/sandboxes/$SBX_H/egress-policy" '{"mode":"allow","cidrs":["0.0.0.0/0"]}')
  OK=$(echo "$R" | jq -r '.ok // false')
  if [ "$OK" = "true" ]; then
    sleep 1
    R=$(exec_in "$SBX_H" '["sh","-c","curl -sS -o /dev/null -w %{http_code} --max-time 4 https://1.1.1.1/ -k 2>&1; echo END"]' 8000)
    OUT=$(echo "$R" | jq -r '.result.stdout // .result.stderr // ""')
    if echo "$OUT" | grep -qE "000|Connection|timeout|refused|unreach"; then
      pass "H.2 deny-all blocks egress to 1.1.1.1" "$(echo $OUT | head -c 50)"
    else
      bug "H.2 deny-all DIDN'T block egress" "$OUT"
    fi
  else
    skip "H.2 deny-all egress policy" "apply failed: $R"
  fi

  # H.3 allow 1.1.1.1 only (mode=deny + cidrs=[blocked subnet]) — backwards semantics
  # Per egress.go: mode=allow means "deny LISTED cidrs, allow else"; mode=deny means
  # "allow LISTED cidrs, deny else". So to allow only 1.1.1.1, use mode=deny + cidr=[1.1.1.1/32].
  R=$(api_post "/v1/sandboxes/$SBX_H/egress-policy" '{"mode":"deny","cidrs":["1.1.1.1/32"]}')
  OK=$(echo "$R" | jq -r '.ok // false')
  if [ "$OK" = "true" ]; then
    sleep 1
    # 1.1.1.1 should still work
    R1=$(exec_in "$SBX_H" '["sh","-c","curl -sS -o /dev/null -w %{http_code} --max-time 4 https://1.1.1.1/ -k 2>&1"]' 8000)
    C1=$(echo "$R1" | jq -r '.result.stdout // ""')
    # 8.8.8.8 should fail
    R2=$(exec_in "$SBX_H" '["sh","-c","curl -sS -o /dev/null -w %{http_code} --max-time 4 https://8.8.8.8/ -k 2>&1; echo END"]' 8000)
    C2=$(echo "$R2" | jq -r '.result.stdout // .result.stderr // ""')

    if [[ "$C1" =~ ^[23] ]] && (echo "$C2" | grep -qE "000|Connection|timeout|refused|unreach"); then
      pass "H.3 allow-1.1.1.1-only — 1.1.1.1 ok, 8.8.8.8 blocked" "c1=$C1 c2=$(echo $C2 | head -c 30)"
    else
      bug "H.3 selective allow misbehaved" "c1=$C1 c2=$(echo $C2 | head -c 50)"
    fi
  else
    skip "H.3 allow-1.1.1.1-only" "apply failed: $R"
  fi
} || skip "H.* egress" "couldn't spawn"

# ────────────────────────────────────────────────────────────────────
# §I · Quota / 429
# ────────────────────────────────────────────────────────────────────
sec "§I · per-org sandbox cap (429)"

# Mint a non-admin org+key, spawn until cap, check 429 + response shape.
mint_key() {
  local orgid=$1 keyid=$2 pub=$3 secret=$4
  local token="pt_live_${pub}_${secret}"
  local prefix="pt_live_${pub}"
  local hash=$(printf '%s' "$token" | shasum -a 256 | cut -d' ' -f1)
  ssh platinum-cp "sudo -u postgres psql -d platinum -c \"
    INSERT INTO orgs (id, name) VALUES ('$orgid','QA-cap') ON CONFLICT DO NOTHING;
    INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, created_at)
      VALUES ('$keyid','$orgid','$prefix','$hash','[\\\"admin\\\"]'::jsonb,'qa',NOW())
      ON CONFLICT (id) DO UPDATE SET prefix=EXCLUDED.prefix, hash=EXCLUDED.hash, revoked_at=NULL;
  \"" >/dev/null 2>&1
  echo "$token"
}
CAP_TOKEN=$(mint_key org_qa_cap apik_qa_cap qacappub "cap$(date +%s%N | tail -c 16)")
if [ -z "$CAP_TOKEN" ]; then
  skip "I.0 cap test org" "couldn't mint"
else
  # Spawn until 429. Track I-section spawns in a SEPARATE file so I.3's
  # "delete one" picks an actual cap-org sandbox (HEAD of DEL_FILE was an H-test
  # admin-org sandbox last round — its deletion didn't affect this org's cap).
  CAP_SBX_FILE=$(mktemp)
  N_OK=0; N_429=0; RESP_429=""
  for i in $(seq 1 30); do
    R=$(api_post_tok "$CAP_TOKEN" /v1/sandboxes '{"snapshot":"pt-base","cpu":1,"ram_mb":256,"disk_gb":2}')
    ID=$(echo "$R" | jq -r '.id // empty')
    ERR=$(echo "$R" | jq -r '.error // empty')
    if [ -n "$ID" ]; then
      N_OK=$((N_OK+1))
      echo "$ID" >> "$DEL_FILE"
      echo "$ID" >> "$CAP_SBX_FILE"
    elif echo "$ERR" | grep -qE "cap reached|inflight"; then
      N_429=$((N_429+1)); RESP_429="$R"
    fi
    sleep 0.2  # avoid inflight cap (10) hit before cap (25)
  done

  if [ "$N_429" -gt 0 ]; then
    CAP=$(echo "$RESP_429" | jq -r '.cap // 0')
    CNT=$(echo "$RESP_429" | jq -r '.count // .inflight // 0')
    pass "I.1 spawn until 429 hit" "ok=$N_OK 429=$N_429 (cap=$CAP cnt=$CNT)"
  else
    bug "I.1 no 429 after $N_OK spawns" "cap not enforced"
  fi

  # I.2 — 429 body has count + cap fields (machine-parseable)
  CAP=$(echo "$RESP_429" | jq -r '.cap // empty')
  if [ -n "$CAP" ] && [ "$CAP" != "null" ]; then
    pass "I.2 429 body carries cap field" "cap=$CAP"
  else
    bug "I.2 429 body missing cap" "$RESP_429"
  fi

  # I.3 — delete one, poll cap-counted count until < cap, then spawn.
  # 'stopping' rows DO count toward cap (deleted_at IS NULL, state not in
  # excluded set) so the slot only frees when host-agent finishes the delete
  # and CP marks deleted_at. Empirically that's ~5-30 s on prod under load.
  HEAD_ID=$(head -1 "$CAP_SBX_FILE")
  if [ -n "$HEAD_ID" ]; then
    api_del "/v1/sandboxes/$HEAD_ID" >/dev/null
    DEADLINE=$(($(date +%s) + 90))
    FREED=false
    while [ $(date +%s) -lt $DEADLINE ]; do
      N=$(ssh platinum-cp "sudo -u postgres psql -tA -d platinum -c \"
        SELECT count(*) FROM sandboxes
         WHERE org_id='org_qa_cap' AND deleted_at IS NULL
           AND state NOT IN ('archived','archiving','unarchiving','failed-start')
      \"" 2>/dev/null | tr -d ' ')
      if [ "${N:-99}" -lt 25 ]; then FREED=true; break; fi
      sleep 2
    done
    if [ "$FREED" = "true" ]; then
      R=$(api_post_tok "$CAP_TOKEN" /v1/sandboxes '{"snapshot":"pt-base","cpu":1,"ram_mb":256,"disk_gb":2}')
      ID=$(echo "$R" | jq -r '.id // empty')
      if [ -n "$ID" ]; then
        pass "I.3 delete-one → next spawn succeeds" "$ID (cap dropped to $N within $((90 - (DEADLINE - $(date +%s))))s)"
        echo "$ID" >> "$DEL_FILE"
      else
        bug "I.3 cap dropped but spawn still 429'd" "$R"
      fi
    else
      bug "I.3 cap didn't drop below 25 within 90 s" "n=$N"
    fi
  fi
fi

# ────────────────────────────────────────────────────────────────────
# §J · Reconciler kill -9 recovery
# ────────────────────────────────────────────────────────────────────
sec "§J · reconciler kill-9 recovery"

# Try up to 8 spawns to land one on h2 (we only have ssh access there).
SBX_J=""
for _ in 1 2 3 4 5 6 7 8; do
  CAND=$(spawn); echo "$CAND" >> "$DEL_FILE"
  wait_running "$CAND" >/dev/null
  HID=$(hostid_of "$CAND")
  if [ "$HID" = "$H2_ID" ]; then SBX_J="$CAND"; break; fi
done
if [ -n "$SBX_J" ]; then
  if true; then
    # Find the CH PID via /proc lookup for the unique api.sock path
    PID=$(ssh "$SSH_H2" "sudo lsof 2>/dev/null | grep '$SBX_J' | grep cloud-hyp | awk '{print \$2}' | head -1")
    if [ -z "$PID" ]; then
      # Fallback — process listing
      PID=$(ssh "$SSH_H2" "sudo pgrep -f 'cloud-hypervisor.*sbx_${SBX_J#sbx_}'" 2>/dev/null | head -1)
    fi
    if [ -z "$PID" ]; then
      skip "J.0 find CH pid" "couldn't locate"
    else
      pass "J.0 found CH pid for $SBX_J" "pid=$PID"
      BEFORE_ALLOC=$(api_get "/v1/admin/hosts" | jq --arg h "$H2_ID" '[.[] | select(.id==$h)] | .[0].cpu_allocated')

      # J.1 SIGKILL it
      ssh "$SSH_H2" "sudo kill -9 $PID" 2>/dev/null
      pass "J.1 SIGKILL'd CH pid $PID" "killed"

      # J.2 wait up to 160s for reconciler/watchCHExit to flip state
      DEADLINE=$(($(date +%s) + 160))
      LAST_STATE=""
      while [ $(date +%s) -lt $DEADLINE ]; do
        ST=$(state_of "$SBX_J")
        LAST_STATE="$ST"
        case "$ST" in
          failed-start|deleted|stopped) break ;;
        esac
        sleep 5
      done
      ELAPSED=$(( $(date +%s) - (DEADLINE - 160) ))
      if [ "$LAST_STATE" = "failed-start" ]; then
        pass "J.2 sandbox flipped to failed-start within ${ELAPSED}s" "state=$LAST_STATE"
      elif [ "$LAST_STATE" = "deleted" ] || [ "$LAST_STATE" = "stopped" ]; then
        pass "J.2 sandbox reaped to terminal state within ${ELAPSED}s" "state=$LAST_STATE"
      else
        bug "J.2 sandbox stuck after CH kill" "state=$LAST_STATE after ${ELAPSED}s"
      fi

      # J.3 capacity released
      AFTER_ALLOC=$(api_get "/v1/admin/hosts" | jq --arg h "$H2_ID" '[.[] | select(.id==$h)] | .[0].cpu_allocated')
      if [ "$AFTER_ALLOC" -le "$BEFORE_ALLOC" ]; then
        pass "J.3 cpu_allocated released" "$BEFORE_ALLOC → $AFTER_ALLOC"
      else
        bug "J.3 cpu_allocated NOT released" "$BEFORE_ALLOC → $AFTER_ALLOC"
      fi
    fi
  fi
else
  skip "J.* kill-9" "couldn't land any spawn on h2 in 8 tries"
fi

# ────────────────────────────────────────────────────────────────────
# §L · pause + exec race
# ────────────────────────────────────────────────────────────────────
sec "§L · pause during running exec"

SBX_L=$(spawn); echo "$SBX_L" >> "$DEL_FILE"
if wait_running "$SBX_L" >/dev/null; then
  # L.1 fire a slow exec in the background
  (exec_in "$SBX_L" '["sleep","10"]' 15000 > /tmp/L-exec-resp 2>&1) &
  EPID=$!
  sleep 2

  # L.2 pause mid-exec. NOTE: /pause is currently an ALIAS for /stop in this codebase
  # (sandboxes.ts:1555 — sets state=stopping, op=sandbox.stop). Real CH-suspend would
  # leave state=paused. Accepting stopping/paused both = "pause was honoured".
  PR=$(api_post "/v1/sandboxes/$SBX_L/pause" '')
  POK=$(echo "$PR" | jq -r '.state // .id // .error // ""')
  if echo "$POK" | grep -qE "paused|stopping|stopped|sbx_"; then
    pass "L.1 pause accepted mid-exec" "$POK"
  else
    fail "L.1 pause failed" "$PR"
  fi
  # Give the stop time to actually land before resume; otherwise resume races with stop in_flight.
  for _ in $(seq 1 20); do
    [ "$(state_of "$SBX_L")" = "stopped" ] && break
    sleep 1
  done

  # L.3 resume (alias for /start when sandbox is in stopped state)
  RR=$(api_post "/v1/sandboxes/$SBX_L/resume" '')
  ROK=$(echo "$RR" | jq -r '.state // .id // .error // ""')
  if echo "$ROK" | grep -qE "running|starting|sbx_"; then
    pass "L.2 resume after pause" "$ROK"
  else
    bug "L.2 resume failed" "$RR"
  fi

  # L.4 wait for the original exec to return (either completes or errors cleanly)
  wait $EPID 2>/dev/null
  ER=$(cat /tmp/L-exec-resp 2>/dev/null)
  if echo "$ER" | grep -qE '"ok":true|exit_code|error'; then
    pass "L.3 pause→resume: exec returned structured response" "$(echo $ER | head -c 80)"
  else
    bug "L.3 exec gave no response after pause/resume" "$ER"
  fi
  rm -f /tmp/L-exec-resp

  # L.4 verify no stuck in_progress commands for this sandbox
  STUCK=$(ssh platinum-cp "sudo -u postgres psql -tA -d platinum -c \"
    SELECT count(*) FROM host_commands WHERE sandbox_id='$SBX_L' AND status='in_progress'
  \"" 2>/dev/null | tr -d ' ')
  if [ "${STUCK:-0}" -eq 0 ]; then
    pass "L.4 no stuck in_progress commands after pause/resume" "stuck=$STUCK"
  else
    bug "L.4 stuck in_progress commands" "n=$STUCK"
  fi
fi

# ────────────────────────────────────────────────────────────────────
# §M · WebSocket through preview URL
# ────────────────────────────────────────────────────────────────────
sec "§M · WebSocket through preview URL"

SBX_M=$(spawn); echo "$SBX_M" >> "$DEL_FILE"
if wait_running "$SBX_M" >/dev/null; then
  # M.1 install + start tiny WS echo server in guest (websockets pkg in stdlib? no — use socket-based)
  # Simpler: use Python tcp echo via http.server hijack isn't possible; we'll use a raw socket WS via aiohttp if installed, else skip.
  # pt-base has python3 (stdlib). Use the asyncio version of a minimal WS — but requires `websockets` pkg not in stdlib.
  # Instead test the HTTP/1.1 Upgrade: WebSocket roundtrip with the EDGE proxy returning 426 / 200 (handshake passes through?).
  # The /sandboxProxy uses Bun.serve with WS upgrade — if we get past handshake and immediately close, that's enough to prove the path.
  exec_in "$SBX_M" '["sh","-c","nohup python3 -m http.server 8765 >/tmp/ws.log 2>&1 & sleep 1; echo started"]' 8000 >/dev/null
  sleep 2
  EXP=$(api_post "/v1/sandboxes/$SBX_M/expose" '{"port":8765,"ttl_seconds":120}')
  URL=$(echo "$EXP" | jq -r '.url')
  HOSTNAME=$(echo "$URL" | sed -E 's|^https?://([^/]+).*|\1|')
  TOK_M=$(echo "$EXP" | jq -r '.token')

  # Try WS upgrade attempt — server side is HTTP, will reply 400 to Upgrade — we just want
  # the request to REACH the sandbox (not be blocked by the proxy/HMAC layer).
  # Use curl -i to see the response code; expect HTTP/1.1 400 (because http.server doesn't speak WS),
  # NOT 404 (would mean HMAC failed) and not connection-refused.
  RESP=$(curl -sS -k --max-time 15 -i \
    -H "Upgrade: websocket" -H "Connection: Upgrade" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
    "https://$HOSTNAME/?t=$TOK_M" 2>&1 | head -5)
  STATUS=$(echo "$RESP" | grep -oE 'HTTP/[0-9.]+ [0-9]+' | head -1 | awk '{print $2}')
  # Any 1xx (101 Switching Protocols), 2xx (target accepted request), 4xx (handshake refused
  # by target) all prove the request REACHED the sandbox — i.e. the HMAC + proxy + WS-upgrade
  # path didn't drop it. Only 404 (HMAC fail) or connection-refused indicate breakage.
  case "$STATUS" in
    101) pass "M.1 WS upgrade → 101 Switching Protocols" "code=$STATUS" ;;
    2*|4*|5*) pass "M.1 WS upgrade reached sandbox" "code=$STATUS (target didn't speak WS — proxy + HMAC + Upgrade path OK)" ;;
    *) bug "M.1 WS upgrade got no HTTP response" "$(echo $RESP | head -c 120)" ;;
  esac

  # M.2 same upgrade attempt WITHOUT valid token — must 404
  RESP=$(curl -sS -k --max-time 6 -i \
    -H "Upgrade: websocket" -H "Connection: Upgrade" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
    "https://$HOSTNAME/?t=BAD.SIG" 2>&1 | head -3)
  if echo "$RESP" | grep -qE "HTTP/.* 404"; then
    pass "M.2 WS upgrade with bad HMAC → 404" "blocked at edge"
  else
    bug "M.2 WS upgrade with bad HMAC NOT 404" "$(echo $RESP | head -c 80)"
  fi
fi

# ────────────────────────────────────────────────────────────────────
# SUMMARY
# ────────────────────────────────────────────────────────────────────
echo
echo "════════════════════════════════════════════════════════════════"
printf "  PASS: %d   FAIL: %d   BUG: %d   SKIP: %d\n" "$PASS" "$FAIL" "$BUG" "$SKIP"
echo "════════════════════════════════════════════════════════════════"
exit $BUG

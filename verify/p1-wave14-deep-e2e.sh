#!/usr/bin/env bash
# Wave 14 — DEEP feature coverage. wave13 covered auth + rebrand; this one
# covers every other user-facing flow: sandbox lifecycle (stop/start/fork/
# snapshot/restore/archive), templates (list/get/patch/build/delete), volumes
# (create/attach/detach/delete + host-pinning), exec edge cases (timeout/
# env/array vs string), files/share, webhooks (register + deliver), billing
# events, capacity refusal, plus admin paths (provider CRUD, host bootstrap,
# host state, pricing).
#
# Requirements:
#   PT_API_URL    base API url (default https://api.platinum.dev)
#   PT_ADMIN_TOK  ADMIN_TOKEN bearer
#
# Tests labelled BUG? are failures from a known gap we want to surface
# without breaking the run.

set -uo pipefail
API="${PT_API_URL:-https://api.platinum.dev}"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

ADMIN="${PT_ADMIN_TOK:?set PT_ADMIN_TOK}"
TS=$(date +%s)
RUN_ID="${TS}-$(openssl rand -hex 3)"
EMAIL_U="w14-u-${RUN_ID}@pt.test"
PW="Correctbatterystaple1!"

ssh platinum-cp 'sudo sed -i -e "s/^PT_SIGNUP_MODE=.*/PT_SIGNUP_MODE=open/" -e "s/^PT_SIGNUP_DOMAIN_ALLOWLIST=/#__TEST_SUSPENDED__PT_SIGNUP_DOMAIN_ALLOWLIST=/" /etc/platinum.env && sudo systemctl restart platinum-control-plane' >/dev/null 2>&1
sleep 3

PASS=0; FAIL=0; BUG=0
ok()  { printf "  \033[32mPASS\033[0m  %-65s %s\n" "$1" "$2"; PASS=$((PASS+1)); }
bad() { printf "  \033[31mFAIL\033[0m  %-65s %s\n" "$1" "$2"; FAIL=$((FAIL+1)); }
bug() { printf "  \033[33mBUG?\033[0m  %-65s %s\n" "$1" "$2"; BUG=$((BUG+1)); }
hr()  { printf "\n──── %s ────\n" "$1"; }

JAR=/tmp/pt-w14-${RUN_ID}.jar
trap "rm -f $JAR" EXIT

jget() { python3 -c "import json,sys
try: d=json.load(sys.stdin)
except: print(''); sys.exit()
try: v=eval('d'+'$1')
except: v=None
print(v if v is not None else '')" 2>/dev/null; }

api() { local m="$1" p="$2" b="${3:-}" j="${4:-}" h="${5:-}"
  local args=(-sS -X "$m" -H 'Origin: https://platinum.dev')
  [ -n "$b" ] && args+=(-H 'Content-Type: application/json' -d "$b")
  [ -n "$j" ] && args+=(-b "$j" -c "$j")
  [ -n "$h" ] && args+=(-H "$h")
  curl --max-time 30 "${args[@]}" "$API$p"
}
api_status() { local m="$1" p="$2" b="${3:-}" j="${4:-}" h="${5:-}"
  local args=(-sS -X "$m" -H 'Origin: https://platinum.dev' -o /dev/null -w '%{http_code}')
  [ -n "$b" ] && args+=(-H 'Content-Type: application/json' -d "$b")
  [ -n "$j" ] && args+=(-b "$j" -c "$j")
  [ -n "$h" ] && args+=(-H "$h")
  curl --max-time 30 "${args[@]}" "$API$p"
}

# Sign up our test user
api POST /api/auth/sign-up/email "{\"email\":\"$EMAIL_U\",\"password\":\"$PW\",\"name\":\"W14\"}" "$JAR" >/dev/null
USER=$(api GET /v1/me '' "$JAR" | jget '["userId"]')
ORG=$(api GET /v1/me '' "$JAR" | jget '["orgId"]')
[ -n "$USER" ] && [ -n "$ORG" ] && echo "▶ test user signed up · user=$USER  org=$ORG" || { echo "FAIL signup"; exit 1; }

# Mint an api key so we can exercise the bearer path too
KEY=$(api POST /v1/auth/api-keys '{"name":"w14","scopes":["*"]}' "$JAR" | jget '["token"]')
case "$KEY" in pt_live_*) echo "▶ api key minted: ${KEY:0:20}…" ;;
                       *) echo "FAIL key mint"; exit 1 ;;
esac
KEY_AUTH="Authorization: Bearer $KEY"

# Helper: spawn an ephemeral sandbox + wait for running. Echoes the id.
spawn_wait() {
  local body="$1" jarh="${2:-$JAR}"
  local res sid
  res=$(api POST /v1/sandboxes "$body" "$jarh")
  sid=$(echo "$res" | jget '["id"]')
  case "$sid" in sbx_*) ;;
                     *) echo ""; return ;;
  esac
  # Total wait budget: up to ~90 s. Warm-pool claims hit "running" in
  # <2 s; cold-boot (volume attach, snapshot restore, fresh template)
  # can take 30–60 s especially when virtio-fs needs to mount.
  # Budget: ~120s. Volume cold-boot + virtio-fs mount can climb past 60s
  # under contention (warm pool refill is in flight, etc.).
  for i in 1 1 1 2 2 3 3 5 5 10 10 15 15 20 20; do
    local st
    st=$(api GET "/v1/sandboxes/$sid" '' "$jarh" | jget '["state"]')
    [ "$st" = "running" ] && { echo "$sid"; return; }
    [ "$st" = "failed-start" ] && { echo ""; return; }
    sleep "$i"
  done
  # Returns the sid even if not running so caller can inspect / debug,
  # but only echoes empty on failed-start (above).
  echo "$sid"
}

# ──────────────────────────────────────────────────────────────────────
hr "§A · sandbox lifecycle (spawn → exec → stop → start → fork → delete)"
SBX=$(spawn_wait '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"persistent","metadata":{"name":"w14-lifecycle"}}')
[ -n "$SBX" ] && ok "A.1 spawn persistent" "$SBX" || { bad "A.1 spawn persistent" ""; exit 1; }

# Spawn was probably warm-claimed → state should be running already.
STATE=$(api GET "/v1/sandboxes/$SBX" '' "$JAR" | jget '["state"]')
[ "$STATE" = "running" ] && ok "A.2 running on arrival" "" || bad "A.2 running on arrival" "state=$STATE"

# Exec roundtrip
RES=$(api POST "/v1/sandboxes/$SBX/exec" '{"cmd":["sh","-c","uname -m; echo $$"],"timeout_ms":5000}' "$JAR")
OUT=$(echo "$RES" | jget '["result"]["stdout"]')
[ -n "$OUT" ] && ok "A.3 exec returns uname + pid" "$(echo $OUT | tr '\n' ' ')" || bad "A.3 exec returns uname" "$RES"

# Stop
STOP=$(api POST "/v1/sandboxes/$SBX/stop" '{}' "$JAR")
ST=$(echo "$STOP" | jget '["state"]')
[ "$ST" = "stopping" ] || [ "$ST" = "stopped" ] && ok "A.4 stop accepted" "state=$ST" || bad "A.4 stop accepted" "got: $STOP"
sleep 3
ST=$(api GET "/v1/sandboxes/$SBX" '' "$JAR" | jget '["state"]')
[ "$ST" = "stopped" ] && ok "A.5 stopped within 3s" "" || bug "A.5 stopped within 3s" "state=$ST"

# Start (resume from stop-snap)
START=$(api POST "/v1/sandboxes/$SBX/start" '{}' "$JAR")
ST=$(echo "$START" | jget '["state"]')
[ "$ST" = "starting" ] || [ "$ST" = "running" ] && ok "A.6 start accepted" "state=$ST" || bad "A.6 start accepted" "got: $START"
for i in 1 1 2 2 3 5; do
  ST=$(api GET "/v1/sandboxes/$SBX" '' "$JAR" | jget '["state"]')
  [ "$ST" = "running" ] && break
  sleep "$i"
done
[ "$ST" = "running" ] && ok "A.7 resumed running" "" || bug "A.7 resumed running" "state=$ST"

# Fork (snapshot + clone)
FORK=$(api POST "/v1/sandboxes/$SBX/fork" '{"cpu":1,"ram_mb":256,"disk_gb":2}' "$JAR")
SBX_FORK=$(echo "$FORK" | jget '["id"]')
case "$SBX_FORK" in sbx_*) ok "A.8 fork minted" "$SBX_FORK" ;;
                       *) bug "A.8 fork minted" "got: $FORK" ;;
esac

# Direct DELETE
api DELETE "/v1/sandboxes/$SBX" '' "$JAR" >/dev/null
[ -n "$SBX_FORK" ] && api DELETE "/v1/sandboxes/$SBX_FORK" '' "$JAR" >/dev/null

# Verify state=deleted
sleep 2
ST=$(api GET "/v1/sandboxes/$SBX" '' "$JAR" | jget '["state"]')
case "$ST" in deleted|stopping|"") ok "A.9 deleted" "state=$ST" ;;
                                *) bug "A.9 deleted" "state=$ST" ;;
esac

# ──────────────────────────────────────────────────────────────────────
hr "§B · templates"
TPL=$(api GET /v1/templates '' "$JAR")
N=$(echo "$TPL" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$N" -gt 0 ] && ok "B.1 list global+org templates (n=$N)" "" || bad "B.1 list templates" "$TPL"

# Verify build_logs was STRIPPED from list (perf fix from earlier commit)
HAS_LOGS=$(echo "$TPL" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(any("buildLogs" in r for r in d))')
[ "$HAS_LOGS" = "False" ] && ok "B.2 list doesn't ship build_logs (perf)" "" \
  || bad "B.2 list doesn't ship build_logs (perf)" "buildLogs leaked"

# GET single template returns full row WITH build_logs
ID=$(echo "$TPL" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d[0]["id"])')
DETAIL=$(api GET "/v1/templates/$ID" '' "$JAR")
HAS_FULL=$(echo "$DETAIL" | python3 -c 'import json,sys;d=json.load(sys.stdin);print("buildLogs" in d)')
[ "$HAS_FULL" = "True" ] && ok "B.3 detail GET includes build_logs" "" \
  || bad "B.3 detail GET includes build_logs" "$DETAIL"

# Spawning with nonexistent template → 400
BAD=$(api_status POST /v1/sandboxes '{"template":"does-not-exist","cpu":1,"ram_mb":256,"disk_gb":2}' "$JAR")
case "$BAD" in 4*) ok "B.4 spawn with bogus template → 4xx" "$BAD" ;;
                *) bad "B.4 spawn with bogus template → 4xx" "got: $BAD" ;;
esac

# ──────────────────────────────────────────────────────────────────────
hr "§C · volumes"
VOL=$(api POST /v1/volumes '{"size_gb":1,"mount_path":"/mnt/w14"}' "$JAR")
VID=$(echo "$VOL" | jget '["id"]')
case "$VID" in vol_*) ok "C.1 create volume" "$VID" ;;
                  *) bad "C.1 create volume" "$VOL" ;;
esac

LIST=$(api GET /v1/volumes '' "$JAR")
FOUND=$(echo "$LIST" | python3 -c "import json,sys;d=json.load(sys.stdin);print(any(v.get('id')=='$VID' for v in d))")
[ "$FOUND" = "True" ] && ok "C.2 volume in list" "" || bad "C.2 volume in list" "$LIST"

# Spawn with the volume attached
SBX_V=$(spawn_wait "{\"template\":\"pt-base\",\"cpu\":1,\"ram_mb\":256,\"disk_gb\":2,\"type\":\"ephemeral\",\"volume_ids\":[\"$VID\"]}")
[ -n "$SBX_V" ] && ok "C.3 sandbox spawn with volume" "$SBX_V" || bug "C.3 sandbox spawn with volume" ""

# Verify mountpoint inside guest
if [ -n "$SBX_V" ]; then
  MNT=$(api POST "/v1/sandboxes/$SBX_V/exec" '{"cmd":["sh","-c","mount | grep w14; df -h /mnt/w14 2>&1 | tail -1"],"timeout_ms":5000}' "$JAR" | jget '["result"]["stdout"]')
  [ -n "$MNT" ] && ok "C.4 volume mounted in guest" "$(echo $MNT | head -c 60)" || bug "C.4 volume mounted" ""
  api DELETE "/v1/sandboxes/$SBX_V" '' "$JAR" >/dev/null
  sleep 1
fi

# Delete volume (refused if still attached)
DEL=$(api_status DELETE "/v1/volumes/$VID" '' "$JAR")
case "$DEL" in 200|204) ok "C.5 delete unattached volume" "$DEL" ;;
                    *) bug "C.5 delete unattached volume" "$DEL" ;;
esac

# ──────────────────────────────────────────────────────────────────────
hr "§D · snapshots"
SBX_S=$(spawn_wait '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"persistent"}')
if [ -n "$SBX_S" ]; then
  # Mutate state in guest before snapshot so we can verify restore works
  api POST "/v1/sandboxes/$SBX_S/exec" '{"cmd":["sh","-c","echo before-snap > /tmp/marker"]}' "$JAR" >/dev/null
  SNAP=$(api POST "/v1/sandboxes/$SBX_S/snapshot" '{}' "$JAR")
  SID=$(echo "$SNAP" | jget '["id"]')
  SIZE=$(echo "$SNAP" | jget '["size_bytes"]')
  case "$SID" in snap_*) ok "D.1 snapshot minted" "$SID ($((SIZE/1024/1024)) MB)" ;;
                     *) bug "D.1 snapshot minted" "$SNAP" ;;
  esac

  # Snapshot is SYNCHRONOUS — the POST blocks until manifest is on disk +
  # signed. No `state` field exists; if SID came back, it's ready. The
  # follow-up just confirms it surfaces in the per-sandbox list.
  if [ -n "$SID" ]; then
    HAS=$(api GET "/v1/sandboxes/$SBX_S/snapshots" '' "$JAR" | python3 -c "import json,sys;d=json.load(sys.stdin);print(any(x.get('id')=='$SID' for x in d))")
    [ "$HAS" = "True" ] && ok "D.2 snapshot in per-sandbox list" "" || bad "D.2 snapshot in per-sandbox list" ""

    if true; then  # always-true branch (was state=ready guard)
      CLONE=$(api POST "/v1/sandboxes/$SBX_S/clone" "{\"snapshot_id\":\"$SID\"}" "$JAR")
      SBX_CLONE=$(echo "$CLONE" | jget '["id"]')
      case "$SBX_CLONE" in sbx_*) ok "D.3 clone from snapshot" "$SBX_CLONE" ;;
                              *) bug "D.3 clone from snapshot" "$CLONE" ;;
      esac
      if [ -n "$SBX_CLONE" ]; then
        for i in 1 2 3 5; do
          ST=$(api GET "/v1/sandboxes/$SBX_CLONE" '' "$JAR" | jget '["state"]')
          [ "$ST" = "running" ] && break
          sleep "$i"
        done
        if [ "$ST" = "running" ]; then
          MARK=$(api POST "/v1/sandboxes/$SBX_CLONE/exec" '{"cmd":["cat","/tmp/marker"],"timeout_ms":5000}' "$JAR" | jget '["result"]["stdout"]')
          [ "$MARK" = "before-snap" ] && ok "D.4 clone inherits pre-snap fs" "" || bug "D.4 clone inherits pre-snap fs" "marker=$MARK"
        fi
        api DELETE "/v1/sandboxes/$SBX_CLONE" '' "$JAR" >/dev/null
      fi
      # Delete the snapshot — endpoint is /v1/sandboxes/:id/snapshots/:snapId
      DEL=$(api_status DELETE "/v1/sandboxes/$SBX_S/snapshots/$SID" '' "$JAR")
      case "$DEL" in 200|204) ok "D.5 delete snapshot" "$DEL" ;;
                          *) bug "D.5 delete snapshot" "$DEL" ;;
      esac
    fi
  fi
  api DELETE "/v1/sandboxes/$SBX_S" '' "$JAR" >/dev/null
fi

# ──────────────────────────────────────────────────────────────────────
hr "§E · exec edge cases"
SBX_E=$(spawn_wait '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"ephemeral","envVars":{"MY_VAR":"hello-w14"}}')
if [ -n "$SBX_E" ]; then
  # env var injection
  V=$(api POST "/v1/sandboxes/$SBX_E/exec" '{"cmd":["sh","-c","echo $MY_VAR"],"timeout_ms":5000}' "$JAR" | jget '["result"]["stdout"]')
  [ "$V" = "hello-w14" ] && ok "E.1 envVars injected" "" || bug "E.1 envVars injected" "got: $V"

  # cmd as string (auto-wrapped in sh -c)
  V=$(api POST "/v1/sandboxes/$SBX_E/exec" '{"cmd":"echo string-form && echo two","timeout_ms":5000}' "$JAR" | jget '["result"]["stdout"]')
  echo "$V" | grep -q "string-form" && ok "E.2 cmd as string auto-wrapped" "" || bad "E.2 cmd as string auto-wrapped" "got: $V"

  # nonexistent binary → exit 127 OR error string
  R=$(api POST "/v1/sandboxes/$SBX_E/exec" '{"cmd":["/nonexistent/binary"],"timeout_ms":5000}' "$JAR")
  EC=$(echo "$R" | jget '["result"]["exit_code"]')
  OK=$(echo "$R" | jget '["result"]["ok"]')
  case "$EC" in 127|-1) ok "E.3 nonexistent binary → exit 127" "" ;;
                     *) [ "$OK" = "False" ] && ok "E.3 nonexistent binary errored" "ok=False" || bad "E.3 nonexistent binary" "exit=$EC ok=$OK" ;;
  esac

  # timeout enforcement
  R=$(api POST "/v1/sandboxes/$SBX_E/exec" '{"cmd":["sleep","5"],"timeout_ms":500}' "$JAR")
  OK=$(echo "$R" | jget '["result"]["ok"]')
  ERR=$(echo "$R" | jget '["result"]["error"]')
  [ "$OK" = "False" ] && [ -n "$ERR" ] && ok "E.4 timeout enforced" "$ERR" || bad "E.4 timeout enforced" "$R"

  api DELETE "/v1/sandboxes/$SBX_E" '' "$JAR" >/dev/null
fi

# ──────────────────────────────────────────────────────────────────────
hr "§F · files/share API"
# skipWarmPool=true forces cold-boot so virtio-fs is attached (the warm-pool
# trade-off is no in-VM /mnt/pt-share; this section needs it).
SBX_F=$(spawn_wait '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"ephemeral","skipWarmPool":true}')
if [ -n "$SBX_F" ]; then
  # Upload via POST /share/put (not PUT — Hono routes it as POST).
  PUT_R=$(curl -sS --max-time 10 -X POST -H 'Origin: https://platinum.dev' -H 'Content-Type: text/plain' \
    -b "$JAR" -c "$JAR" --data-binary 'hello from w14' \
    -o /dev/null -w '%{http_code}' \
    "$API/v1/sandboxes/$SBX_F/share/put?path=hello.txt")
  case "$PUT_R" in 200|201|204) ok "F.1 PUT small file to share" "$PUT_R" ;;
                              *) bad "F.1 PUT small file to share" "$PUT_R" ;;
  esac

  # Verify file is visible inside the guest at /mnt/pt-share/. virtiofsd
  # exports <jailDir>/share with the FS tag `pt-share`; the rootfs's
  # pt-init insmods virtiofs.ko + `mount -t virtiofs pt-share …` so
  # the same file you PUT via the host-side share API is readable in-guest.
  CONTENT=$(api POST "/v1/sandboxes/$SBX_F/exec" '{"cmd":["cat","/mnt/pt-share/hello.txt"],"timeout_ms":5000}' "$JAR" | jget '["result"]["stdout"]')
  [ "$CONTENT" = "hello from w14" ] && ok "F.2 share visible inside guest" "" || bad "F.2 share visible inside guest" "got: $CONTENT"

  # Read it back via /share/get
  GOT=$(curl -sS --max-time 10 -b "$JAR" "$API/v1/sandboxes/$SBX_F/share/get?path=hello.txt")
  [ "$GOT" = "hello from w14" ] && ok "F.3 GET reads share back" "" || bad "F.3 GET reads share back" "got: $GOT"

  # List
  LST=$(api GET "/v1/sandboxes/$SBX_F/share/list?path=" '' "$JAR")
  FOUND=$(echo "$LST" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin); rows=d.get("entries",d) if isinstance(d,dict) else d
    print(any(x.get("name")=="hello.txt" for x in rows))
except: print("err")' 2>/dev/null)
  [ "$FOUND" = "True" ] && ok "F.4 share/list shows file" "" || bug "F.4 share/list shows file" "$LST"

  # Delete via API. Verify via the canonical host-side /share/list — that's
  # instantly consistent with the host filesystem. (In-guest ls is bounded
  # by virtiofsd's --cache=auto dentry TTL and would force a vague sleep.)
  api DELETE "/v1/sandboxes/$SBX_F/share/delete?path=hello.txt" '' "$JAR" >/dev/null
  AFTER=$(api GET "/v1/sandboxes/$SBX_F/share/list?path=" '' "$JAR")
  GONE=$(echo "$AFTER" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin); rows=d.get("entries",d) if isinstance(d,dict) else d
    print(not any(x.get("name")=="hello.txt" for x in rows))
except: print("err")' 2>/dev/null)
  [ "$GONE" = "True" ] && ok "F.5 share delete removes file" "" || bug "F.5 share delete removes file" "got: $AFTER"

  api DELETE "/v1/sandboxes/$SBX_F" '' "$JAR" >/dev/null
fi

# ──────────────────────────────────────────────────────────────────────
hr "§G · webhooks"
WHOOK_URL="https://httpbin.org/post"   # public echo endpoint
W=$(api POST /v1/webhooks "{\"url\":\"$WHOOK_URL\",\"events\":[\"sandbox.created\",\"sandbox.deleted\"]}" "$JAR")
WID=$(echo "$W" | jget '["id"]')
case "$WID" in whk_*|wh_*) ok "G.1 register webhook" "$WID" ;;
                        *) bug "G.1 register webhook" "$W" ;;
esac

# Trigger by spawning a sandbox + immediately deleting it
SBX_W=$(spawn_wait '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"ephemeral"}')
[ -n "$SBX_W" ] && api DELETE "/v1/sandboxes/$SBX_W" '' "$JAR" >/dev/null

sleep 4
DELIV=$(api GET "/v1/webhooks/$WID/deliveries" '' "$JAR")
N=$(echo "$DELIV" | python3 -c 'import json,sys
try: print(len(json.load(sys.stdin)))
except: print(0)')
[ "$N" -ge 1 ] && ok "G.2 webhook deliveries recorded (n=$N)" "" || bug "G.2 webhook deliveries recorded" "$DELIV"

# Cleanup webhook
[ -n "$WID" ] && api DELETE "/v1/webhooks/$WID" '' "$JAR" >/dev/null

# ──────────────────────────────────────────────────────────────────────
hr "§H · capacity enforcement"
# Request a sandbox MUCH bigger than any single host. /v1/capacity tells us
# the largest single-host vCPU; ask for 2x that.
MAX_CPU=$(api GET /v1/capacity '' '' "$KEY_AUTH" | jget '["cpu"]["maxOneHost"]')
TRY=$((MAX_CPU * 2 + 1))
[ "$MAX_CPU" -le 0 ] && TRY=1024  # no host data → ask outrageous
ST=$(api_status POST /v1/sandboxes "{\"template\":\"pt-base\",\"cpu\":$TRY,\"ram_mb\":256,\"disk_gb\":2}" "$JAR")
case "$ST" in 400|503) ok "H.1 oversized spawn → 4xx/503 (try cpu=$TRY)" "$ST" ;;
                    *) bad "H.1 oversized spawn rejected" "got: $ST" ;;
esac

# ──────────────────────────────────────────────────────────────────────
hr "§I · billing events"
# Spawn → wait ~70s for one billing sampler tick → check usage roll-up
SBX_B=$(spawn_wait '{"template":"'"$TPL"'","cpu":1,"ram_mb":256,"disk_gb":2,"type":"ephemeral"}')
if [ -n "$SBX_B" ]; then
  USAGE_BEFORE=$(api GET '/v1/billing/usage' '' "$JAR" | jget '["total_micros"]')
  echo "  (waiting 70s for billing sampler tick…)"
  sleep 70
  USAGE_AFTER=$(api GET '/v1/billing/usage' '' "$JAR" | jget '["total_micros"]')
  if [ -n "$USAGE_AFTER" ] && [ "$USAGE_AFTER" -gt "${USAGE_BEFORE:-0}" ]; then
    ok "I.1 billing usage accrued (Δ=$((USAGE_AFTER - ${USAGE_BEFORE:-0})) µ$)" ""
  else
    bug "I.1 billing usage accrued" "before=$USAGE_BEFORE after=$USAGE_AFTER"
  fi
  api DELETE "/v1/sandboxes/$SBX_B" '' "$JAR" >/dev/null
fi

# ──────────────────────────────────────────────────────────────────────
hr "§J · admin paths"
# host bootstrap mint
MINT=$(api POST /v1/admin/hosts/bootstrap-tokens '{"label":"w14-mint","region":"test-region","ttl_seconds":3600}' '' "Authorization: Bearer $ADMIN")
TID=$(echo "$MINT" | jget '["id"]')
PLAINTEXT=$(echo "$MINT" | jget '["token_returned_once"]')
case "$TID" in htok_*) ok "J.1 bootstrap token minted" "$TID" ;;
                    *) bad "J.1 bootstrap token minted" "$MINT" ;;
esac
case "$PLAINTEXT" in htok_*) ok "J.2 plaintext returned (htok_ prefix)" "${PLAINTEXT:0:15}…" ;;
                          *) bad "J.2 plaintext returned" "got: $PLAINTEXT" ;;
esac
# Revoke
[ -n "$TID" ] && api DELETE "/v1/admin/hosts/bootstrap-tokens/$TID" '' '' "Authorization: Bearer $ADMIN" >/dev/null

# Host pricing edit
HOST_ID=$(api GET /v1/admin/hosts '' '' "Authorization: Bearer $ADMIN" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
P=$(api PATCH "/v1/admin/hosts/$HOST_ID/pricing" '{"pricePerHourCents":123,"providerSku":"w14-sku"}' '' "Authorization: Bearer $ADMIN")
NEW=$(echo "$P" | jget '["pricePerHourCents"]')
[ "$NEW" = "123" ] && ok "J.3 admin pricing PATCH" "" || bad "J.3 admin pricing PATCH" "$P"
# Restore
api PATCH "/v1/admin/hosts/$HOST_ID/pricing" '{"pricePerHourCents":0,"providerSku":""}' '' "Authorization: Bearer $ADMIN" >/dev/null

# Host state change
HOST_ST_BEFORE=$(api GET /v1/admin/hosts '' '' "Authorization: Bearer $ADMIN" | python3 -c "import json,sys;d=json.load(sys.stdin);print(next(h['state'] for h in d if h['id']=='$HOST_ID'))")
api POST "/v1/admin/hosts/$HOST_ID/state" '{"state":"draining"}' '' "Authorization: Bearer $ADMIN" >/dev/null
HOST_ST_AFTER=$(api GET /v1/admin/hosts '' '' "Authorization: Bearer $ADMIN" | python3 -c "import json,sys;d=json.load(sys.stdin);print(next(h['state'] for h in d if h['id']=='$HOST_ID'))")
[ "$HOST_ST_AFTER" = "draining" ] && ok "J.4 host state → draining" "" || bad "J.4 host state → draining" "got: $HOST_ST_AFTER"
api POST "/v1/admin/hosts/$HOST_ID/state" "{\"state\":\"$HOST_ST_BEFORE\"}" '' "Authorization: Bearer $ADMIN" >/dev/null

# Org admin: list + gpu toggle
ORG_LIST=$(api GET /internal/admin/orgs.json '' '' "Authorization: Bearer $ADMIN")
N=$(echo "$ORG_LIST" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$N" -ge 2 ] && ok "J.5 admin orgs.json (n=$N)" "" || bad "J.5 admin orgs.json" "$ORG_LIST"

# Spend
SPEND=$(api GET /v1/admin/spend '' '' "Authorization: Bearer $ADMIN")
LIFETIME=$(echo "$SPEND" | jget '["total_lifetime_usd"]')
[ -n "$LIFETIME" ] && ok "J.6 admin spend roll-up" "lifetime=\$$LIFETIME" || bad "J.6 admin spend roll-up" "$SPEND"

# ──────────────────────────────────────────────────────────────────────
hr "§K · adversarial"
# SQL-injection-ish search param
SQLI=$(api_status GET "/internal/admin/sandboxes.json?q=%27%20OR%201%3D1%20--" '' '' "Authorization: Bearer $ADMIN")
[ "$SQLI" = "200" ] && ok "K.1 SQL-injection-ish q param safe" "$SQLI" || bad "K.1 SQL-injection-ish q safe" "$SQLI"

# Negative numbers in request body
NEG=$(api_status POST /v1/sandboxes '{"template":"'"$TPL"'","cpu":-1,"ram_mb":-256,"disk_gb":-2}' "$JAR")
case "$NEG" in 4*) ok "K.2 negative resources → 4xx" "$NEG" ;;
                *) bad "K.2 negative resources → 4xx" "got: $NEG" ;;
esac

# Org user trying to mint admin-only bootstrap token
ORG_MINT=$(api_status POST /v1/admin/hosts/bootstrap-tokens '{"label":"x"}' "$JAR")
case "$ORG_MINT" in 401|403) ok "K.3 org user → admin route = 4xx" "$ORG_MINT" ;;
                          *) bad "K.3 org user → admin route" "got: $ORG_MINT" ;;
esac

# Trying to spawn with another user's volume id (we don't have one to test; placeholder)
# Trying to use a revoked api key
api DELETE "/v1/auth/api-keys/$(api GET /v1/auth/api-keys '' "$JAR" | python3 -c "import json,sys;d=json.load(sys.stdin);print(next(k['id'] for k in d if k['name']=='w14'))")" '' "$JAR" >/dev/null
REVOKED=$(api_status GET /v1/me '' '' "$KEY_AUTH")
[ "$REVOKED" = "401" ] && ok "K.4 revoked api key → 401" "" || bad "K.4 revoked api key → 401" "$REVOKED"

# Excessive sandbox metadata (16 KiB cap from wave13's perf fix)
HUGE=$(python3 -c 'print("x"*20000)')
OVER=$(api_status POST /v1/sandboxes "{\"template\":\"pt-base\",\"cpu\":1,\"ram_mb\":256,\"disk_gb\":2,\"metadata\":{\"x\":\"$HUGE\"}}" "$JAR")
case "$OVER" in 400|413) ok "K.5 metadata >16 KiB rejected" "$OVER" ;;
                      *) bad "K.5 metadata >16 KiB rejected" "got: $OVER" ;;
esac

# ──────────────────────────────────────────────────────────────────────
hr "cleanup"
# Delete our test user (cleans cascade: sessions, accounts, memberships, etc.
# Sandboxes/keys/orgs left behind because FK is ON DELETE SET NULL or in
# org_pool; that's by design.)
api POST /api/auth/delete-user "{\"password\":\"$PW\"}" "$JAR" >/dev/null

echo "▶ re-closing signups + restoring domain allowlist"
ssh platinum-cp 'sudo sed -i -e "s/^PT_SIGNUP_MODE=.*/PT_SIGNUP_MODE=closed/" -e "s/^#__TEST_SUSPENDED__PT_SIGNUP_DOMAIN_ALLOWLIST=/PT_SIGNUP_DOMAIN_ALLOWLIST=/" /etc/platinum.env && sudo systemctl restart platinum-control-plane' >/dev/null 2>&1

echo
printf "════════════════════════════════════════════════════════════════\n"
printf "  PASS: %-3d  FAIL: %-3d  BUG?: %-3d\n" "$PASS" "$FAIL" "$BUG"
printf "════════════════════════════════════════════════════════════════\n"
[ "$FAIL" -eq 0 ] || exit 1

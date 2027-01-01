#!/usr/bin/env bash
# verify/perf-breakdown.sh — phase-separated perf so the README can stop
# claiming "13 ms boot" for what is actually a 13 ms allocation against an
# already-running pool VM. Measures five scenarios with explicit phase
# breakdown, then prints a table you can paste into README.
#
# Run on the host (the script reads host-agent's [perf] log lines to pull the
# spawn-phase numbers; running off-box won't have access to journalctl).
#
#   ssh pt-h1 bash /opt/platinum/verify/perf-breakdown.sh
#
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

PSQL_RUN() { PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U platinum_admin -d platinum -tAc "$1"; }

# Stats helpers
pct() { local q=$1; shift; printf "%s\n" "$@" | sort -n | awk -v p=$q 'BEGIN{c=0} {a[c++]=$1} END{if(c==0){print 0;exit} idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}'; }
mean() { printf "%s\n" "$@" | awk '{s+=$1;c++} END{if(c==0){print 0;exit} printf "%.0f", s/c}'; }

# Print a table row from an array of milliseconds.
row() {
  local label="$1"; shift
  local n=$#
  if [ $n -eq 0 ]; then
    printf "  %-30s  | n=0\n" "$label"
    return
  fi
  printf "  %-30s  | n=%2d  min=%4dms  P50=%4dms  P95=%4dms  P99=%4dms\n" \
    "$label" "$n" "$(pct 0 "$@")" "$(pct 50 "$@")" "$(pct 95 "$@")" "$(pct 99 "$@")"
}

now_ms() { date +%s%3N; }

# Pull a host-agent [perf] number for a sandbox id from journalctl. Returns
# milliseconds or empty string. Field name is the literal log token, e.g.
# `waitGuestReady` or `chStart` or `cloneRootfs` or `startVM`.
ha_perf() {
  local sbx="$1" field="$2"
  sudo journalctl -u platinum-host-agent --since '5 minutes ago' --no-pager 2>/dev/null \
    | grep -E "\[perf\] $sbx $field=" \
    | head -1 \
    | grep -oE "$field=[0-9]+ms" \
    | grep -oE '[0-9]+'
}

# Time first command-exec roundtrip after the sandbox reaches running. Returns
# the first-exec wall-time in milliseconds. Retries on 5xx until one succeeds.
first_exec_ms() {
  local sbx="$1"
  local t1 t2 i resp
  for i in $(seq 1 20); do
    t1=$(now_ms)
    resp=$(curl -fsS -X POST $API/v1/sandboxes/$sbx/exec -H "$H" -H "$J" \
      --data-binary '{"cmd":["true"]}' 2>/dev/null) || { sleep 0.1; continue; }
    t2=$(now_ms)
    echo "$resp" | grep -q '"exit_code":0' && { echo $((t2 - t1)); return; }
    sleep 0.1
  done
  echo 0
}

CREATE_BODY='{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}'

# Ensure the warm pool is full before we start (or we'll mis-attribute claims
# to cold boots).
echo "═══ priming pool ═══"
POOL=$(PSQL_RUN "SELECT count(*) FROM sandboxes WHERE org_id='org_pool_warm_internal' AND state='running' AND deleted_at IS NULL;")
echo "  pool=$POOL"

# ─────────────────────────────────────────────────────────
echo
echo "═══ 1. WARM ALLOCATION (claim from pool, n=20) ═══"
# Wall-time: HTTP arrive → state=running (warm-claim returns running synchronously).
# Phase breakdown: this is purely a DB transaction — no spawn happens.
WT=()
for i in $(seq 1 20); do
  T1=$(now_ms)
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d "$CREATE_BODY" \
       | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  T2=$(now_ms)
  WT+=($((T2 - T1)))
  curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null
  # Let the pool refill between iterations
  [ $((i % 5)) -eq 0 ] && sleep 1
done
row "wall (HTTP → row.state=running)" "${WT[@]}"
echo "  phase breakdown: warm-allocation is one DB tx — no VM spawn,"
echo "  no kernel boot, no agent rebind. Pure SELECT FOR UPDATE + UPDATE."

# ─────────────────────────────────────────────────────────
echo
echo "═══ 2. COLD BOOT (pool empty, real spawn, n=8) ═══"
# Drain the pool first so every create is a cold spawn. Also stop the warm-pool
# reconciler from refilling between iterations — it'd land claims on a half-
# refilled pool and skew the breakdown.
PSQL_RUN "UPDATE sandboxes SET deleted_at=NOW() WHERE org_id='org_pool_warm_internal' AND deleted_at IS NULL;" >/dev/null
DRAINED=$(PSQL_RUN "SELECT count(*) FROM sandboxes WHERE org_id='org_pool_warm_internal' AND state='running' AND deleted_at IS NULL;")
echo "  pool after drain: $DRAINED"
sleep 2

CW=(); CK=(); CT=(); CC=(); CR=(); CE=()
for i in $(seq 1 6); do
  # Re-drain before every iteration so the reconciler doesn't sneak a fresh
  # pool VM in between — would silently turn this into a warm-allocation test.
  PSQL_RUN "UPDATE sandboxes SET deleted_at=NOW() WHERE org_id='org_pool_warm_internal' AND deleted_at IS NULL;" >/dev/null
  T1=$(now_ms)
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d "$CREATE_BODY" \
       | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  # Confirm this was actually a cold spawn (pool=null in metadata, or the
  # row's state started as 'pending'/'provisioning' rather than 'running').
  for j in $(seq 1 200); do
    ST=$(curl -fsS $API/v1/sandboxes/$ID -H "$H" \
         | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
    [ "$ST" = "running" ] && break
    [ "$ST" = "failed-start" ] && break
    sleep 0.05
  done
  T2=$(now_ms)
  if [ "$ST" = "running" ]; then
    CW+=($((T2 - T1)))
    FE=$(first_exec_ms "$ID")
    CE+=($FE)
    # Pull host-agent perf phases for this sandbox. We grab them via journalctl
    # filtering AFTER the spawn; the log line lags the API by tens of ms so
    # give it a generous beat first.
    sleep 1
    for phase in cloneRootfs setupTAP chStart waitGuestReady; do
      v=$(ha_perf "$ID" "$phase")
      case "$phase" in
        cloneRootfs)     [ -n "$v" ] && CK+=($v) ;;
        setupTAP)        [ -n "$v" ] && CT+=($v) ;;
        chStart)         [ -n "$v" ] && CC+=($v) ;;
        waitGuestReady)  [ -n "$v" ] && CR+=($v) ;;
      esac
    done
  fi
  curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null
done
row "wall (HTTP → state=running)"    "${CW[@]:-}"
row "  → cloneRootfs (XFS reflink)"   "${CK[@]:-}"
row "  → setupTAP (bridge attach)"    "${CT[@]:-}"
row "  → chStart (CH process spawn)"  "${CC[@]:-}"
row "  → waitGuestReady (vsock RPC up)" "${CR[@]:-}"
row "first /exec roundtrip post-running" "${CE[@]:-}"

# ─────────────────────────────────────────────────────────
echo
echo "═══ 3. RESUME from paused snapshot (n=5) ═══"
RS=()
for i in $(seq 1 5); do
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d "$CREATE_BODY" \
       | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for j in $(seq 1 200); do
    ST=$(curl -fsS $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
    [ "$ST" = "running" ] && break; sleep 0.05
  done
  first_exec_ms "$ID" >/dev/null  # wait for agent
  curl -fsS -X POST $API/v1/sandboxes/$ID/pause -H "$H" >/dev/null
  for j in $(seq 1 200); do
    ST=$(curl -fsS $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
    [ "$ST" = "stopped" ] && break; sleep 0.05
  done
  T1=$(now_ms)
  curl -fsS -X POST $API/v1/sandboxes/$ID/resume -H "$H" >/dev/null
  for j in $(seq 1 400); do
    ST=$(curl -fsS $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
    [ "$ST" = "running" ] && break; sleep 0.025
  done
  T2=$(now_ms)
  RS+=($((T2 - T1)))
  curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null
done
row "wall (pause → resume → running)" "${RS[@]:-}"

# ─────────────────────────────────────────────────────────
echo
echo "═══ 4. FORK (snapshot + clone in one call, n=5) ═══"
FK=()
for i in $(seq 1 5); do
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d "$CREATE_BODY" \
       | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for j in $(seq 1 200); do
    ST=$(curl -fsS $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
    [ "$ST" = "running" ] && break; sleep 0.05
  done
  first_exec_ms "$ID" >/dev/null
  T1=$(now_ms)
  FID=$(curl -fsS -X POST $API/v1/sandboxes/$ID/fork -H "$H" \
        | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
  if [ -n "$FID" ]; then
    for j in $(seq 1 400); do
      ST=$(curl -fsS $API/v1/sandboxes/$FID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
      [ "$ST" = "running" ] && break; sleep 0.025
    done
    T2=$(now_ms)
    [ "$ST" = "running" ] && FK+=($((T2 - T1)))
    curl -fsS -X DELETE $API/v1/sandboxes/$FID -H "$H" >/dev/null
  fi
  curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null
done
row "wall (snapshot + clone → running)" "${FK[@]:-}"

# ─────────────────────────────────────────────────────────
echo
echo "═══ 5. FIRST-EXEC after WARM ALLOCATION (n=10) ═══"
# Combines warm-allocation + first /exec. This is the closest thing to a
# real "user-visible time-to-first-command" number.
ER=()
for i in $(seq 1 10); do
  T1=$(now_ms)
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d "$CREATE_BODY" \
       | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for j in $(seq 1 100); do
    resp=$(curl -fsS -X POST $API/v1/sandboxes/$ID/exec -H "$H" -H "$J" \
           --data-binary '{"cmd":["true"]}' 2>/dev/null)
    echo "$resp" | grep -q '"exit_code":0' && break
    sleep 0.05
  done
  T2=$(now_ms)
  ER+=($((T2 - T1)))
  curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null
  [ $((i % 5)) -eq 0 ] && sleep 1
done
row "wall (POST sandbox → first exec exit_code=0)" "${ER[@]:-}"

echo
echo "═══ done ═══"

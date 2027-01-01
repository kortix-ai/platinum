#!/usr/bin/env bash
# Quick perf snapshot to populate the README comparison table.
# Compared against CubeSandbox published numbers: P50 49ms, P99 59ms, 7.29 sbx/s single.
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer dev_admin_token_change_me"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

PSQL='PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U platinum_admin -d platinum'

# Reset
eval $PSQL -c "\"UPDATE sandboxes SET deleted_at=NOW() WHERE deleted_at IS NULL AND org_id != 'org_pool_warm_internal'; UPDATE hosts SET cpu_total=200, cpu_allocated=0, ram_allocated_mb=0, disk_allocated_gb=0 WHERE last_heartbeat > NOW()-INTERVAL '30 seconds';\"" >/dev/null
sleep 2
POOL=$(eval $PSQL -tAc "\"SELECT count(*) FROM sandboxes WHERE org_id='org_pool_warm_internal' AND state='running' AND deleted_at IS NULL;\"")
echo "pool=$POOL"

pct() { local q=$1; shift; printf "%s\n" "$@" | sort -n | awk -v p=$q "BEGIN{c=0} {a[c++]=\$1} END{idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}"; }
mean() { printf "%s\n" "$@" | awk "{s+=\$1;c++} END{printf \"%.1f\",s/c}"; }

# Quick warm-up: a few claims to make sure pool path is active
for i in 1 2 3; do
  curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' | xargs -I{} curl -fsS -X DELETE $API/v1/sandboxes/{} -H "$H" >/dev/null
done
sleep 2

echo
echo "═══ 1. SINGLE warm-pool create latency (n=30) ═══"
T=()
for i in $(seq 1 30); do
  T1=$(date +%s%N)
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null)
  T2=$(date +%s%N)
  if [ -n "$ID" ]; then
    T+=($((( T2 - T1 ) / 1000000 )))
    curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null 2>&1
  fi
  # allow pool to refill between claims
  [ $((i % 5)) -eq 0 ] && sleep 1
done
printf "  n=%d  min=%dms  avg=%sms  P50=%dms  P90=%dms  P95=%dms  P99=%dms  max=%dms\n" \
  ${#T[@]} $(pct 0 ${T[@]}) $(mean ${T[@]}) $(pct 50 ${T[@]}) $(pct 90 ${T[@]}) $(pct 95 ${T[@]}) $(pct 99 ${T[@]}) $(pct 100 ${T[@]})

echo
echo "═══ 2. 100 SEQUENTIAL create+delete (Cube target: 7.29 sbx/s, P50 49ms) ═══"
TT=()
START=$(date +%s%N)
for i in $(seq 1 100); do
  T1=$(date +%s%N)
  ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null || echo "")
  T2=$(date +%s%N)
  [ -n "$ID" ] && { TT+=($((( T2 - T1 ) / 1000000 ))); curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null 2>&1; }
done
END=$(date +%s%N)
WALL=$(awk -v ns=$((END-START)) "BEGIN{printf \"%.2f\", ns/1e9}")
N=${#TT[@]}
THP=$(awk -v n=$N -v t=$WALL "BEGIN{printf \"%.2f\", n/t}")
printf "  wall=%ss  ok=%d/100  throughput=%s sbx/s\n" $WALL $N $THP
printf "  min=%dms  avg=%sms  P50=%dms  P90=%dms  P95=%dms  P99=%dms  max=%dms\n" \
  $(pct 0 ${TT[@]}) $(mean ${TT[@]}) $(pct 50 ${TT[@]}) $(pct 90 ${TT[@]}) $(pct 95 ${TT[@]}) $(pct 99 ${TT[@]}) $(pct 100 ${TT[@]})

echo
echo "═══ 3. 10 PARALLEL claims (drains pool) ═══"
# refill pool
sleep 8
TMPF=$(mktemp)
START=$(date +%s%N)
for i in $(seq 1 10); do
  ( T1=$(date +%s%N)
    ID=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null || echo "")
    T2=$(date +%s%N)
    [ -n "$ID" ] && { echo "$((( T2 - T1 ) / 1000000 )) $ID" >> $TMPF; curl -fsS -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null 2>&1; }
  ) &
done
wait
END=$(date +%s%N)
T10=()
while read line; do
  T10+=($(echo $line | awk '{print $1}'))
done < $TMPF
WALL=$(awk -v ns=$((END-START)) "BEGIN{printf \"%.0f\", ns/1e6}")
printf "  wall=%dms  ok=%d/10\n" $WALL ${#T10[@]}
printf "  min=%dms  avg=%sms  P50=%dms  P95=%dms  P99=%dms  max=%dms\n" \
  $(pct 0 ${T10[@]}) $(mean ${T10[@]}) $(pct 50 ${T10[@]}) $(pct 95 ${T10[@]}) $(pct 99 ${T10[@]}) $(pct 100 ${T10[@]})
rm -f $TMPF

echo
echo "═══ 4. EXEC roundtrip latency (n=30) ═══"
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
for i in $(seq 1 30); do
  S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] && break; sleep 0.1
done
# Wait for invm-agent
for i in $(seq 1 30); do
  R=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
  echo "$R" | grep -q '"ok":true' && break; sleep 0.2
done
EX=()
for i in $(seq 1 30); do
  T1=$(date +%s%N)
  curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["echo","x"]}' >/dev/null
  T2=$(date +%s%N)
  EX+=($((( T2 - T1 ) / 1000000 )))
done
printf "  min=%dms  P50=%dms  P95=%dms  P99=%dms\n" $(pct 0 ${EX[@]}) $(pct 50 ${EX[@]}) $(pct 95 ${EX[@]}) $(pct 99 ${EX[@]})
curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null

echo
echo "═══ 5. STOP / START / ARCHIVE latency (n=3 each) ═══"
for tag in stop_start archive_unarchive; do
  TS=(); for trial in 1 2 3; do
    SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
    for i in $(seq 1 60); do
      S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
      [ "$S" = "running" ] && break; sleep 0.1
    done
    # wait for invm-agent
    for i in $(seq 1 30); do
      R=$(curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
      echo "$R" | grep -q '"ok":true' && break; sleep 0.2
    done

    T1=$(date +%s%N)
    curl -fsS -X POST $API/v1/sandboxes/$SBX/stop -H "$H" >/dev/null
    for i in $(seq 1 200); do
      S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
      [ "$S" = "stopped" ] && break; sleep 0.025
    done
    T2=$(date +%s%N)
    STOP_MS=$((( T2 - T1 ) / 1000000 ))

    if [ "$tag" = "archive_unarchive" ]; then
      T1=$(date +%s%N)
      curl -fsS -X POST $API/v1/sandboxes/$SBX/archive -H "$H" >/dev/null
      for i in $(seq 1 200); do
        S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
        [ "$S" = "archived" ] && break; sleep 0.025
      done
      T2=$(date +%s%N)
      ARCH_MS=$((( T2 - T1 ) / 1000000 ))
    fi

    T1=$(date +%s%N)
    curl -fsS -X POST $API/v1/sandboxes/$SBX/start -H "$H" >/dev/null
    for i in $(seq 1 600); do
      S=$(curl -fsS $API/v1/sandboxes/$SBX -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
      [ "$S" = "running" ] && break
      [ "$S" = "failed-start" ] && break
      sleep 0.025
    done
    T2=$(date +%s%N)
    START_MS=$((( T2 - T1 ) / 1000000 ))

    if [ "$tag" = "stop_start" ]; then
      TS+=("$STOP_MS,$START_MS")
    else
      TS+=("$STOP_MS,$ARCH_MS,$START_MS")
    fi
    curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "$H" >/dev/null
  done
  if [ "$tag" = "stop_start" ]; then
    echo "  stop+start (n=3): ${TS[*]}  (stop_ms,start_ms)"
  else
    echo "  stop+archive+start (n=3): ${TS[*]}  (stop_ms,archive_ms,start_ms)"
  fi
done

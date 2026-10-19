#!/bin/bash
# more-plan.sh: run LOAD.md §3 F (L22–L30, checks_load_more.py) on the load lane.
#   pass 0  every scenario once at TINY size (catches harness bugs in minutes, not hours)
#   pass 1+ every scenario at the lane's full size (meta.load_scale=large), ROUNDS times
# Shares the lane with time-plan.sh through /run/giga-lane.lock (lane-run): each item waits for
# the lock (up to WAIT s), so the two plans interleave item by item. Never on the twin or prod.
set -u
cd /opt/giga
set -a; . /etc/bench-suite.env; set +a
export GIGA_LOAD=1 GIGA_TARGETS=/opt/giga/targets.json
OUT=${OUT:-/var/lib/giga/load-more.jsonl}
LOG=${LOG:-/var/lib/giga/load-more.log}
ROUNDS=${ROUNDS:-2}
WAIT=${WAIT:-36000}
result=0
PLAN=${PLAN:-"load.fragmentation load.clock_and_timers load.autostop_wake_cycles load.long_connections load.s3_saturation load.density load.drain_under_load load.host_upgrade_roll load.thundering_herd"}
TINY="GIGA_LOAD_ROLL_BOXES_PER_HOST=1 GIGA_LOAD_ROLL_MIX_S=150 GIGA_LOAD_DENSITY_STOPPED_PER_HOST=4 GIGA_LOAD_DENSITY_RUNNING_PER_HOST=2 \
GIGA_LOAD_DENSITY_MIX_S=90 GIGA_LOAD_DENSITY_POOL=6 GIGA_LOAD_LC_BOXES=2 GIGA_LOAD_LC_WEBSOCKETS=40 GIGA_LOAD_LC_SSE=10 GIGA_LOAD_LC_HOLD_S=60 \
GIGA_LOAD_HERD_POOL=6 GIGA_LOAD_S3_BOXES_PER_HOST=2 GIGA_LOAD_FRAG_MAX_BOXES=12 GIGA_LOAD_DRAIN_POOL=6 GIGA_LOAD_DRAIN_MIX_S=180 \
GIGA_LOAD_WAKE_BOXES=3 GIGA_LOAD_WAKE_S=420 GIGA_LOAD_CLOCK_BOXES=3 GIGA_LOAD_CLOCK_CYCLES=2"
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

python3 -c "import json; t=json.load(open('$GIGA_TARGETS')); assert 'lane' in t" 2>/dev/null \
  || { log "no lane target: cannot prove scenarios (these need ≥2 hosts / their own CP)"; exit 2; }
log "plan on lane, rounds $ROUNDS (+ tiny pass 0): $PLAN"

run_item() {  # $1 = pass label, $2 = check, $3 = cap s, $4 = extra env
  local label="more-${2#load.}-$1" rc=75
  while [ "$rc" = 75 ]; do
    log "run $1 $2"
    env $4 /usr/local/bin/lane-run "$label" --wait "$WAIT" -- sh -c \
      "cd /opt/giga && timeout -s INT -k 300 $3 python3 -u giga.py run --target lane --cost destructive --check $2 --parallel 1 --out $OUT; rc=\$?; \
       python3 giga.py sweep --target lane --older-min 0; cleanup=\$?; \
       [ \"\$rc\" -eq 0 ] || exit \"\$rc\"; exit \"\$cleanup\"" >> "$LOG" 2>&1
    rc=$?
    log "done $1 $2 rc=$rc"
    [ "$rc" -eq 0 ] || [ "$rc" -eq 75 ] || result=1
    sleep 30
  done
}

for chk in $PLAN; do run_item p0 "$chk" 1800 "$TINY"; done
for round in $(seq 1 "$ROUNDS"); do
  for chk in $PLAN; do run_item "r$round" "$chk" 14400 ""; done
done
log "plan complete"
exit "$result"

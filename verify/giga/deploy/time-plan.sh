#!/bin/bash
# time-plan.sh: run LOAD.md §3 E (L16 soak, L17 chaos, L18 churn) and L3 prod_mix_open, each
# twice. On the load lane when targets.json has one (full scale: soak 6 h, churn 2 h), else on
# the twin in windows of at most 30 min (small scale), release gates first: the twin is taken
# only when no queued rating has priority <= 0, the lock is free and no suite / giga-bench slot
# starts within 35 min. Items are "check" or "check|VAR=val;VAR2=val" (values may hold commas).
set -u
cd /opt/giga
set -a; . /etc/bench-suite.env; set +a
export GIGA_LOAD=1 GIGA_TARGETS=/opt/giga/targets.json
OUT=${OUT:-/var/lib/giga/load-time.jsonl}
LOG=${LOG:-/var/lib/giga/load-time.log}
ROUNDS=${ROUNDS:-2}
result=0
TWIN_PLAN="load.prod_mix_open load.lifecycle_churn load.chaos|GIGA_CHAOS_FAULTS=a,c,f load.chaos|GIGA_CHAOS_FAULTS=b,e load.chaos|GIGA_CHAOS_FAULTS=d load.soak"
LANE_PLAN="load.prod_mix_open load.chaos load.lifecycle_churn load.soak"
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

lane=$(python3 -c "import json,sys; t=json.load(open('$GIGA_TARGETS')); print('lane' if 'lane' in t else '')" 2>/dev/null)
if [ -n "$lane" ] && [ -x /usr/local/bin/lane-run ]; then
  TARGET=lane; RUN="/usr/local/bin/lane-run"; CAP=${CAP:-30000}; PLAN=${PLAN:-$LANE_PLAN}
else
  TARGET=bench; RUN="/usr/local/bin/twin-run"; CAP=${CAP:-1800}; PLAN=${PLAN:-$TWIN_PLAN}
fi
log "target $TARGET via $RUN, cap ${CAP}s, rounds $ROUNDS, plan: $PLAN"

high_prio_waiting() {
  python3 - <<'PY'
import glob, json, sys
for f in glob.glob("/var/lib/bench-suite/queue/*.json"):
    try:
        if json.load(open(f)).get("priority", 5) <= 0:
            print(f.rsplit("/", 1)[1]); sys.exit(0)
    except Exception:
        pass
sys.exit(1)
PY
}
slot_soon() {  # a suite or giga-bench start within 35 min
  now=$(date +%s)
  for t in bench-suite.timer giga-bench.timer; do
    nx=$(systemctl show "$t" -p NextElapseUSecRealtime --value 2>/dev/null)
    [ -n "$nx" ] || continue
    ts=$(date -d "$nx" +%s 2>/dev/null) || continue
    [ $((ts - now)) -lt 2100 ] && [ $((ts - now)) -gt -60 ] && { echo "$t at $nx"; return 0; }
  done
  return 1
}

for round in $(seq 1 "$ROUNDS"); do
 for item in $PLAN; do
  chk=${item%%|*}; envs=""; [ "$item" != "$chk" ] && envs=${item#*|}
  rc=75
  while [ "$rc" = 75 ]; do   # 75 = the runner lost the race for the lock: wait and try again
    if [ "$TARGET" = bench ]; then
      while :; do
        if w=$(high_prio_waiting); then log "wait: release gate queued ($w)"; sleep 300; continue; fi
        if ! flock -n /run/bench-twin.lock true 2>/dev/null; then log "wait: twin held by $(cat /run/bench-twin.owner 2>/dev/null)"; sleep 300; continue; fi
        if s=$(slot_soon); then log "wait: $s"; sleep 300; continue; fi
        break
      done
    fi
    label="time-${chk#load.}"; [ -n "$envs" ] && label="$label-$(echo "${envs#*=}" | tr -cd 'a-z0-9')"
    log "run r$round $item"
    # SIGINT, not TERM: Python unwinds, so every fault's restore and the pool's cleanup run;
    # the dead-man timers on each machine restore anyway; then sweep whatever is left.
    env $(echo "$envs" | tr ';' ' ') $RUN "$label" --wait 60 -- sh -c \
      "cd /opt/giga && timeout -s INT -k 300 $CAP python3 -u giga.py run --target $TARGET --cost destructive --check $chk --parallel 1 --out $OUT; rc=\$?; \
       python3 giga.py sweep --target $TARGET --older-min 0; cleanup=\$?; \
       [ \"\$rc\" -eq 0 ] || exit \"\$rc\"; exit \"\$cleanup\"" >> "$LOG" 2>&1
    rc=$?
    log "done r$round $item rc=$rc"
    [ "$rc" -eq 0 ] || [ "$rc" -eq 75 ] || result=1
    sleep 60
  done
 done
done
log "plan complete"
exit "$result"

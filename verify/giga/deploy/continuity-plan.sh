#!/bin/bash
# continuity-plan.sh: the continuity matrix (verify/giga/CONTINUITY.md) on the bench twin
# (same host: victim and aggressor share the one host, the worst case) and, once the load
# lane proves itself, on the lane (fleet: placement decides).
#
# Twin: one aggressor column per window (each run measures its own C0 baseline first),
# ≤30 min per window, only when no rating with priority <= 0 is queued, the lock is free and
# no suite / giga-bench slot starts within 35 min — the same rules as storm-plan.sh.
# Lane: the whole fleet matrix in one lane-run once `lifecycle.create_exec_delete` passes there.
set -u
cd /opt/giga
set -a; . /etc/bench-suite.env; set +a
export GIGA_TARGETS=/opt/giga/targets.json GIGA_CONTINUITY=1 GIGA_LOAD_DIR=/var/lib/giga/continuity
mkdir -p /var/lib/giga/continuity
OUT=${OUT:-/var/lib/giga/continuity/matrix.jsonl}
LOG=${LOG:-/var/lib/giga/continuity/plan.log}
ROWS=${ROWS:-W1,W5,W6,W7,W8}
TWIN_COLS=${TWIN_COLS:-"C1 C2 C3 C6 C14"}
LANE_COLS=${LANE_COLS:-C1,C2,C3,C6,C7,C8,C14}
REPS=${REPS:-3}
result=0
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }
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
slot_soon() {
  now=$(date +%s)
  for t in bench-suite.timer giga-bench.timer; do
    nx=$(systemctl show "$t" -p NextElapseUSecRealtime --value 2>/dev/null)
    [ -n "$nx" ] || continue
    ts=$(date -d "$nx" +%s 2>/dev/null) || continue
    [ $((ts - now)) -lt 2100 ] && [ $((ts - now)) -gt -60 ] && { echo "$t at $nx"; return 0; }
  done
  return 1
}
lane_ready() {
  python3 -c "import json,sys; sys.exit(0 if 'lane' in json.load(open('/opt/giga/targets.json')) else 1)" || return 1
  /usr/local/bin/lane-run continuity-proof --wait 600 -- timeout 600 python3 giga.py run --target lane \
    --check lifecycle.create_exec_delete --out /var/lib/giga/continuity/lane-proof.jsonl >> "$LOG" 2>&1
  return $?
}

for col in $TWIN_COLS; do
 rc=75
 while [ "$rc" = 75 ]; do
  while :; do
    if w=$(high_prio_waiting); then log "wait: release gate queued ($w)"; sleep 300; continue; fi
    if ! flock -n /run/bench-twin.lock true 2>/dev/null; then log "wait: twin held by $(cat /run/bench-twin.owner 2>/dev/null)"; sleep 300; continue; fi
    if s=$(slot_soon); then log "wait: $s"; sleep 300; continue; fi
    break
  done
  log "twin: $ROWS x C0,$col x $REPS"
  GIGA_CONT_ROWS=$ROWS GIGA_CONT_COLS=$col GIGA_CONT_REPS=$REPS GIGA_CONT_INTENSITY=knee \
    /usr/local/bin/twin-run "continuity-$col" --wait 60 -- sh -c \
    "timeout -s INT -k 120 1800 python3 -u giga.py run --target bench --cost heavy --check continuity.matrix --out $OUT; rc=\$?; \
     python3 giga.py sweep --target bench --older-min 0; cleanup=\$?; \
     [ \"\$rc\" -eq 0 ] || exit \"\$rc\"; exit \"\$cleanup\"" >> "$LOG" 2>&1
  rc=$?
  log "done twin $col rc=$rc"
  [ "$rc" -eq 0 ] || [ "$rc" -eq 75 ] || result=1
  sleep 60
 done
done

if lane_ready; then
  log "lane: $ROWS x C0,$LANE_COLS x $REPS (fleet)"
  GIGA_CONT_ROWS=$ROWS GIGA_CONT_COLS=$LANE_COLS GIGA_CONT_REPS=$REPS \
    /usr/local/bin/lane-run continuity-fleet --wait 3600 -- sh -c \
    "timeout -s INT -k 120 7200 python3 -u giga.py run --target lane --cost heavy --check continuity.matrix --out $OUT; rc=\$?; \
     python3 giga.py sweep --target lane --older-min 0; cleanup=\$?; \
     [ \"\$rc\" -eq 0 ] || exit \"\$rc\"; exit \"\$cleanup\"" >> "$LOG" 2>&1
  rc=$?
  log "done lane rc=$rc"
  [ "$rc" -eq 0 ] || result=1
else
  log "lane not ready (target missing or lifecycle.create_exec_delete does not pass there): fleet matrix skipped"
  result=1
fi
python3 giga.py report --in "$OUT" --target bench > /var/lib/giga/continuity/report-bench.txt 2>&1
log "plan complete"
exit "$result"

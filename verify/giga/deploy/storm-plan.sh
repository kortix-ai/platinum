#!/bin/bash
# storm-plan.sh [twin|lane]: run each LOAD.md storm twice, one scenario per <=30-min window.
#   twin  the single-host-faithful version. Takes /run/bench-twin.lock (twin-run) only when no queued
#         rating has priority <= 0 (release gates first) and no suite / giga-bench slot starts within
#         35 min.
#   lane  the 2-host load lane (target `lane`, load_scale=large). Takes /run/giga-lane.lock (lane-run)
#         whenever it is free; the lane is shared with other plans, so it never preempts: a lost race
#         just waits and retries.
# Each window: SIGINT at 30 min (Python unwinds, so the check deletes its own boxes), then a sweep.
set -u
MODE=${1:-${MODE:-twin}}
cd /  # /opt/giga is replaced wholesale by giga-sync: every window cd's into the current one
set -a; . /etc/bench-suite.env; set +a
export GIGA_LOAD=1 GIGA_TARGETS=/opt/giga/targets.json
if [ "$MODE" = lane ]; then
  TARGET=lane; RUN=${RUN:-/usr/local/bin/lane-run}; LOCK=${LOCK:-/run/giga-lane.lock}; OWNER=/run/giga-lane.owner
  OUT=${OUT:-/var/lib/giga/load-storms-lane.jsonl}; LOG=${LOG:-/var/lib/giga/load-storms-lane.log}
  # the lane's sizes (36 resumes, 32 stops) make each resume variant its own window
  PLAN=${PLAN:-"load.resume_storm@local load.resume_storm@remote load.stop_storm load.fork_storm load.cold_template_wave load.resume_storm@mix load.resume_storm@local load.resume_storm@remote load.stop_storm load.fork_storm load.cold_template_wave load.resume_storm@mix"}
else
  TARGET=bench; RUN=${RUN:-/usr/local/bin/twin-run}; LOCK=${LOCK:-/run/bench-twin.lock}; OWNER=/run/bench-twin.owner
  OUT=${OUT:-/var/lib/giga/load-storms.jsonl}; LOG=${LOG:-/var/lib/giga/load-storms.log}
  # item = check[@resume variants]; two rounds, each scenario >= 2 runs (resume split so each window fits 30 min)
  PLAN=${PLAN:-"load.resume_storm@local,remote load.stop_storm load.fork_storm load.cold_template_wave load.resume_storm@mix load.resume_storm@local,remote load.stop_storm load.fork_storm load.cold_template_wave load.resume_storm@mix"}
fi
last=""
result=0
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }
logw() { [ "$1" = "$last" ] || log "$1"; last=$1; }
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
log "plan start mode=$MODE target=$TARGET"
for item in $PLAN; do
  chk=${item%@*}; variants=""; [ "$item" != "$chk" ] && variants=${item#*@}
 rc=75
 while [ "$rc" = 75 ]; do  # 75 = the lock wrapper lost the race: wait and try again
  while :; do
    if [ "$MODE" = twin ]; then
      if w=$(high_prio_waiting); then logw "wait: release gate queued ($w)"; sleep 60; continue; fi
      if s=$(slot_soon); then logw "wait: $s"; sleep 60; continue; fi
    fi
    # twin: poll, so the release-gate check runs right before taking it. lane: queue on the lock itself
    # (lane-run --wait below): other plans hand it over back to back, and a 60-s poll lost every release.
    if [ "$MODE" = twin ] && ! flock -n "$LOCK" true 2>/dev/null; then logw "wait: $MODE held by $(cat "$OWNER" 2>/dev/null)"; sleep 60; continue; fi
    break
  done
  log "try $item"
  # SIGINT, not TERM: Python unwinds, so the check's own cleanup deletes its boxes; then sweep whatever is left
  # sweep only THIS run's boxes (other plans share the lane): its id is the last header row in $OUT,
  # which only this plan writes (it is there even when the 30-min SIGINT cut the run short)
  tmp=$(mktemp)
  if [ "$MODE" = lane ]; then WAIT=1800; logw "wait: queued on the lane lock (held by $(cat "$OWNER" 2>/dev/null))"; else WAIT=60; fi
  GIGA_LOAD_RESUME_VARIANTS="$variants" "$RUN" "storm-${chk#load.}" --wait $WAIT -- sh -c \
    "cd /opt/giga && timeout -s INT -k 120 1800 python3 -u giga.py run --target $TARGET --cost destructive --check $chk --parallel 1 --out $OUT > $tmp 2>&1; rc=\$?; \
     r=\$(grep '\"header\": true' $OUT | tail -1 | python3 -c 'import json,sys; print(json.loads(sys.stdin.read() or \"{}\").get(\"run\",\"\"))'); \
     cleanup=2; if [ -n \"\$r\" ]; then cd /opt/giga && python3 giga.py sweep --target $TARGET --run \"\$r\"; cleanup=\$?; fi; \
     [ \"\$rc\" -eq 0 ] || exit \"\$rc\"; exit \"\$cleanup\""
  rc=$?
  cat "$tmp" >> "$LOG"; rm -f "$tmp"
  log "done $item rc=$rc"
  [ "$rc" -eq 0 ] || [ "$rc" -eq 75 ] || result=1
  sleep 60
 done
done
log "plan complete"
exit "$result"

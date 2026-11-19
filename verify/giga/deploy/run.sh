#!/bin/sh
# giga-run.sh bench|prod|prod-journey: one scheduled giga eval run on the bench CP (installed as /opt/giga/run.sh).
#   bench:        the full twin run (correctness + every start kind, all cost classes) under the twin lock
#   prod:         the 15-min PULSE against api.platinum.dev: create, exec, hot create, local resume
#                 (RAM/process/clock verified), two contract probes; 4 sandboxes max
#   prod-journey: the hourly JOURNEY: one sandbox walked through exec, files (incl. move), a PTY
#                 process, egress, expose through the edge, stop/resume, fork and delete
#                 (journey.user_path), plus small-shape create, 2-min-aged resume, 10 MiB files,
#                 edge first byte and contract probes; 10 sandboxes max, ~5 min
# Results append to /var/lib/giga/results.jsonl; prod runs also append one timing row per
# check to /var/lib/giga/prod-series.jsonl. The summary (with the prod 24 h series folded in)
# is served next to the leaderboard (:8080/giga-summary.json). alert.py pages on a prod check
# failing in two consecutive runs that contain it, or a prod start kind slower than 2x its
# 7-day median twice in a row, and leaves a line for the hourly watch. After every prod run,
# anything tagged with that run's giga_run that is still there is swept.
set -u
T=${1:?bench|prod|prod-journey}
cd /opt/giga
OUT=/var/lib/giga/results.jsonl
SERIES=/var/lib/giga/prod-series.jsonl
mkdir -p /var/lib/giga
PROD_CHECKS=${GIGA_PROD_CHECKS:-lifecycle.create_exec_delete,startkind.create.hot_template,startkind.resume.local_fresh,lifecycle.nonexistent_404,isolation.unauthenticated_refused}
JOURNEY_CHECKS=${GIGA_JOURNEY_CHECKS:-journey.user_path,integrity.stop_start_keeps_ram_process_clock,files.binary_10mib_roundtrip,template.catalogue_lists_target_template,isolation.internal_routes_hidden,errors.query_injection_no_500,errors.invalid_template_and_region,startkind.create.shape_small,startkind.resume.local_aged_2min,network.edge_first_byte_and_keepalive}
prod_run() {  # label checks max-sandboxes timeout-s
  log=$(mktemp)
  # --parallel 2: the Kortix org's write limit (20/s sustained) is shared with whatever else runs there
  timeout "$4" python3 -u giga.py run --target prod --cost light --check "$2" --label "$1" --parallel 2 \
    --max-sandboxes "$3" --out "$OUT" --series "$SERIES" >"$log" 2>&1
  rc=$?
  cat "$log"
  run=$(sed -n 's/^.* run \([0-9T]*-[0-9a-f]*\) (.*$/\1/p' "$log" | tail -1)
  rm -f "$log"
  # Belt and braces: every check deletes what it made; a timeout or a failed DELETE must not leak.
  [ -n "$run" ] && python3 giga.py sweep --target prod --run "$run" | tail -1
  python3 giga.py sweep --target prod --older-min 90 | tail -1
  return $rc
}
case "$T" in
  bench)
    # Never overlap the suite or a rating: wait up to 30 min for the twin, else skip this slot.
    /usr/local/bin/twin-run giga-bench --wait 1800 -- timeout 5400 python3 -u giga.py run --target bench --cost light,heavy,destructive --out "$OUT"
    rc=$? ;;
  prod)
    prod_run prod "$PROD_CHECKS" 4 1200; rc=$? ;;
  prod-journey)
    prod_run prod-journey "$JOURNEY_CHECKS" 10 900; rc=$? ;;
  *) echo "usage: $0 bench|prod|prod-journey" >&2; exit 2 ;;
esac
python3 giga.py summary --in "$OUT" --series "$SERIES" --json /var/lib/giga/summary.json >/dev/null 2>&1 \
  && cp /var/lib/giga/summary.json /var/lib/bench-suite/giga-summary.json.tmp \
  && mv /var/lib/bench-suite/giga-summary.json.tmp /var/lib/bench-suite/giga-summary.json
# Scorecard + diff against earlier results + the flaky list (report-<target>.json, served on :8080).
# The bench flaky list is the release gate's quarantine (rate.py giga_flaky); its history includes
# the BASELINE arms of ratings (giga-*-A.jsonl), never a candidate arm. The pulse and the journey
# are one target (prod): the report diffs each check against its own previous result.
RT=$T; case "$T" in prod*) RT=prod ;; esac
EXTRA=""; [ "$T" = bench ] && EXTRA="/var/lib/bench-suite/giga-*-A.jsonl"
python3 giga.py report --in "$OUT" $EXTRA --target "$RT" --json "/var/lib/giga/report-$RT.json" \
  --flaky-out "/var/lib/giga/flaky-$RT.json" > "/var/lib/giga/report-$RT.txt" 2>&1
cp "/var/lib/giga/report-$RT.json" "/var/lib/bench-suite/giga-report-$RT.json.tmp" 2>/dev/null \
  && mv "/var/lib/bench-suite/giga-report-$RT.json.tmp" "/var/lib/bench-suite/giga-report-$RT.json"
case "$T" in prod*) python3 /opt/giga/alert.py "$OUT" --series "$SERIES" || true ;; esac
exit $rc

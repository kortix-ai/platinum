#!/bin/sh
# giga-run.sh bench|prod: one scheduled giga eval run on the bench CP (installed as /opt/giga/run.sh).
#   bench: the full twin run (correctness + every start kind, all cost classes) under the twin lock
#   prod:  the light synthetic against api.platinum.dev, 4 sandboxes max, no twin lock
# Results append to /var/lib/giga/results.jsonl; the summary is served next to the
# leaderboard (:8080/giga-summary.json). A prod correctness check failing in two
# consecutive runs alerts (/opt/giga/alert.py) and leaves a line for the hourly watch.
set -u
T=${1:?bench|prod}
cd /opt/giga
OUT=/var/lib/giga/results.jsonl
mkdir -p /var/lib/giga
PROD_CHECKS=${GIGA_PROD_CHECKS:-lifecycle.create_exec_delete,integrity.stop_start_keeps_ram_process_clock,startkind.create.hot_template,startkind.resume.local_fresh}
case "$T" in
  bench)
    # Never overlap the suite or a rating: wait up to 30 min for the twin, else skip this slot.
    flock -w 1800 /run/bench-twin.lock timeout 5400 python3 -u giga.py run --target bench --cost light,heavy,destructive --out "$OUT"
    rc=$? ;;
  prod)
    timeout 1200 python3 -u giga.py run --target prod --cost light --check "$PROD_CHECKS" --out "$OUT"
    rc=$? ;;
  *) echo "usage: $0 bench|prod" >&2; exit 2 ;;
esac
python3 giga.py summary --in "$OUT" --json /var/lib/giga/summary.json >/dev/null 2>&1 \
  && cp /var/lib/giga/summary.json /var/lib/bench-suite/giga-summary.json.tmp \
  && mv /var/lib/bench-suite/giga-summary.json.tmp /var/lib/bench-suite/giga-summary.json
[ "$T" = prod ] && python3 /opt/giga/alert.py "$OUT" || true
exit $rc

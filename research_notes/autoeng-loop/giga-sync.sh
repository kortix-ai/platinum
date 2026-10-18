#!/bin/sh
# giga-sync.sh: install verify/giga from gh/bench/main (or GIGA_REF) onto the bench CP at /opt/giga.
# A checks_*.py on the CP that the ref lacks (a builder's work in flight) is carried over, not dropped.
# Re-run after any checks_*.py lands; the bench timers pick up the new code on their next run.
set -eu
REF=${GIGA_REF:-gh/bench/main}
KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
CP=${BENCH_CP:-root@78.232.61.137}
cd "$(dirname "$0")/../.."
git fetch -q gh "${REF#gh/}" 2>/dev/null || true
# verify/compat rides along as /opt/giga/compat: compat.daytona_ts_sdk runs its daytona_ts.mjs
# (without it the CP kept a hand copy from 2026-10-16 and no driver fix reached it).
git archive --format=tar "$REF" verify/giga verify/compat | ssh -i "$KEY" -o BatchMode=yes "$CP" \
  'set -e; rm -rf /opt/giga.new /opt/giga.stage && mkdir -p /opt/giga.stage && tar -x -C /opt/giga.stage &&
   mv /opt/giga.stage/verify/giga /opt/giga.new && mv /opt/giga.stage/verify/compat /opt/giga.new/compat && rm -rf /opt/giga.stage &&
   if [ -f /opt/giga/targets.json ]; then cp -p /opt/giga/targets.json /opt/giga.new/;
   elif [ -f /opt/giga.new/deploy/targets.json ]; then cp /opt/giga.new/deploy/targets.json /opt/giga.new/targets.json; echo "installed deploy/targets.json (the CP had none)"; fi;
   for f in /opt/giga/checks_*.py; do [ -e "$f" ] || continue; [ -e "/opt/giga.new/${f##*/}" ] && continue; cp -p "$f" /opt/giga.new/; echo "kept ${f##*/} (on the CP, not in the ref)"; done;
   [ -f /opt/giga.new/deploy/run.sh ] && cp /opt/giga.new/deploy/run.sh /opt/giga.new/run.sh && chmod +x /opt/giga.new/run.sh || true;
   [ -f /opt/giga.new/deploy/alert.py ] && cp /opt/giga.new/deploy/alert.py /opt/giga.new/alert.py || true;
   # Keep every replaced copy for 2 days: long-running load plans (giga-*-plan units) cd into /opt/giga
   # once and keep that directory as their cwd; deleting it under them broke their next item.
   [ -d /opt/giga ] && mv /opt/giga /opt/giga.prev.$(date +%s); mv /opt/giga.new /opt/giga;
   find /opt -maxdepth 1 -name "giga.prev*" -mtime +2 -exec rm -rf {} + ;
   ls /opt/giga | tr "\n" " "; echo;
   [ -f /opt/giga/deploy/targets.json ] && (cd /opt/giga && python3 giga.py targets-check | head -12) || true;
   # The Load Lab API serves from /opt/giga: restart it onto the new copy (its runs are separate
   # giga-loadlab-<id> units and keep running; the scheduler picks the queue back up).
   [ -f /etc/systemd/system/giga-loadlab.service ] && cp /opt/giga/deploy/giga-loadlab.service /etc/systemd/system/ && systemctl daemon-reload && systemctl try-restart giga-loadlab.service || true'
echo "synced $(git rev-parse --short "$REF") -> $CP:/opt/giga"

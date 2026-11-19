#!/usr/bin/env bash
# A promotion's job limit must outlast its own wait for the deploy.
#
# 2026-11-06: promote-prod ran with timeout-minutes: 40 around a wait of 60 minutes. With about 70
# CI runs queued the job was cancelled at 40 minutes, after the fast-forward, while its deploy was
# still running. The run read cancelled, its verification never ran, and its later steps were
# skipped. The wait can also run twice, because a failure confined to test jobs is retried once.
# The web deploy (deploy-web.yml) is waited for after it.
set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { echo "  ok - $1"; }
bad() { echo "  FAIL - $1"; fails=$((fails + 1)); }

for wf in promote-prod promote-staging; do
  f="$root/.github/workflows/$wf.yml"
  echo "$wf.yml:"
  job=$(grep -m1 -E '^    timeout-minutes:' "$f" | awk '{print $2}')
  polls=$(sed -n '/wait_run() {/,/^          }/p' "$f" | grep -oE 'seq 1 [0-9]+' | head -1 | awk '{print $3}')
  if [ -z "$job" ] || [ -z "$polls" ]; then bad "could not read the job limit ($job) or the wait ($polls)"; continue; fi
  wait_min=$((polls * 15 / 60))
  # The web deploy's wait comes after the deploy's (dispatch-and-wait.sh <wf> <ref> <sha> <minutes>).
  web_min=$(grep -oE 'dispatch-and-wait\.sh deploy-web\.yml [a-z]+ "[^"]+" [0-9]+' "$f" | awk '{print $NF}' | head -1)
  if [ -z "$web_min" ]; then bad "could not read the web deploy's wait"; continue; fi
  need=$((wait_min * 2 + web_min + 5))
  if [ "$job" -ge "$need" ]; then ok "job limit $job min covers two waits of $wait_min min and a web wait of $web_min min"
  else bad "job limit $job min is under $need min: two waits of $wait_min min, a web wait of $web_min min and the steps around them"; fi
done

[ "$fails" -eq 0 ] && { echo "promote-timeout: all passed"; exit 0; }
echo "promote-timeout: $fails failed"
exit 1

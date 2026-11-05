#!/bin/bash
# Agent executable warming must not run an agent or bypass the /tmp barrier.
set -euo pipefail
cd "$(dirname "$0")/.."
for f in scripts/template-from-docker.sh scripts/build-guest-rootfs.sh; do
  python3 - "$f" <<'PY'
import sys
from pathlib import Path
s = Path(sys.argv[1]).read_text()
start = s.index('cat /usr/local/bin/invm-agent >/dev/null 2>&1 &\nPT_AGENT_READ_PID=$!')
tmp = s.index('PT_TMP_PID=$!')
join = s.index('wait "$PT_AGENT_READ_PID" 2>/dev/null || :')
wait = s.index('wait "$PT_TMP_PID" 2>/dev/null\n')
launches = [s.index(x) for x in ['nohup /usr/local/bin/invm-agent', 'exec /usr/local/bin/invm-agent'] if x in s]
assert start < tmp < join < wait < min(launches), sys.argv[1]
print('PASS', sys.argv[1], 'prefetch is backgrounded and joined before tmp barrier and agent launch')
PY
done
# Failure is best-effort, and a successful reader really completes before join.
for status in 0 1; do
  STATUS=$status sh -c '
    (exit "$STATUS") &
    PT_AGENT_READ_PID=$!
    wait "$PT_AGENT_READ_PID" 2>/dev/null || :
  '
done
echo 'PASS failed image reads do not prevent the normal boot path'

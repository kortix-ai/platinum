#!/usr/bin/env python3
"""Runs ON a prod host (stdin to `python3 -`): user-visible resume ("resumed from stop-snap in Nms")
split before/after an instant: count, p50, p90, and the share of slow (> 1 s) resumes. A median that
jumps while the fast and slow groups each hold steady means the mix changed, not the path.

  python3 - '<since>' '<at>' '<until>' < resume_mix.py
"""
import calendar
import json
import re
import subprocess
import sys
import time

since, at, until = sys.argv[1:4]
t_at = calendar.timegm(time.strptime(at, "%Y-%m-%d %H:%M"))
cmd = (f"nice -n 19 journalctl -u platinum-host-agent --since '{since}' --until '{until}' --no-pager -o short-unix "
       "| grep -F 'resumed from stop-snap in'")
out = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True).stdout
rx = re.compile(r"resumed from stop-snap in (\d+)ms")
win = {"before": [], "after": []}
for line in out.splitlines():
    m = rx.search(line)
    if not m:
        continue
    try:
        ts = float(line.split(" ", 1)[0])
    except ValueError:
        continue
    win["after" if ts >= t_at else "before"].append(int(m.group(1)))


def q(v, p):
    return v[min(len(v) - 1, int(p * len(v)))] if v else None


res = {}
for w, v in win.items():
    v.sort()
    fast = [x for x in v if x <= 1000]
    slow = [x for x in v if x > 1000]
    res[w] = {"n": len(v), "p50": q(v, .5), "p90": q(v, .9), "slow_share": round(len(slow) / len(v), 3) if v else None,
              "fast_p50": q(fast, .5), "slow_p50": q(slow, .5)}
print(json.dumps(res))

#!/usr/bin/env python3
"""Runs ON a prod host (stdin to `python3 -`): stop_snapshot_resume successes before/after an
instant, p50/p90 of total_ms and of each big phase, plus how many resumes the sync warm touched
(memory_pagecache_warm >= 200 ms) and what those cost.

  python3 - '<since>' '<at>' '<until>' < resume_phases.py
"""
import calendar
import json
import subprocess
import sys
import time

since, at, until = sys.argv[1:4]
t_at = calendar.timegm(time.strptime(at, "%Y-%m-%d %H:%M"))
cmd = (f"nice -n 19 journalctl -u platinum-host-agent --since '{since}' --until '{until}' --no-pager -o short-unix "
       "| grep -F '[resume-timing]' | grep -F '\"operation\":\"stop_snapshot_resume\"' | grep -F '\"outcome\":\"success\"'")
out = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True).stdout
win = {"before": [], "after": []}
for line in out.splitlines():
    try:
        ts = float(line.split(" ", 1)[0])
        ev = json.loads(line[line.index("{"):])
    except (ValueError, IndexError):
        continue
    win["after" if ts >= t_at else "before"].append(ev)


def q(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(p * len(v)))] if v else None


res = {}
for w, evs in win.items():
    ph = lambda e, k: (e.get("phase_ms") or {}).get(k) or 0
    tot = [e.get("total_ms") or 0 for e in evs]
    warmed = [e for e in evs if ph(e, "memory_pagecache_warm") >= 200]
    res[w] = {"n": len(evs), "total": [q(tot, .5), q(tot, .9)],
              "guest_ready": [q([ph(e, "guest_ready") for e in evs], .5), q([ph(e, "guest_ready") for e in evs], .9)],
              "warm": [q([ph(e, "memory_pagecache_warm") for e in evs], .5), q([ph(e, "memory_pagecache_warm") for e in evs], .9)],
              "warmed_n": len(warmed),
              "warmed_total": [q([e.get("total_ms") or 0 for e in warmed], .5), q([e.get("total_ms") or 0 for e in warmed], .9)],
              "warmed_warm": [q([ph(e, "memory_pagecache_warm") for e in warmed], .5), q([ph(e, "memory_pagecache_warm") for e in warmed], .9)],
              "warmed_guest_ready": [q([ph(e, "guest_ready") for e in warmed], .5), q([ph(e, "guest_ready") for e in warmed], .9)]}
print(json.dumps(res))

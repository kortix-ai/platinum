#!/usr/bin/env python3
"""Runs ON a prod host (stdin to `python3 -`): split successful stop_snapshot_fetch events into
before/after an instant and print, per window, the event count, median total_ms, median remote
bytes (L2 + S3, memory + rootfs) and median ms per remote GiB. A median fetch that rises while
ms/GiB holds means the mix of resumes changed (more bytes per fetch), not the fetch path.

  python3 - '<since>' '<at>' '<until>' < fetch_mix.py
"""
import calendar
import json
import statistics
import subprocess
import sys
import time

since, at, until = sys.argv[1:4]
cmd =(f"nice -n 19 journalctl -u platinum-host-agent --since '{since}' --until '{until}' --no-pager -o short-unix "
       "| grep -F '[resume-timing]' | grep -F '\"operation\":\"stop_snapshot_fetch\"' | grep -F '\"outcome\":\"success\"'")
out = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True).stdout
t_at = calendar.timegm(time.strptime(at, "%Y-%m-%d %H:%M"))
win = {"before": [], "after": []}
for line in out.splitlines():
    try:
        ts = float(line.split(" ", 1)[0])
        ev = json.loads(line[line.index("{"):])
    except (ValueError, IndexError):
        continue
    remote = 0
    for k in ("memory", "rootfs"):
        t = (ev.get("tiers") or {}).get(k) or {}
        remote += (t.get("bytes_s3") or 0) + (t.get("bytes_l2") or 0)
    ms = ev.get("total_ms") or 0
    win["after" if ts >= t_at else "before"].append((ms, remote, (ev.get("phase_ms") or {})))
res = {}
for w, rows in win.items():
    if not rows:
        res[w] = {"n": 0}
        continue
    gib = [r for r in rows if r[1] >= 64 << 20]
    res[w] = {
        "n": len(rows),
        "med_ms": statistics.median(r[0] for r in rows),
        "med_remote_mib": round(statistics.median(r[1] for r in rows) / 2**20),
        "share_remote_ge_64mib": round(len(gib) / len(rows), 3),
        "med_ms_per_remote_gib": round(statistics.median(r[0] / (r[1] / 2**30) for r in gib)) if gib else None,
        "med_ms_small_remote": statistics.median(r[0] for r in rows if r[1] < 64 << 20) if len(gib) < len(rows) else None,
    }
print(json.dumps(res))

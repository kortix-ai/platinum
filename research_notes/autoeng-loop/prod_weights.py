#!/usr/bin/env python3
"""Exam weights from prod's measured user wait, read-only.

The exam scores a candidate by the share of prod user wait each twin scenario
stands for (OEC v4). That mix is not a constant: it follows prod's eviction
policy (stop-snap TTL), its code (a canary build halves fetch-resume), and its
traffic. Hard-coded weights went stale within a day (2026-10-16: exam-v4 had
resume_remote .70; the measured mix was .85, and a 60-min TTL would flip it to
local resume .71). So weights are DERIVED, then frozen into an exam version.

  scenario        prod path (per host, from host-agent journals)
  resume_remote   a start whose stop snapshot was fetched: stop_snapshot_fetch + the resume after it
  resume          a start from a local stop snapshot: stop_snapshot_resume with no fetch before it
  churn/burst4/   a create (first-boot [perf] total); split by exam-v4's create ratios
  hotgate

  python3 prod_weights.py --hours 6                    # the fleet as it is
  python3 prod_weights.py --hours 6 --project .122     # every host behaves like this one (a canary's per-op times)
  python3 prod_weights.py --hours 6 --json out.json
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import statistics
import subprocess
import time

KEY = os.path.expanduser("~/.ssh/platinum_prod_ed25519")
HOSTS = ["51.158.248.121", "51.158.248.122", "51.158.248.124", "51.158.248.125", "51.158.248.126"]
CREATE_SPLIT = {"churn": 0.087, "burst4": 0.013, "hotgate": 0.010}  # exam-v4's relative create weights
PERF = re.compile(r"\[perf\] (sbx_\w+) waitGuestReady=\d+ms total=(\d+)ms \(attempt 1/")


def host_data(ip, hours):
    cmd = (f"nice -n 19 journalctl -u platinum-host-agent --since '-{hours}h' --no-pager -o short-unix "
           f"| grep -E '\\[resume-timing\\]|waitGuestReady=.*total=.*attempt 1/'")
    out = subprocess.run(["ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", f"ubuntu@{ip}", cmd],
                         capture_output=True, text=True, timeout=1200).stdout
    fetch, resume, create = {}, [], []
    for line in out.splitlines():
        try:
            ts = float(line.split()[0])
        except (ValueError, IndexError):
            continue
        if "[resume-timing]" in line:
            try:
                d = json.loads(line[line.index("{"):])
            except ValueError:
                continue
            if d.get("outcome") != "success":
                continue
            if d.get("operation") == "stop_snapshot_fetch":
                fetch.setdefault(d.get("sandbox_id"), []).append((ts, d.get("total_ms") or 0))
            elif d.get("operation") == "stop_snapshot_resume":
                resume.append((ts, d.get("sandbox_id"), d.get("total_ms") or 0))
        else:
            m = PERF.search(line)
            if m:
                create.append(int(m.group(2)))
    remote, local = [], []
    for ts, sid, ms in resume:
        # the latest fetch of this sandbox that precedes this resume by < 2 min
        f = max((x for x in fetch.get(sid, []) if 0 <= ts - x[0] < 120), default=None, key=lambda x: x[0])
        if f:
            remote.append(f[1] + ms)  # what the user waited: the fetch, then the restore
        else:
            local.append(ms)
    return ip, {"remote": remote, "local": local, "create": create}


def summarize(per_host, hours, project=None):
    per_day = 24.0 / hours
    if project:
        src = per_host[project]
        mean = {k: (statistics.mean(v) if v else 0.0) for k, v in src.items()}
        # Keep every host's operation COUNTS, apply the projected host's per-op times.
        sec = {k: sum(len(h[k]) for h in per_host.values()) * mean[k] / 1000 * per_day for k in ("remote", "local", "create")}
    else:
        sec = {k: sum(sum(h[k]) for h in per_host.values()) / 1000 * per_day for k in ("remote", "local", "create")}
    total = sum(sec.values()) or 1.0
    cw = sum(CREATE_SPLIT.values())
    weights = {"resume_remote": round(sec["remote"] / total, 3), "resume": round(sec["local"] / total, 3)}
    for s, w in CREATE_SPLIT.items():
        weights[s] = round(sec["create"] / total * w / cw, 3)
    weights["solo"] = 0.0
    counts = {k: sum(len(h[k]) for h in per_host.values()) for k in ("remote", "local", "create")}
    return {"hours": hours, "project": project, "user_s_per_day": {k: round(v) for k, v in sec.items()},
            "ops": counts, "weights": weights, "derived_at": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime())}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=float, default=6)
    ap.add_argument("--project", help="host (or its last octet) whose per-op times every host would have")
    ap.add_argument("--json")
    a = ap.parse_args()
    with cf.ThreadPoolExecutor(len(HOSTS)) as ex:
        per_host = dict(ex.map(lambda ip: host_data(ip, a.hours), HOSTS))
    proj = next((h for h in HOSTS if a.project and h.endswith(a.project.lstrip("."))), None) if a.project else None
    res = summarize(per_host, a.hours, proj)
    res["per_host_ops"] = {h: {k: len(v) for k, v in d.items()} for h, d in per_host.items()}
    print(json.dumps(res, indent=1))
    if a.json:
        json.dump(res, open(a.json, "w"), indent=1)


if __name__ == "__main__":
    main()

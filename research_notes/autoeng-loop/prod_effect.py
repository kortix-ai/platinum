#!/usr/bin/env python3
"""What did a change do on PROD? Difference-in-differences, read-only.

A change reaches some hosts at a known time (a canary roll, an agent upgrade, a
config flip). For each host and hour, the median of a per-event metric is taken
from the host-agent journals; the effect is

    DiD = [median log metric, treated, after - before] - [same, control, after - before]

on host-hour medians, so fleet-wide load swings (daily cycles, a busy hour)
cancel against the untouched control hosts. Uncertainty: a cluster bootstrap over
host-days (resampling whole host-days keeps the within-day correlation), 2,000
draws. This is the prod side of twin->prod calibration (stats-toolbox.md item 8):
each promoted PR gives (twin effect, prod effect) for the transfer model.

Metrics (per event, from the host-agent journal):
  create   [perf] <sbx> waitGuestReady=..ms total=Nms (attempt 1/..)  -> N   (first boots only)
  resume   sandbox <sbx> resumed from stop-snap in Nms                 -> N

  python3 prod_effect.py --metric create --treated 51.158.248.122 --at "2026-10-16 09:00" --hours 24
  python3 prod_effect.py --metric resume --treated 51.158.248.121,51.158.248.124 --at "..." --hours 48
  python3 prod_effect.py --metric fetch|warm|rootfs|restore ...   # [resume-timing] v2 phases
  # a canary re-rolled to a second build: compare the new build with the fleet's build, not with
  # the first canary build (before = the hours up to --base, after = the hours from --at)
  python3 prod_effect.py --metric fetch --treated 51.158.248.122 --at "2026-10-17 00:17" --base "2026-10-16 02:54"
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import json
import math
import random
import re
import statistics
import subprocess

import os

KEY = os.path.expanduser("~/.ssh/platinum_prod_ed25519")
HOSTS = ["51.158.248.121", "51.158.248.122", "51.158.248.124", "51.158.248.125", "51.158.248.126"]
PATTERNS = {
    "create": (r"\[perf\] (sbx_\w+) waitGuestReady=\d+ms total=(\d+)ms \(attempt 1/", "waitGuestReady="),
    "resume": (r"sandbox (sbx_\w+) resumed from stop-snap in (\d+)ms", "resumed from stop-snap in"),
}
# Structured [resume-timing] v2 events: (operation, phase or None for total_ms). A
# successful S3-backed resume's fetch is ~70% of all prod user wait (metrics-inventory.md).
JSON_METRICS = {
    "fetch": ("stop_snapshot_fetch", None),                      # assemble the stop snapshot through CAS
    "warm": ("stop_snapshot_fetch", "memory_pagecache_warm"),    # the phase #1595 cuts
    "rootfs": ("stop_snapshot_fetch", "rootfs_materialize"),     # the phase fix 2 cuts
    "restore": ("stop_snapshot_resume", None),                   # hypervisor restore -> guest ready
}


def host_events(ip, metric, since, until):
    if metric in JSON_METRICS:
        return json_events(ip, metric, since, until)
    rx, grep = PATTERNS[metric]
    cmd = (f"nice -n 19 journalctl -u platinum-host-agent --since '{since}' --until '{until}' --no-pager -o short-unix "
           f"| grep -F '{grep}'")
    out = subprocess.run(["ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", f"ubuntu@{ip}", cmd],
                         capture_output=True, text=True, timeout=900).stdout
    ev = []
    r = re.compile(rx)
    for line in out.splitlines():
        m = r.search(line)
        if m:
            try:
                ev.append((float(line.split()[0]), int(m.group(2))))
            except ValueError:
                pass
    return ip, ev


def json_events(ip, metric, since, until):
    op, phase = JSON_METRICS[metric]
    cmd = (f"nice -n 19 journalctl -u platinum-host-agent --since '{since}' --until '{until}' --no-pager -o short-unix "
           f"| grep -F '[resume-timing]' | grep -F '\"operation\":\"{op}\"' | grep -F '\"outcome\":\"success\"'")
    out = subprocess.run(["ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", f"ubuntu@{ip}", cmd],
                         capture_output=True, text=True, timeout=900).stdout
    ev = []
    for line in out.splitlines():
        try:
            ts = float(line.split()[0])
            d = json.loads(line[line.index("{"):])
            v = d.get("total_ms") if phase is None else (d.get("phase_ms") or {}).get(phase)
            if v is not None:
                ev.append((ts, int(v)))
        except (ValueError, IndexError):
            pass
    return ip, ev


def cells(events, t_at):
    """{(host, day, hour): [log values]} with a before/after tag."""
    out = {}
    for ip, ev in events.items():
        for ts, v in ev:
            if v <= 0:
                continue
            d = dt.datetime.fromtimestamp(ts, dt.timezone.utc)
            key = (ip, d.date().isoformat(), d.hour, ts >= t_at)
            out.setdefault(key, []).append(math.log(v))
    return {k: statistics.median(v) for k, v in out.items() if len(v) >= 3}


def did(cell_meds, treated):
    def arm(tr, after):
        v = [m for (ip, _, _, a), m in cell_meds.items() if (ip in treated) == tr and a == after]
        return statistics.median(v) if v else None
    parts = [arm(True, True), arm(True, False), arm(False, True), arm(False, False)]
    if any(p is None for p in parts):
        return None
    return (parts[0] - parts[1]) - (parts[2] - parts[3])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--metric", choices=sorted(PATTERNS) + sorted(JSON_METRICS), default="create")
    ap.add_argument("--treated", required=True, help="comma-separated host IPs that got the change")
    ap.add_argument("--at", required=True, help="UTC time the change landed, 'YYYY-MM-DD HH:MM'")
    ap.add_argument("--hours", type=int, default=24, help="window on each side")
    ap.add_argument("--base", help="UTC end of the before window, 'YYYY-MM-DD HH:MM' (default --at); "
                    "events between --base and --at are dropped")
    ap.add_argument("--exclude", action="append", default=[],
                    help="'YYYY-MM-DD HH:MM,YYYY-MM-DD HH:MM' (UTC): drop every host's events in this window, e.g. a "
                         "fleet-wide change rolled host by host (2026-10-18 CH 0001-0006: '2026-10-18 01:53,2026-10-18 04:28'); repeatable")
    ap.add_argument("--boot", type=int, default=2000)
    a = ap.parse_args()
    t_at = dt.datetime.strptime(a.at, "%Y-%m-%d %H:%M").replace(tzinfo=dt.timezone.utc)
    t_base = dt.datetime.strptime(a.base, "%Y-%m-%d %H:%M").replace(tzinfo=dt.timezone.utc) if a.base else t_at
    if t_base > t_at:
        raise SystemExit("--base must not be after --at")
    since = (t_base - dt.timedelta(hours=a.hours)).strftime("%Y-%m-%d %H:%M:%S")
    until = (t_at + dt.timedelta(hours=a.hours)).strftime("%Y-%m-%d %H:%M:%S")
    treated = set(a.treated.split(","))
    with cf.ThreadPoolExecutor(len(HOSTS)) as ex:
        events = dict(ex.map(lambda ip: host_events(ip, a.metric, since, until), HOSTS))
    if t_base < t_at:
        gap = (t_base.timestamp(), t_at.timestamp())
        events = {ip: [e for e in ev if not gap[0] <= e[0] < gap[1]] for ip, ev in events.items()}
    for w in a.exclude:
        lo, hi = (dt.datetime.strptime(x.strip(), "%Y-%m-%d %H:%M").replace(tzinfo=dt.timezone.utc).timestamp()
                  for x in w.split(","))
        events = {ip: [e for e in ev if not lo <= e[0] < hi] for ip, ev in events.items()}
    meds = cells(events, t_at.timestamp())
    est = did(meds, treated)
    if est is None:
        raise SystemExit("not enough data on one of the four arms (treated/control x before/after)")
    # cluster bootstrap over host-days
    groups = {}
    for k, m in meds.items():
        groups.setdefault((k[0], k[1]), []).append((k, m))
    keys = list(groups)
    rnd = random.Random(15)
    draws = []
    for _ in range(a.boot):
        sample = {}
        for i, g in enumerate(rnd.choice(keys) for _ in keys):
            for (ip, day, hour, after), m in groups[g]:
                sample[(ip, f"{day}#{i}", hour, after)] = m
        d = did(sample, treated)
        if d is not None:
            draws.append(d)
    draws.sort()
    lo, hi = draws[int(0.025 * len(draws))], draws[int(0.975 * len(draws)) - 1]
    n = {ip: len(ev) for ip, ev in events.items()}
    pct = lambda x: 100 * (math.exp(x) - 1)
    base = f" (before ends {a.base})" if a.base else ""
    print(f"{a.metric}: treated {sorted(treated)} at {a.at} UTC{base}, ±{a.hours} h; events per host {n}")
    print(f"DiD effect on the median {a.metric} latency: {pct(est):+.1f}%  (95% cluster-bootstrap CI {pct(lo):+.1f}% .. {pct(hi):+.1f}%)"
          f"  [negative = faster]  host-hour cells {len(meds)}")


if __name__ == "__main__":
    main()

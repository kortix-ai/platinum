#!/usr/bin/env python3
"""Stress benchmark for a Platinum control plane — ramp concurrency until it
breaks, while reading the CP's OWN observability (aec_* metrics).

Run from a driver box in the SAME region as the CP (not on the CP itself, and
not across the internet — otherwise you measure RTT, not the CP). Finds the
"knee": the concurrency where error-rate or tail latency blows up.

  BENCH_ADMIN_TOKEN=<token> python3 stress_cp.py http://<cp-ip>:3000
"""
from __future__ import annotations

import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

URL = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3000").rstrip("/")
TOKEN = os.environ.get("BENCH_ADMIN_TOKEN", "")
PATH = os.environ.get("BENCH_PATH", "/health")


def hit(_=None, timeout=8.0):
    t = time.perf_counter()
    try:
        with urllib.request.urlopen(URL + PATH, timeout=timeout) as r:
            r.read()
            return (time.perf_counter() - t) * 1000.0, r.status
    except Exception:
        return (time.perf_counter() - t) * 1000.0, 0


def vitals():
    if not TOKEN:
        return ""
    try:
        req = urllib.request.Request(URL + "/metrics", headers={"authorization": f"Bearer {TOKEN}"})
        with urllib.request.urlopen(req, timeout=5) as r:
            body = r.read().decode()
    except Exception:
        return ""
    want = ("aec_host_mem_used_pct", "aec_hosts_healthy", "aec_sandboxes",
            "aec_commands_oldest_in_progress_age_s", "aec_billing_micros_last_hour")
    out = []
    for line in body.splitlines():
        if line and not line.startswith("#") and " " in line:
            k, _, v = line.rpartition(" ")
            base = k.split("{")[0]
            if base in want:
                try:
                    out.append(f"{base.replace('aec_','')}={float(v):.0f}")
                except ValueError:
                    pass
    return " ".join(out[:5])


def level(conc, reqs):
    lat, errs = [], 0
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=conc) as ex:
        for ms, st in ex.map(hit, range(reqs)):
            lat.append(ms)
            errs += 0 if 200 <= st < 400 else 1
    wall = time.perf_counter() - t0
    lat.sort()
    q = lambda f: lat[min(len(lat) - 1, int(f * len(lat)))]
    return {"conc": conc, "reqs": reqs, "p50": q(.5), "p95": q(.95), "p99": q(.99),
            "err": 100.0 * errs / reqs, "rps": reqs / wall}


def main():
    print(f"stress {URL}{PATH}   vitals:{'on' if TOKEN else 'off'}")
    print(f"{'conc':>5} {'reqs':>6} {'p50':>7} {'p95':>8} {'p99':>8} {'err%':>6} {'rps':>7}   cp-vitals")
    knee = None
    for conc in [1, 2, 5, 10, 20, 40, 80, 160, 320, 640]:
        r = level(conc, max(conc * 20, 80))
        v = vitals()
        print(f"{r['conc']:>5} {r['reqs']:>6} {r['p50']:>7.1f} {r['p95']:>8.1f} "
              f"{r['p99']:>8.1f} {r['err']:>6.1f} {r['rps']:>7.0f}   {v}", flush=True)
        if knee is None and (r["err"] > 5.0 or r["p99"] > 2000.0):
            knee = conc
            print(f"  ^ KNEE at concurrency {conc}: err {r['err']:.0f}%, p99 {r['p99']:.0f}ms "
                  f"— this is where the bench starts to buckle")
    print("KNEE:", knee if knee else "not reached in tested range (CP held — raise the ramp)")


if __name__ == "__main__":
    main()

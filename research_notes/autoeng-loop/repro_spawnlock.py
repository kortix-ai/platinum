#!/usr/bin/env python3
"""Reproduce the spawn-lock pool deadlock and measure its blast radius.

One org fires a burst of `--burst` concurrent creates at a bench whose host
capacity is smaller than the burst, so some creates take schedule()'s
no-capacity branch (reconcileHostCapacity on the GLOBAL pool while holding the
per-org advisory lock + a pool connection). Meanwhile a bystander polls a
DB-backed endpoint every 0.5 s: its latency is what every OTHER tenant sees.

  BENCH_API=http://78.232.61.137:3000 BENCH_API_KEY=.. python3 repro_spawnlock.py --burst 32
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "ascent"))
from ascent.adapters.platinum_live import BenchTarget, leak_sweep  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--burst", type=int, default=32)
    ap.add_argument("--post-timeout", type=float, default=90.0)
    ap.add_argument("--prefill", type=int, default=0,
                    help="create this many sandboxes first and keep them running, so the burst meets a FULL host")
    a = ap.parse_args()
    t = BenchTarget()
    run_id = f"repro-{int(time.time())}"
    stop = threading.Event()
    probes = []

    prefill_ids = []
    if a.prefill:
        def fill(_):
            c, b, _ = t.req("POST", "/v1/sandboxes", {"template": "pt-base", "cpu": 1, "ram_mb": 512, "disk_gb": 2,
                                                      "metadata": {"bench_run": run_id}}, timeout=90)
            return (b or {}).get("id") if isinstance(b, dict) else None
        with cf.ThreadPoolExecutor(max_workers=8) as ex:   # under the deadlock threshold on purpose
            prefill_ids = [i for i in ex.map(fill, range(a.prefill)) if i]
        deadline = time.time() + 180
        while time.time() < deadline:
            states = [((t.req("GET", f"/v1/sandboxes/{i}", timeout=15)[1]) or {}).get("state") for i in prefill_ids]
            if all(s == "running" for s in states):
                break
            time.sleep(2)
        print(f"prefilled {len(prefill_ids)} running sandboxes", flush=True)

    def bystander():
        while not stop.is_set():
            t0 = time.time()
            code, _, ms = t.req("GET", "/v1/templates", timeout=60)
            probes.append({"t": round(t0, 2), "code": code, "ms": round(ms)})
            time.sleep(max(0.0, 0.5 - (time.time() - t0)))

    def create(_):
        code, b, ms = t.req("POST", "/v1/sandboxes", {"template": "pt-base", "cpu": 1, "ram_mb": 512, "disk_gb": 2,
                                                      "metadata": {"bench_run": run_id}}, timeout=a.post_timeout)
        b = b if isinstance(b, dict) else {}
        return {"code": code, "ms": round(ms), "id": b.get("id"),
                "why": (b.get("code") or b.get("error") or "")[:80]}

    th = threading.Thread(target=bystander, daemon=True)
    th.start()
    time.sleep(3)  # bystander baseline
    t_burst = time.time()
    with cf.ThreadPoolExecutor(max_workers=a.burst) as ex:
        res = list(ex.map(create, range(a.burst)))
    t_done = time.time()
    time.sleep(5)
    stop.set()
    th.join(timeout=65)

    # clean up whatever got created
    ids = [r["id"] for r in res if r["id"]] + prefill_ids
    with cf.ThreadPoolExecutor(max_workers=16) as ex:
        list(ex.map(lambda i: t.req("DELETE", f"/v1/sandboxes/{i}", timeout=60), ids))
    leaks = leak_sweep(t, run_id, wait_s=90)

    by = {}
    for r in res:
        k = f"{r['code']} {r['why']}".strip()
        by[k] = by.get(k, 0) + 1
    during = [p for p in probes if t_burst <= p["t"] <= t_done]
    base = [p for p in probes if p["t"] < t_burst]
    slow = [p for p in during if p["code"] != 200 or p["ms"] > 2000]
    out = {
        "burst": a.burst, "burst_wall_s": round(t_done - t_burst, 1),
        "create_outcomes": by,
        "create_ms_max": max(r["ms"] for r in res),
        "bystander_baseline_ms_max": max((p["ms"] for p in base), default=None),
        "bystander_during_ms_max": max((p["ms"] for p in during), default=None),
        "bystander_probes_during": len(during), "bystander_slow_or_failed": len(slow),
        "bystander_worst": sorted(during, key=lambda p: -p["ms"])[:3],
        "prefilled": len(prefill_ids), "created_by_burst": len(ids) - len(prefill_ids), "leaks_after_cleanup": leaks,
    }
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()

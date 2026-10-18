#!/usr/bin/env python3
"""E10 — do creates on a HOT template stop queueing behind snapshot fetches?

Prod, one day to 2026-10-14 (prod_tail.py): 91 of 104 creates that spent > 5 s in
"materialize" fetched nothing. They waited on the host's heavy-op gate (2 slots,
held for seconds by snapshot fetches) to run a ~3 ms freshness check on a
template already on disk. The fix (`HG`) asks casMat.Fresh before taking a slot.

Workload per block, both arms identical:
  background  a pool of stopped→started sandboxes whose local stop-snap is
              removed before each start, so every start fetches its snapshot
              from S3 under a FOREGROUND gate slot (what a migrated or evicted
              sandbox does on prod); `--fetchers` cycles run at once
  foreground  one create of the hot template every `--gap` s
Measured: each foreground create's `materialize=` (the gate wait + check) and
host total. ABBA over {A = prod, HG = prod + fix}.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, one_task, wait_idle  # noqa: E402
import ab_defrag  # noqa: E402
import twin  # noqa: E402

VMS = "/var/platinum/data/vms"


def now_host():
    return twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()


class Fetchers:
    """Keeps the heavy gate busy the way prod does: starts that must fetch."""

    def __init__(self, t, pool, conc, shape):
        self.t, self.pool_n, self.conc, self.shape = t, pool, conc, shape
        self.ids, self.halt = [], threading.Event()
        self.ops = {"fetch_starts": 0, "err": 0}

    def _state(self, sid, states, timeout=300):
        end = time.time() + timeout
        while time.time() < end and not self.halt.is_set():
            c, b, _ = self.t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
            if c == 200 and isinstance(b, dict) and b.get("state") in states:
                return True
            time.sleep(1)
        return False

    def start(self):
        cpu, ram, disk = self.shape
        def mk(_):
            c, b, _ = self.t.req("POST", "/v1/sandboxes", {"template": "kortix-twin", "cpu": cpu, "ram_mb": ram,
                                                            "disk_gb": disk, "metadata": {"bench_run": "e10-fetch-pool"}},
                                  timeout=90)
            return (b or {}).get("id") if isinstance(b, dict) else None
        with cf.ThreadPoolExecutor(8) as ex:
            self.ids = [i for i in ex.map(mk, range(self.pool_n)) if i]
        for i in self.ids:
            self._state(i, {"running"})
        self.threads = [threading.Thread(target=self._loop, args=(k,), daemon=True) for k in range(self.conc)]
        for th in self.threads:
            th.start()
        return len(self.ids)

    def _cycle(self, sid):
        since = now_host()
        self.t.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
        if not self._state(sid, {"stopped", "archived"}):
            self.ops["err"] += 1
            return
        # Both snapshot halves (rootfs + memory) must be in S3 before the local copy goes.
        end = time.time() + 300
        while time.time() < end and not self.halt.is_set():
            n = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                                 f"grep -c '\\[cas\\] uploaded id={sid} '").strip()
            if n.isdigit() and int(n) >= 2:
                break
            time.sleep(2)
        twin.ssh("epyc", f"sudo -n rm -rf {VMS}/{sid}/stop-snap")
        self.t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
        if self._state(sid, {"running"}):
            self.ops["fetch_starts"] += 1
        else:
            self.ops["err"] += 1

    def _loop(self, k):
        i = k
        while not self.halt.is_set() and self.ids:
            sid = self.ids[i % len(self.ids)]
            i += self.conc  # each thread owns its own slice of the pool: no sandbox is driven twice
            try:
                self._cycle(sid)
            except Exception:  # noqa: BLE001 — a failed cycle is counted, never fatal to the run
                self.ops["err"] += 1

    def stop(self):
        self.halt.set()
        for th in self.threads:
            th.join(timeout=400)
        for i in self.ids:
            self.t.req("DELETE", f"/v1/sandboxes/{i}", timeout=60)


def materialize_ms(since, ids):
    out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                           "grep -E '\\[perf\\] sbx_\\w+ (materialize|waitGuestReady)='")
    mat, tot, skipped = {}, {}, set()
    for line in out.splitlines():
        m = re.search(r"\[perf\] (sbx_\w+) materialize=(\d+)ms(.*)", line)
        if m and m.group(1) in ids:
            mat[m.group(1)] = int(m.group(2))
            if "gate=skipped" in m.group(3):
                skipped.add(m.group(1))
        m = re.search(r"\[perf\] (sbx_\w+) waitGuestReady=\d+ms total=(\d+)ms", line)
        if m and m.group(1) in ids:
            tot[m.group(1)] = int(m.group(2))
    return mat, tot, skipped


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--blocks", type=int, default=1)
    ap.add_argument("--minutes", type=float, default=6)
    ap.add_argument("--gap", type=float, default=8.0)
    ap.add_argument("--pool", type=int, default=6)
    ap.add_argument("--fetchers", type=int, default=3)
    ap.add_argument("--out", default=os.environ.get("E10_OUT", "e10.jsonl"))
    a = ap.parse_args()
    t = BenchTarget()
    order = []
    for _ in range(a.blocks):
        order += ["A", "HG", "HG", "A"]
    shape = (4, 8192, 20)
    try:
        for i, arm in enumerate(order):
            ab_defrag.install(arm)
            wait_idle(t)
            bg = Fetchers(t, a.pool, a.fetchers, shape)
            up = bg.start()
            time.sleep(20)  # let the first fetch cycles get the gate busy
            since, t0, ids = now_host(), time.time(), []
            lock = threading.Lock()

            def fg(at, run):
                time.sleep(max(0.0, at - time.time()))
                r = one_task(t, "kortix-twin", *shape, run, hold_s=10.0, ready_timeout=180.0, retries=8)
                with lock:
                    ids.append(r.get("id"))
            run_id = f"e10-{arm}-{i}-{int(t0)}"
            with cf.ThreadPoolExecutor(16) as ex:
                futs = [ex.submit(fg, t0 + k * a.gap, run_id) for k in range(int(a.minutes * 60 / a.gap))]
                for f in futs:
                    f.result()
            bg.stop()
            time.sleep(3)
            mat, tot, skipped = materialize_ms(since, set(filter(None, ids)))
            mv, tv = sorted(mat.values()), sorted(tot.values())
            q = lambda v, p: v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None  # noqa: E731
            rec = {"arm": arm, "i": i, "creates": len(ids), "with_perf": len(mat), "gate_skipped": len(skipped),
                   "fetch_starts": bg.ops["fetch_starts"], "fetch_err": bg.ops["err"], "pool": up,
                   "materialize_ms": mat, "total_ms": tot}
            with open(a.out, "a") as f:
                f.write(json.dumps(rec) + "\n")
            print(f"[{i}] {arm:2s}: {len(ids)} creates ({len(skipped)} gate=skipped) under {bg.ops['fetch_starts']} fetch-starts "
                  f"(err {bg.ops['err']}) | materialize p50 {q(mv,.5)} p90 {q(mv,.9)} max {mv[-1] if mv else None} ms | "
                  f"host total p50 {q(tv,.5)} p90 {q(tv,.9)} max {tv[-1] if tv else None} ms", flush=True)
    finally:
        ab_defrag.install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()

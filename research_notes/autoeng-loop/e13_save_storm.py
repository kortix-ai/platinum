#!/usr/bin/env python3
"""E13: does a create's guest boot stall while several sandboxes on the same host
save their stop snapshots at once, and which host I/O knob removes the stall?

Prod, 24 h to 2026-10-15 (read-only, BENCH.md "guest_boot"): a first boot is slow
(waitGuestReady >= 3.5 s) in 0.5 % of creates with no stop snapshot ("paused+
saved") in flight on its host, 4.2 % with one, 20 % with two, 55 % with three or
more. E3 replayed prod's AVERAGE stop rate and saw +36 ms; it never put several
saves on top of one boot. This does, on purpose.

A trial:
  S  a pool of --pool sandboxes, each with --dirty-gb of random data in guest RAM
     (so its memory snapshot is real bytes), is stopped all at once; --lag s later
     one measured sandbox is created (verified, held, deleted); then the pool is
     started again and re-dirtied.
  C  the same measured create with nothing else happening.
Trials interleave C/S inside each arm. Arms are host I/O settings, applied to
the twin and restored at the end (originals read first):
  base      the twin as it is (none scheduler, prod's sysctls)
  dirty     vm.dirty_background_bytes=256 MiB, vm.dirty_bytes=1 GiB: a saver
            blocks in balance_dirty_pages instead of queueing GBs of writeback
  qdepth    nr_requests=64 on both NVMe members (prod's none hosts run 1023)
Per measured create: waitGuestReady, host total, cloneRootfs other= (the
journal add's fsync), and how many pool saves overlapped its boot window (from
the twin's own "paused+saved" lines). Per stop: its save time, the cost side.

  python3 e13_save_storm.py --ledger e13.jsonl --arms base,dirty,qdepth --trials 8
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, one_task, wait_idle  # noqa: E402
from ab_analyze import mwu  # noqa: E402
import twin  # noqa: E402

TPL = "kortix-twin"
SHAPE = (4, 8192, 20)
NVME = ("nvme0n1", "nvme1n1")


def sh(cmd, timeout=180):
    return twin.ssh("epyc", cmd, timeout=timeout)


def now():
    return sh("date '+%Y-%m-%d %H:%M:%S'").strip()


def read_knobs():
    out = sh("sysctl -n vm.dirty_background_bytes vm.dirty_bytes vm.dirty_background_ratio vm.dirty_ratio; "
             + "; ".join(f"cat /sys/block/{d}/queue/nr_requests" for d in NVME))
    v = out.split()
    return {"dirty_background_bytes": v[0], "dirty_bytes": v[1], "dirty_background_ratio": v[2],
            "dirty_ratio": v[3], "nr_requests": {d: v[4 + i] for i, d in enumerate(NVME)}}


def apply_knobs(arm, orig):
    # Restore everything first, so arms never stack.
    if orig["dirty_bytes"] != "0":
        cmd = f"sysctl -qw vm.dirty_bytes={orig['dirty_bytes']} vm.dirty_background_bytes={orig['dirty_background_bytes']}"
    else:
        cmd = f"sysctl -qw vm.dirty_ratio={orig['dirty_ratio']} vm.dirty_background_ratio={orig['dirty_background_ratio']}"
    cmds = [cmd] + [f"echo {orig['nr_requests'][d]} > /sys/block/{d}/queue/nr_requests" for d in NVME]
    if arm == "dirty":
        cmds.append("sysctl -qw vm.dirty_background_bytes=268435456 vm.dirty_bytes=1073741824")
    elif arm == "qdepth":
        cmds += [f"echo 64 > /sys/block/{d}/queue/nr_requests" for d in NVME]
    elif arm != "base":
        raise ValueError(arm)
    sh("sudo -n sh -c '" + " && ".join(cmds) + "'")
    return read_knobs()


class Pool:
    def __init__(self, t, n, dirty_gb):
        self.t, self.n, self.dirty_gb = t, n, dirty_gb
        self.ids = []

    def _wait(self, sid, states, timeout=240):
        end = time.time() + timeout
        while time.time() < end:
            c, b, _ = self.t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
            if c == 200 and isinstance(b, dict) and b.get("state") in states:
                return b.get("state")
            time.sleep(0.5)
        return None

    def _create(self, _):
        cpu, ram, disk = SHAPE
        c, b, _ = self.t.req("POST", "/v1/sandboxes", {"template": TPL, "cpu": cpu, "ram_mb": ram, "disk_gb": disk,
                                                       "metadata": {"bench_run": "churn-pool-e13"}}, timeout=60)
        sid = (b or {}).get("id") if isinstance(b, dict) else None
        return sid if sid and self._wait(sid, {"running"}) else None

    def dirty(self):
        # Random bytes in guest RAM (tmpfs), so the memory snapshot is real data.
        cmd = f"head -c {self.dirty_gb}G /dev/urandom > /dev/shm/e13 && sync && echo ok"
        with cf.ThreadPoolExecutor(self.n) as ex:
            return list(ex.map(lambda s: self.t.req("POST", f"/v1/sandboxes/{s}/exec",
                                                    {"cmd": cmd, "timeout_ms": 120000}, timeout=150)[0], self.ids))

    def up(self):
        with cf.ThreadPoolExecutor(self.n) as ex:
            self.ids = [i for i in ex.map(self._create, range(self.n)) if i]
        self.dirty()
        return len(self.ids)

    def stop_all(self):
        t0 = time.time()
        with cf.ThreadPoolExecutor(self.n) as ex:
            list(ex.map(lambda s: self.t.req("POST", f"/v1/sandboxes/{s}/stop", {}, timeout=120), self.ids))
        return t0

    def wait_stopped(self):
        with cf.ThreadPoolExecutor(self.n) as ex:
            return list(ex.map(lambda s: self._wait(s, {"stopped", "archived"}), self.ids))

    def start_all(self):
        with cf.ThreadPoolExecutor(self.n) as ex:
            list(ex.map(lambda s: self.t.req("POST", f"/v1/sandboxes/{s}/start", {}, timeout=120), self.ids))
            list(ex.map(lambda s: self._wait(s, {"running"}), self.ids))
        self.dirty()

    def down(self):
        for s in self.ids:
            self.t.req("DELETE", f"/v1/sandboxes/{s}", timeout=60)


SAVE = re.compile(r"^(\d+\.\d+) .*?(sbx_\w+).*paused\+saved.*?(?:in |=)(\d+(?:\.\d+)?)(ms|s)\b")


def saves_since(since):
    """(end_ts, sbx, dur_s) for every "paused+saved" line since `since`."""
    out = sh(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o short-unix | grep 'paused+saved'")
    res = []
    for ln in out.splitlines():
        m = SAVE.search(ln)
        if m:
            d = float(m.group(3)) / (1000.0 if m.group(4) == "ms" else 1.0)
            res.append((float(m.group(1)), m.group(2), d))
    return res, out.splitlines()[:2]


def trial(t, pool, kind, lag, label):
    since = now()
    t_stop = pool.stop_all() if kind == "S" else None
    if kind == "S":
        time.sleep(lag)
    t_create = time.time()
    rec = one_task(t, TPL, *SHAPE, f"e13-{label}", hold_s=2.0, ready_timeout=180.0, retries=8)
    if kind == "S":
        pool.wait_stopped()
    time.sleep(2)
    perf = twin.host_perf("epyc", since).get(rec.get("id") or "", {})
    saves, sample = saves_since(since) if kind == "S" else ([], [])
    if kind == "S":
        pool.start_all()
    pool_ids = set(pool.ids)
    # Saves whose [end - dur, end] overlaps this create's first second..ready.
    w0, w1 = t_create, t_create + (perf.get("total", 0) / 1000.0) + 1.0
    overlap = sum(1 for end, sid, d in saves if sid in pool_ids and end - d <= w1 and end >= w0)
    return {"kind": kind, "id": rec.get("id"), "outcome": rec.get("outcome"), "lag": lag if kind == "S" else None,
            "waitGuestReady": perf.get("waitGuestReady"), "total": perf.get("total"),
            "cloneRootfs": perf.get("cloneRootfs"), "other": perf.get("other"), "startVM": perf.get("startVM"),
            "saves": [round(d, 2) for _, sid, d in saves if sid in pool_ids], "overlap": overlap,
            "save_lines_sample": sample, "t_stop": t_stop, "t_create": t_create}


def q(v, p):
    v = sorted(x for x in v if x is not None)
    return v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ledger", default="e13.jsonl")
    ap.add_argument("--arms", default="base,dirty,qdepth")
    ap.add_argument("--trials", type=int, default=8, help="per kind per arm")
    ap.add_argument("--pool", type=int, default=3)
    ap.add_argument("--dirty-gb", type=int, default=3)
    ap.add_argument("--lag", type=float, default=1.0)
    a = ap.parse_args()
    t = BenchTarget()
    wait_idle(t)
    orig = read_knobs()
    print("original knobs", orig, flush=True)
    pool = Pool(t, a.pool, a.dirty_gb)
    led = open(a.ledger, "a")
    try:
        print("pool up:", pool.up(), flush=True)
        for arm in a.arms.split(","):
            knobs = apply_knobs(arm, orig)
            print(f"== arm {arm}: {knobs}", flush=True)
            for i in range(a.trials):
                for kind in (("C", "S") if i % 2 == 0 else ("S", "C")):
                    r = trial(t, pool, kind, a.lag, f"{arm}-{kind}")
                    r.update({"arm": arm, "i": i, "knobs": knobs})
                    led.write(json.dumps(r) + "\n")
                    led.flush()
                    print(f"{arm:7s} {kind} #{i} {r['outcome']} wgr {r['waitGuestReady']} total {r['total']} other {r['other']} "
                          f"overlap {r['overlap']} saves {r['saves']}", flush=True)
                    time.sleep(3)
    finally:
        apply_knobs("base", orig)
        print("restored knobs", read_knobs(), flush=True)
        pool.down()
        led.close()
    rows = [json.loads(ln) for ln in open(a.ledger)]
    for arm in a.arms.split(","):
        for kind in "CS":
            r = [x for x in rows if x.get("arm") == arm and x["kind"] == kind]
            w = [x["waitGuestReady"] for x in r]
            s = [d for x in r for d in x["saves"]]
            print(f"{arm:7s} {kind} n={len(r)} wgr p50 {q(w, .5)} p90 {q(w, .9)} max {q(w, 1)} | "
                  f"total p50 {q([x['total'] for x in r], .5)} | other p50 {q([x['other'] for x in r], .5)} | save p50 {q(s, .5)} s")
        c = [x["waitGuestReady"] for x in rows if x.get("arm") == arm and x["kind"] == "C" and x["waitGuestReady"]]
        s = [x["waitGuestReady"] for x in rows if x.get("arm") == arm and x["kind"] == "S" and x["waitGuestReady"]]
        if c and s:
            print(f"{arm:7s} S vs C waitGuestReady MWU p={mwu(s, c):.3g}")
    base = [x["waitGuestReady"] for x in rows if x.get("arm") == "base" and x["kind"] == "S" and x["waitGuestReady"]]
    for arm in a.arms.split(",")[1:]:
        s = [x["waitGuestReady"] for x in rows if x.get("arm") == arm and x["kind"] == "S" and x["waitGuestReady"]]
        if base and s:
            print(f"S: {arm} vs base waitGuestReady MWU p={mwu(s, base):.3g}")


if __name__ == "__main__":
    main()

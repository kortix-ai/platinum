#!/usr/bin/env python3
"""E10b — the hot-template create behind a FULL heavy-op gate, deterministically.

E10 (a steady stream of fetching starts) could not fill the gate on the twin:
a fetch there takes ~2.6 s (local chunk-cache hits) and one started every ~14 s,
so two were rarely in flight together, and prod's binary showed no wait
(materialize p50 2 ms over 45 creates). Prod hosts run longer, overlapping
fetches. This version builds the prod moment on purpose:

  armed pool   stopped sandboxes whose snapshot is in S3 and whose local stop-snap
               was removed, so a start must fetch under a foreground gate slot
  one trial    start two armed sandboxes, wait `--lead` s (both fetches now hold
               both slots), create one sandbox of the hot template, record its
               `materialize=` (gate wait + freshness check); the two re-arm in the
               background (stop → upload → remove stop-snap)

ABBA over {A = prod, HG = prod + #1571}.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import queue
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
SHAPE = (4, 8192, 20)


def host_now():
    return twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()


def state(t, sid, states, timeout=300):
    end = time.time() + timeout
    while time.time() < end:
        c, b, _ = t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
        if c == 200 and isinstance(b, dict) and b.get("state") in states:
            return True
        time.sleep(1)
    return False


def arm(t, sid):
    """running -> stopped, snapshot PUBLISHED, local stop-snap removed.

    Waits for the agent's publication line ("sandbox <id> snap → S3 elapsed="),
    not just the chunk uploads: the sidecar PUT and snap_refs land after them.
    Evicting before publication deleted the only complete copy and the start
    cold-booted (twin 2026-10-16 11:11, release-prod-a35360a-confirm: a sidecar PUT
    timed out, RAM lost, scored as the candidate's failure). Prod's evictor only
    drops pushed snapshots, so this mirrors prod. Returns False when publication
    is not confirmed: the caller skips the trial as a harness event."""
    since = host_now()
    t.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
    if not state(t, sid, {"stopped", "archived"}):
        return False
    end = time.time() + 300
    published = False
    while time.time() < end:
        out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                               f"grep -E 'sandbox {sid} (snap → S3 elapsed=|snap→S3 failed)' | tail -1")
        if "snap → S3 elapsed=" in out:
            published = True
            break
        if "snap→S3 failed" in out:
            break
        time.sleep(2)
    if not published:
        return False
    twin.ssh("epyc", f"sudo -n rm -rf {VMS}/{sid}/stop-snap")
    return True


def materialize_of(since, sid):
    out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                           f"grep -E '\\[perf\\] {sid} (materialize|waitGuestReady)='")
    m = re.search(r"materialize=(\d+)ms(.*)", out)
    tot = re.search(r"total=(\d+)ms", out)
    return (int(m.group(1)) if m else None, bool(m and "gate=skipped" in m.group(2)),
            int(tot.group(1)) if tot else None)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--trials", type=int, default=10)
    ap.add_argument("--pool", type=int, default=8)
    ap.add_argument("--lead", type=float, default=1.0)
    ap.add_argument("--gap", type=float, default=15.0)
    ap.add_argument("--out", default=os.environ.get("E10_OUT", "e10b.jsonl"))
    a = ap.parse_args()
    t = BenchTarget()
    ab_defrag.install("A")
    wait_idle(t)
    ids = []
    with cf.ThreadPoolExecutor(8) as ex:
        def mk(_):
            c, b, _ = t.req("POST", "/v1/sandboxes", {"template": "kortix-twin", "cpu": SHAPE[0], "ram_mb": SHAPE[1],
                                                      "disk_gb": SHAPE[2], "metadata": {"bench_run": "e10b-pool"}}, timeout=90)
            return (b or {}).get("id") if isinstance(b, dict) else None
        ids = [i for i in ex.map(mk, range(a.pool)) if i]
        for i in ids:
            state(t, i, {"running"})
        armed_ok = list(ex.map(lambda s: arm(t, s), ids))
    armed: queue.Queue = queue.Queue()
    for sid, ok in zip(ids, armed_ok):
        if ok:
            armed.put(sid)
    print(f"pool {len(ids)}, armed {armed.qsize()}", flush=True)
    rearm = cf.ThreadPoolExecutor(8)

    def cycle_back(sid):
        if state(t, sid, {"running"}) and arm(t, sid):
            armed.put(sid)

    order = ["A", "HG", "HG", "A"]
    try:
        for i, arm_name in enumerate(order):
            ab_defrag.install(arm_name)
            time.sleep(5)
            rows = []
            for k in range(a.trials):
                pair = [armed.get(timeout=600), armed.get(timeout=600)]
                since = host_now()
                for sid in pair:
                    t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
                time.sleep(a.lead)
                r = one_task(t, "kortix-twin", *SHAPE, f"e10b-{arm_name}-{i}", hold_s=3.0, ready_timeout=180.0, retries=8)
                for sid in pair:
                    rearm.submit(cycle_back, sid)
                time.sleep(2)
                mat, skipped, tot = materialize_of(since, r.get("id") or "none")
                fetching = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                                            "grep -c 'source=fetch reason=local-missing-or-invalid'").strip()
                rows.append({"materialize_ms": mat, "gate_skipped": skipped, "total_ms": tot,
                             "fetches_started": int(fetching or 0), "outcome": r.get("outcome")})
                time.sleep(max(0.0, a.gap - 2))
            mv = sorted(x["materialize_ms"] for x in rows if x["materialize_ms"] is not None)
            tv = sorted(x["total_ms"] for x in rows if x["total_ms"] is not None)
            q = lambda v, p: v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None  # noqa: E731
            with open(a.out, "a") as f:
                f.write(json.dumps({"arm": arm_name, "block": i, "rows": rows}) + "\n")
            print(f"[{i}] {arm_name:2s}: {len(rows)} creates, {sum(x['gate_skipped'] for x in rows)} gate=skipped, "
                  f"fetches/trial {[x['fetches_started'] for x in rows]} | materialize p50 {q(mv,.5)} p90 {q(mv,.9)} "
                  f"max {mv[-1] if mv else None} ms | host total p50 {q(tv,.5)} max {tv[-1] if tv else None} ms", flush=True)
    finally:
        rearm.shutdown(wait=True)
        for sid in ids:
            t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
        ab_defrag.install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()

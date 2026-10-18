#!/usr/bin/env python3
"""E9 — the scheduler-drift × ioprio-leak coupling, measured.

Prod: 1 of 5 hosts runs mq-deadline (I/O classes enforced), 4 run `none` (classes
ignored), and every host-agent has ~90% of its threads stuck in the IDLE class
(P7). The documented intent is mq-deadline everywhere. Question: what happens to
create latency on a busy host if the fleet gets mq-deadline (a) with the leak, and
(b) with #1565?

2×2 on the twin, ABBA over the four cells:
  sched ∈ {none, mq-deadline} (both NVMe members of the data RAID0)
  agent ∈ {A = prod, IO = prod + #1565}
Each block: set the scheduler, install the binary (fresh agent), prime it with one
template build (prod's steady state: one build leaves A at ~92% IDLE threads, E8),
raise heavy background churn (stop→snapshot→upload→start), then replay prod's
create arrival process for `--minutes`. The churn pool and primer template are torn
down at block end; the scheduler is restored to `none` and the agent to A at exit.
"""
from __future__ import annotations

import argparse
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, Ledger, wait_idle  # noqa: E402
import ab_defrag  # noqa: E402
import e8_ioprio  # noqa: E402
import twin  # noqa: E402

DISKS = ("nvme0n1", "nvme1n1")


def set_sched(s):
    twin.ssh("epyc", " && ".join(f"echo {s} | sudo -n tee /sys/block/{d}/queue/scheduler >/dev/null" for d in DISKS))
    return twin.ssh("epyc", " ; ".join(f"cat /sys/block/{d}/queue/scheduler" for d in DISKS)).split()


def drop_templates(prefix):
    cmd = ("set -a; . /etc/platinum/control-plane.env; set +a; "
           "for id in $(curl -s http://127.0.0.1:3000/v1/templates -H \"Authorization: Bearer $ADMIN_TOKEN\" | "
           "python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get(\"templates\",d) if isinstance(d,dict) else d; "
           f"print(\" \".join(t[\"id\"] for t in d if t.get(\"name\",\"\").startswith(\"{prefix}\")))'); do "
           "curl -s -o /dev/null -X DELETE http://127.0.0.1:3000/v1/templates/$id -H \"Authorization: Bearer $ADMIN_TOKEN\"; done")
    twin.HOSTS.setdefault("cp", e8_ioprio.CP)
    twin.ssh("cp", cmd)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=int, default=6)
    ap.add_argument("--intensity", type=float, default=3.0)
    ap.add_argument("--pool", type=int, default=16)
    ap.add_argument("--stops-per-min", type=float, default=10.0)
    ap.add_argument("--blocks", type=int, default=1, help="ABBA repeats over the 4 cells")
    ap.add_argument("--ledger", default=os.environ.get("E9_LEDGER", "e9-ledger.jsonl"))
    a = ap.parse_args()
    t = BenchTarget()
    led = Ledger(a.ledger)
    cells = [("none", "A"), ("mq-deadline", "A"), ("mq-deadline", "IO"), ("none", "IO")]
    order = []
    for _ in range(a.blocks):
        order += cells + cells[::-1]
    run_wait_idle = twin.wait_idle
    try:
        for i, (sched, arm) in enumerate(order):
            got = set_sched(sched)
            ab_defrag.install(arm)
            prime = e8_ioprio.trigger_build(arm, "python:3.12-slim", 4096)
            cls = e8_ioprio.classes()
            twin.wait_idle = run_wait_idle
            wait_idle(t)
            bg = twin.Churn(t, "kortix-twin", (4, 8192, 20), a.pool, a.stops_per_min)
            up = bg.start()
            twin.wait_idle = lambda *_a, **_k: None  # the churn pool holds vCPU by design
            try:
                s, perf = twin.run(t, "epyc", 0, a.minutes, a.intensity, "kortix-twin", (4, 8192, 20), 20.0, led,
                                   seed=100 + i, extra={"arm": f"{sched}/{arm}", "sched": sched, "agent": arm,
                                                        "block": i, "ioprio_after_prime": cls})
            finally:
                bg.stop()
            tot = sorted(d.get("total", 0) for d in perf.values())
            q = lambda p: tot[min(len(tot) - 1, int(p * (len(tot) - 1)))] if tot else None  # noqa: E731
            print(f"[{i}] {sched:11s}/{arm:2s} sched={got} | {cls} | churn {up} up, {bg.ops} | "
                  f"{s['verified']}/{s['n']} host total p50 {q(.5)} p90 {q(.9)} p99 {q(.99)} max {tot[-1] if tot else None}",
                  flush=True)
            drop_templates(f"e8-{arm.lower()}-")
    finally:
        twin.wait_idle = run_wait_idle
        print("restore:", set_sched("none"), flush=True)
        ab_defrag.install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()

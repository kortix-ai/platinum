#!/usr/bin/env python3
"""E4 — does a defragmented template make real creates faster?

Two byte-identical versions of the twin template's rootfs live side by side on
the host: A = as materialized from CAS chunks (~9k extents), B = rewritten once
into a contiguous file (2 extents). Before each run the chosen one is renamed
into place (atomic; host-agent opens the path at clone time). Counterbalanced
ABBA blocks; each run = 8 solo creates (k=1) + one 16-wide burst (k=16).

  BENCH_API=.. BENCH_API_KEY=.. BENCH_ADMIN_TOKEN=.. python3 ab_template.py --blocks 2
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, Ledger, storm  # noqa: E402
import twin  # noqa: E402

TPL = "/var/platinum/data/templates/kortix-twin"


def prepare():
    out = twin.ssh("epyc", f"""sudo -n bash -c '
set -e; cd {TPL}
[ -f rootfs.A ] || cp --reflink=always rootfs.ext4 rootfs.A
[ -f rootfs.B ] || {{ cp --reflink=never --sparse=always rootfs.A rootfs.B.tmp && sync && mv rootfs.B.tmp rootfs.B; }}
cmp -s rootfs.A rootfs.B && echo identical
filefrag rootfs.A rootfs.B'""", timeout=600)
    return out


def use(arm):
    return twin.ssh("epyc", f"sudo -n bash -c 'cd {TPL} && cp --reflink=always rootfs.{arm} rootfs.ext4.new && "
                            f"mv rootfs.ext4.new rootfs.ext4 && filefrag rootfs.ext4'").strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--blocks", type=int, default=2)
    ap.add_argument("--out", default=os.environ.get("AB_OUT", "ab_template.jsonl"))
    a = ap.parse_args()
    print(prepare(), flush=True)
    t = BenchTarget()
    led = Ledger()
    order = []
    for _ in range(a.blocks):
        order += ["A", "B", "B", "A"]
    try:
        for i, arm in enumerate(order):
            frag = use(arm)
            for label, n, conc in (("k1", 8, 1), ("k16", 16, 16)):
                since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
                s = storm(t, n, conc, "kortix-twin", 4, 8192, 20, label=f"tpl-{arm}-{label}", ledger=led,
                          retries=8, extra={"arm": arm, "k": label, "i": i})
                time.sleep(2)
                mine = {r for r in ()}  # perf filtered by run below
                perf = twin.host_perf("epyc", since)
                rec = {"arm": arm, "i": i, "k": label, "template": frag, "perf": perf,
                       "summary": {k: s[k] for k in ("n", "verified", "ready_p50", "ready_p95", "srv_p50", "srv_p95", "leaks")}}
                with open(a.out, "a") as f:
                    f.write(json.dumps(rec) + "\n")
                cp = sorted(d.get("cp.work", 0) for d in perf.values())
                tot = sorted(d.get("total", 0) for d in perf.values())
                print(f"[{i}] {arm} {label}: {s['verified']}/{s['n']} srv p50 {s['srv_p50']} p95 {s['srv_p95']} | "
                      f"host cp.work p50 {cp[len(cp)//2] if cp else None} total p50 {tot[len(tot)//2] if tot else None}", flush=True)
    finally:
        print("restore A:", use("A"), flush=True)


if __name__ == "__main__":
    main()

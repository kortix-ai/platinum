#!/usr/bin/env python3
"""E7 — the prod upgrade path for template compaction: a template materialized
by the OLD agent, then the agent upgraded (prod + H-DEFRAG + BACKFILL). The first
create must schedule a background compaction of the pre-existing fragmented file;
later creates must be fast. Control arm: same steps, prod binary throughout.

Per run: install prod A, drop the template, one create (materializes it the old,
fragmented way); then install the arm's binary (A or BF), one create (for BF: the
backfill trigger), wait for the compaction line (BF) / same wall time (A); then
8 solo creates + one 16-wide burst. ABBA blocks.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, Ledger, storm  # noqa: E402
import ab_defrag  # noqa: E402  (install(), TPL_DIR)
import twin  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--blocks", type=int, default=2)
    ap.add_argument("--out", default=os.environ.get("AB_OUT", "ab_backfill.jsonl"))
    a = ap.parse_args()
    t = BenchTarget()
    led = Ledger()
    order = []
    for _ in range(a.blocks):
        order += ["A", "BF", "BF", "A"]
    try:
        for i, arm in enumerate(order):
            ab_defrag.install("A")
            twin.ssh("epyc", f"sudo -n rm -rf {ab_defrag.TPL_DIR}")
            storm(t, 1, 1, "kortix-twin", 4, 8192, 20, label=f"bf-materialize-{arm}", retries=8)
            frag0 = twin.ssh("epyc", f"sudo -n filefrag {ab_defrag.TPL_DIR}/rootfs.ext4").split(":")[-1].strip()
            ab_defrag.install(arm)
            since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
            storm(t, 1, 1, "kortix-twin", 4, 8192, 20, label=f"bf-trigger-{arm}", retries=8)
            t0, line = time.time(), ""
            while time.time() - t0 < 180:
                out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                                       f"grep '\\[cas\\] compact ' | grep -vE 'outcome=(scheduled|skipped)' | tail -1")
                if out.strip():
                    line = out.strip()
                    break
                if arm == "A" and time.time() - t0 > 30:
                    break
                time.sleep(3)
            frag1 = twin.ssh("epyc", f"sudo -n filefrag {ab_defrag.TPL_DIR}/rootfs.ext4").split(":")[-1].strip()
            m = re.search(r"outcome=(\w+) extents_before=(-?\d+) extents_after=(-?\d+).*?elapsed_ms=(\d+)", line)
            print(f"[{i}] {arm}: materialized as {frag0}; backfill {m.groups() if m else 'none'} → now {frag1}", flush=True)
            for label, n, conc in (("k1", 8, 1), ("k16", 16, 16)):
                since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
                s = storm(t, n, conc, "kortix-twin", 4, 8192, 20, label=f"bf-{arm}-{label}", ledger=led,
                          retries=8, extra={"arm": arm, "k": label, "i": i})
                time.sleep(2)
                perf = twin.host_perf("epyc", since)
                with open(a.out, "a") as f:
                    f.write(json.dumps({"arm": arm, "i": i, "k": label, "backfill": line, "frag_before": frag0,
                                        "frag_after": frag1, "perf": perf,
                                        "summary": {k: s[k] for k in ("n", "verified", "srv_p50", "srv_p95", "leaks")}}) + "\n")
                tot = sorted(d.get("total", 0) for d in perf.values())
                cp = sorted(d.get("cp.work", 0) for d in perf.values())
                print(f"    {label}: {s['verified']}/{s['n']} srv p50 {s['srv_p50']} p95 {s['srv_p95']} | cp.work p50 "
                      f"{cp[len(cp)//2] if cp else None} total p50 {tot[len(tot)//2] if tot else None}", flush=True)
    finally:
        ab_defrag.install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()

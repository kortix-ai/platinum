#!/usr/bin/env python3
"""E3 analysis: foreground create phases with vs without background stop/start
churn on the same host. Arms come from the ledger rows (newer runs) or, for the
first run (which wrote no arm), from the fixed OFF, ON, ON, OFF block order.

  python3 e3_analyze.py e3-ledger.jsonl
"""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ab_analyze import boot_ci, med, mwu, pct  # noqa: E402

PHASES = ("total", "startVM", "cloneRootfs", "cp.work", "waitGuestReady", "materialize", "other")


def main(path):
    rows = [json.loads(l) for l in open(path) if l.strip()]
    rows = [r for r in rows if r.get("kind") == "run" and r["summary"].get("label", "").startswith("twin-")]
    order = ["off", "on", "on", "off"]
    by = {"off": [], "on": []}
    for i, r in enumerate(rows):
        arm = r["summary"].get("arm") or order[i % 4]
        by[arm].extend(r["perf"].values())
    print(f"foreground creates: off={len(by['off'])} on={len(by['on'])}\n")
    for ph in PHASES:
        a = [d[ph] for d in by["off"] if ph in d]
        b = [d[ph] for d in by["on"] if ph in d]
        if not a or not b:
            continue
        lo, hi = boot_ci(a, b)
        p90lo, p90hi = boot_ci(a, b, stat=lambda v: pct(v, 0.9))
        dm = med(b) - med(a)
        d90 = pct(b, 0.9) - pct(a, 0.9)
        print(f"{ph:15s} off p50 {med(a):6.0f} p90 {pct(a,.9):6.0f} p99 {pct(a,.99):6.0f} | on p50 {med(b):6.0f} p90 {pct(b,.9):6.0f} "
              f"p99 {pct(b,.99):6.0f} | Δp50 {dm:+6.0f} CI[{lo:+.0f},{hi:+.0f}] Δp90 {d90:+6.0f} CI[{p90lo:+.0f},{p90hi:+.0f}] p={mwu(a,b):.2g}")


if __name__ == "__main__":
    main(sys.argv[1])

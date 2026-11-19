#!/usr/bin/env python3
"""E9 analysis: create latency per (scheduler, agent) cell, and the two contrasts
that decide the rollout order: mq-deadline vs none under each agent.

  python3 e9_analyze.py e9-ledger.jsonl
"""
from __future__ import annotations

import json
import sys

from ab_analyze import boot_ci, med, mwu, pct

PHASES = ("total", "cloneRootfs", "startVM", "waitGuestReady")


def main(path):
    cells = {}
    for line in open(path):
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue  # torn tail
        if rec.get("kind") != "run":
            continue
        arm = rec["summary"].get("arm")
        for d in rec.get("perf", {}).values():
            c = cells.setdefault(arm, {p: [] for p in PHASES})
            for p in PHASES:
                if p in d:
                    c[p].append(d[p])
    order = ["none/A", "mq-deadline/A", "none/IO", "mq-deadline/IO"]
    print(f"{'cell':16s} {'n':>4s} " + " ".join(f"{p+' p50':>17s} {'p90':>6s} {'p99':>6s}" for p in ("total", "waitGuestReady")))
    for arm in order:
        c = cells.get(arm)
        if not c:
            continue
        print(f"{arm:16s} {len(c['total']):4d} " + " ".join(
            f"{med(c[p]):17.0f} {pct(c[p], .9):6.0f} {pct(c[p], .99):6.0f}" for p in ("total", "waitGuestReady")))
    print()
    for a, b, what in (("none/A", "mq-deadline/A", "mq-deadline WITH the leak (the coupling trap)"),
                       ("none/IO", "mq-deadline/IO", "mq-deadline after #1565"),
                       ("none/A", "none/IO", "#1565 alone, scheduler unchanged (prod today)")):
        if a not in cells or b not in cells:
            continue
        print(what)
        for p in PHASES:
            x, y = cells[a][p], cells[b][p]
            if len(x) < 5 or len(y) < 5:
                continue
            lo, hi = boot_ci(x, y)
            lo9, hi9 = boot_ci(x, y, stat=lambda v: pct(v, .9))
            print(f"  {p:15s} p50 {med(x):6.0f} → {med(y):6.0f} ({100*(med(y)-med(x))/med(x):+5.1f}%, 95% CI [{lo:+.0f}, {hi:+.0f}], "
                  f"p={mwu(x, y):.2g}) | p90 {pct(x,.9):6.0f} → {pct(y,.9):6.0f} (CI [{lo9:+.0f}, {hi9:+.0f}])")


if __name__ == "__main__":
    main(sys.argv[1])

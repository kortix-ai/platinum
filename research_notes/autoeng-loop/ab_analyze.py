#!/usr/bin/env python3
"""Analyze ab_hostagent.py output: is B different from A, by how much, how sure.

Per-sandbox metrics (client ready, server created->started, host phases) are
compared with a two-sided Mann-Whitney U test (normal approximation, tie
corrected) and a bootstrap 95% CI on the difference of medians. Run-level p95s
are listed per arm too, because a tail metric pooled across runs can hide a
single bad run. Dependency-free.

  python3 ab_analyze.py ab_results.jsonl ab-ledger.jsonl
"""
from __future__ import annotations

import json
import math
import random
import sys


def mwu(a, b):
    """Two-sided Mann-Whitney U p-value, normal approximation with tie correction."""
    n1, n2 = len(a), len(b)
    allv = sorted([(v, 0) for v in a] + [(v, 1) for v in b])
    ranks, i = [0.0] * len(allv), 0
    ties = 0.0
    while i < len(allv):
        j = i
        while j + 1 < len(allv) and allv[j + 1][0] == allv[i][0]:
            j += 1
        r = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[k] = r
        t = j - i + 1
        ties += t ** 3 - t
        i = j + 1
    r1 = sum(r for r, (_, g) in zip(ranks, allv) if g == 0)
    u1 = r1 - n1 * (n1 + 1) / 2.0
    mu = n1 * n2 / 2.0
    n = n1 + n2
    sigma = math.sqrt(n1 * n2 / 12.0 * ((n + 1) - ties / (n * (n - 1))))
    if sigma == 0:
        return 1.0
    z = (u1 - mu) / sigma
    return math.erfc(abs(z) / math.sqrt(2))


def med(v):
    s = sorted(v)
    n = len(s)
    return (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2.0) if n else float("nan")


def pct(v, q):
    s = sorted(v)
    return s[min(len(s) - 1, int(round(q * (len(s) - 1))))] if s else float("nan")


def boot_ci(a, b, stat=med, iters=4000, seed=7):
    rng = random.Random(seed)
    diffs = []
    for _ in range(iters):
        ra = [a[rng.randrange(len(a))] for _ in a]
        rb = [b[rng.randrange(len(b))] for _ in b]
        diffs.append(stat(rb) - stat(ra))
    diffs.sort()
    return diffs[int(0.025 * iters)], diffs[int(0.975 * iters)]


def main(results_path, ledger_path):
    runs = [json.loads(l) for l in open(results_path)]
    ledger = [json.loads(l) for l in open(ledger_path)]
    # per-sandbox client/server timings, joined by arm via the ledger entry's extra field
    client = {"A": [], "B": []}
    server = {"A": [], "B": []}
    for e in ledger:
        arm = e["summary"].get("arm")
        if arm not in client:
            continue
        for r in e["records"]:
            if r.get("outcome") == "verified":
                client[arm].append(r["ready_ms"])
                if r.get("srv_ms") is not None:
                    server[arm].append(r["srv_ms"])
    phases = {"A": {}, "B": {}}
    for run in runs:
        for _sbx, d in run["perf"].items():
            for k, v in d.items():
                phases[run["arm"]].setdefault(k, []).append(v)

    def row(name, a, b):
        if not a or not b:
            return
        lo, hi = boot_ci(a, b)
        d = med(b) - med(a)
        print(f"{name:22s} A med {med(a):7.0f} p95 {pct(a,.95):7.0f} | B med {med(b):7.0f} p95 {pct(b,.95):7.0f} | "
              f"Δmed {d:+7.0f} ms ({(100*d/med(a)) if med(a) else 0:+5.1f}%) CI95 [{lo:+.0f}, {hi:+.0f}] | MWU p={mwu(a,b):.2g} | n={len(a)}/{len(b)}")

    print("per-sandbox (ms)")
    row("client ready", client["A"], client["B"])
    row("server created→start", server["A"], server["B"])
    for k in ("total", "startVM", "cloneRootfs", "cp", "cp.work", "resize2fs", "other", "setupTAP", "waitGuestReady", "materialize"):
        row("host " + k, phases["A"].get(k, []), phases["B"].get(k, []))
    print("\nrun-level (one 32-burst each)")
    for arm in ("A", "B"):
        rs = [r for r in runs if r["arm"] == arm]
        print(f"  {arm}: client p95 {[r['summary']['ready_p95'] for r in rs]}  srv p95 {[r['summary']['srv_p95'] for r in rs]}  "
              f"wall {[r['summary']['wall_s'] for r in rs]}  verified {[r['summary']['verified'] for r in rs]}  "
              f"leaks {[len(r['summary']['leaks']) for r in rs]}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])

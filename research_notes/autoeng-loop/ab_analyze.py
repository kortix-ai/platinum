#!/usr/bin/env python3
"""Analyze ab_hostagent.py output without treating one burst as many trials.

Sandbox timings remain descriptive. Approximate MWU/bootstrap estimates use one
median per uniquely linked burst, with at least two complete bursts per arm.
Only verified owned sandbox IDs contribute host phases. Missing or ambiguous
source authority cannot earn an interval; run IDs are not proof of arbitrary
statistical independence, live calibration or a causal performance win.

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


PHASES = ("total", "startVM", "cloneRootfs", "cp", "cp.work", "resize2fs", "other",
          "setupTAP", "waitGuestReady", "materialize")


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def analyze(runs, ledger):
    """One inferential unit per complete linked run; no verdict or live calibration."""
    entries, duplicate, errors = {}, set(), []
    for entry in ledger:
        summary = entry.get("summary") if isinstance(entry, dict) else None
        if not isinstance(entry, dict) or entry.get("kind") != "run" or not isinstance(summary, dict):
            continue
        rid = summary.get("run")
        if isinstance(rid, str) and rid:
            if rid in entries:
                duplicate.add(rid)
            entries[rid] = entry
    names = ("client ready", "server created->start", *("host " + phase for phase in PHASES))
    metrics = {name: {"samples": {"A": [], "B": []}, "units": {"A": [], "B": []},
                      "unavailable": []} for name in names}
    counts, seen_runs, seen_sandboxes, condition = {"A": 0, "B": 0}, set(), set(), None
    foreign = 0
    for run in runs:
        if not isinstance(run, dict):
            errors.append("malformed result run")
            continue
        rid, arm = run.get("run"), run.get("arm")
        if not isinstance(rid, str) or not rid or arm not in ("A", "B") or rid in seen_runs:
            errors.append("missing, duplicate or ambiguous result run identity")
            continue
        seen_runs.add(rid)
        entry = entries.get(rid)
        if not entry or rid in duplicate:
            errors.append(rid + ": missing or duplicate ledger authority")
            continue
        source, result = entry["summary"], run.get("summary")
        records = entry.get("records")
        if (not isinstance(result, dict) or not isinstance(records, list) or not records
                or any(not isinstance(record, dict) for record in records)):
            errors.append(rid + ": incomplete run records")
            continue
        n = len(records)
        if (source.get("arm") != arm or source.get("ab_index") != run.get("i")
                or type(run.get("i")) is not int or run["i"] < 0
                or run.get("ready_after_install") is not True
                or any(type(summary.get(key)) is not int or summary[key] != n
                       for summary in (source, result) for key in ("n", "verified"))
                or any(summary.get("cp_ok") is not True or summary.get("leaks") != []
                       for summary in (source, result))
                or any(record.get("run") != rid or record.get("outcome") != "verified"
                       or record.get("leaked") is not False for record in records)):
            errors.append(rid + ": incomplete or contradictory arm/correctness authority")
            continue
        ids = [record.get("id") for record in records]
        if (any(not isinstance(sid, str) or not sid for sid in ids)
                or len(set(ids)) != n or seen_sandboxes.intersection(ids)):
            errors.append(rid + ": sandbox observations were reused or lack identity")
            continue
        seen_sandboxes.update(ids)
        fields = ("host", "template", "shape", "concurrency", "retries")
        config = {key: source[key] for key in fields if key in source}
        if len(config) != len(fields) or any(value is None for value in config.values()):
            errors.append(rid + ": missing experiment conditions")
        elif condition is not None and condition != config:
            errors.append(rid + ": experiment conditions changed between arms/runs")
        else:
            condition = config
        counts[arm] += 1
        perf = run.get("perf")
        perf = perf if isinstance(perf, dict) else {}
        foreign += len(perf.keys() - set(ids))
        values = {"client ready": [record.get("ready_ms") for record in records],
                  "server created->start": [record.get("srv_ms") for record in records]}
        for phase in PHASES:
            values["host " + phase] = [
                perf[sid].get(phase) if isinstance(perf.get(sid), dict) else None for sid in ids]
        for name, samples in values.items():
            metric = metrics[name]
            if not all(_number(value) for value in samples):
                metric["unavailable"].append(rid)
                continue
            metric["samples"][arm].extend(samples)
            metric["units"][arm].append(med(samples))
    if not counts["A"] or not counts["B"]:
        errors.append("both linked arms are required")
    for metric in metrics.values():
        a, b = metric["units"]["A"], metric["units"]["B"]
        eligible = not errors and not metric["unavailable"] and len(a) >= 2 and len(b) >= 2
        metric.update(inference_available=eligible, delta_ms=med(b) - med(a) if eligible else None,
                      ci95=boot_ci(a, b) if eligible else None, mwu_p=mwu(a, b) if eligible else None)
    return {"run_counts": counts, "errors": errors, "metrics": metrics,
            "excluded_foreign_perf_rows": foreign, "unit": "one median per complete linked burst",
            "causal_performance_win": False, "live_calibration": False}


def main(results_path, ledger_path):
    with open(results_path) as source:
        runs = [json.loads(line) for line in source if line.strip()]
    with open(ledger_path) as source:
        ledger = [json.loads(line) for line in source if line.strip()]
    result = analyze(runs, ledger)
    print("sandbox summaries are descriptive; inference uses linked burst medians")
    for problem in result["errors"]:
        print("unqualified:", problem)
    for name, metric in result["metrics"].items():
        a, b = metric["samples"]["A"], metric["samples"]["B"]
        if not a and not b:
            continue
        def arm(values):
            return f"med {med(values):.0f} p95 {pct(values, .95):.0f}" if values else "unavailable"
        units = metric["units"]
        estimate = "inference unavailable"
        if metric["inference_available"]:
            lo, hi = metric["ci95"]
            estimate = f"run Δmed {metric['delta_ms']:+.0f} ms approx CI95 [{lo:+.0f}, {hi:+.0f}] MWU p={metric['mwu_p']:.2g}"
        print(f"{name:22s} A {arm(a)} | B {arm(b)} | tasks {len(a)}/{len(b)} "
              f"burst units {len(units['A'])}/{len(units['B'])} | {estimate}")
    print(f"excluded foreign host rows: {result['excluded_foreign_perf_rows']}")
    print("Distinct run identities are not independent live A/A calibration or a causal WIN.")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])

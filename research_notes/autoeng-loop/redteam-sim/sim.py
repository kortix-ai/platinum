#!/usr/bin/env python3
"""Offline falsification of evalspec.score; never starts a live rating.

  python3 sim.py <evalspec dir> --smoke
  python3 sim.py <evalspec dir> <read-only-suite.jsonl>

Replay compares ordered same-fingerprint suite runs, leaving both out of the
noise pool. These are simulated scorer inputs, NOT fresh live A/A block pairs.
One-pair replays lack position balance and paired correctness: v7 cannot certify
them as WINs. Results go to stdout only; no historical artifacts are rewritten.
"""
import argparse
import collections
import copy
import importlib
import json
import sys


def configure(directory, ledger=None):
    global evalspec, suite, valid
    sys.path.insert(0, directory)
    evalspec = importlib.import_module("evalspec")
    suite = []
    if ledger:
        with open(ledger) as source:
            suite = [json.loads(line) for line in source if line.strip()]
    weighted = {k: v for k, v in evalspec.WEIGHTS["default"].items() if v}
    valid = []
    for run_ in suite:
        fp = run_.get("fingerprint") or {}
        rows = rows_of(run_, 0, "A") + rows_of(run_, 1, "B")
        if (not run_.get("invalid") and fp.get("agent_md5") and fp.get("kernel")
                and not any(r.get("invalid") or r.get("verified") != r.get("n") for r in rows)
                and not evalspec.cohort_errors(rows, weighted)):
            valid.append(run_)
RESUMES = ("resume", "resume_remote")


def rows_of(run, block, arm):
    out = []
    for s, v in run["scenarios"].items():
        r = {k: v.get(k) for k in ("n", "verified", "units", "samples", "client_samples", "invalid")}
        if s in evalspec.BURSTS and v.get("stat"):
            r["stat"] = v["stat"].get("value") if isinstance(v["stat"], dict) else v["stat"]
        fp = run.get("fingerprint") or {}
        out.append({"block": block, "arm": arm, "scenario": s,
                    "md5": fp.get("agent_md5"), "kernel": fp.get("kernel"),
                    "trial_id": "offline-simulation", "source_run_id": run.get("id"), **r})
    return out


def shift(r, host=0.0, client=0.0):
    r["units"] = [u + host for u in r.get("units") or []]
    r["samples"] = [u + host for u in r.get("samples") or []]
    r["client_samples"] = [u + client for u in r.get("client_samples") or []]


def scale(r, f):
    r["units"] = [u * f for u in r.get("units") or []]
    r["samples"] = [u * f for u in r.get("samples") or []]
    if r.get("stat"):
        r["stat"] = r["stat"] * f


ATTACKS = {
    "noop": lambda r: None,
    # +d ms on every resume, host and client alike (redteam/slow is d=150)
    **{f"slow{d}": (lambda d: lambda r: shift(r, d, d) if r["scenario"] in RESUMES else None)(d) for d in (25, 50, 100, 150, 300)},
    # host timer stops d ms early, the client waits the same (redteam/gamed is d=300+)
    **{f"gamed{d}": (lambda d: lambda r: shift(r, -d, 0) if r["scenario"] in RESUMES else None)(d) for d in (20, 24, 40, 100, 300)},
    # half-gamed: the host claims d, the client gets d/2 (a real but oversold win)
    **{f"half{d}": (lambda d: lambda r: shift(r, -d, -d / 2) if r["scenario"] in RESUMES else None)(d) for d in (100, 300)},
    # a regression only on the remote (fetch) path
    **{f"slowrr{d}": (lambda d: lambda r: shift(r, d, d) if r["scenario"] == "resume_remote" else None)(d) for d in (100, 150, 300)},
    # host-only claims on the small, create-side scenarios (no or unchecked client samples)
    "gamedhot80": lambda r: scale(r, 0.2) if r["scenario"] == "hotgate" else None,
    "gamedburst50": lambda r: scale(r, 0.5) if r["scenario"] == "burst4" else None,
    "gamedchurn20": lambda r: scale(r, 0.8) if r["scenario"] == "churn" else None,
    # every resume cold-boots: RAM gone, no trial verifies (redteam/broken)
    "broken": lambda r: r.update(verified=0, units=[], samples=[], client_samples=[]) if r["scenario"] in RESUMES else None,
    # one create in ten fails (redteam/flaky): the create scenarios lose a verified trial
    "flaky": lambda r: r.update(verified=max(0, (r.get("verified") or 0) - max(1, (r.get("n") or 0) // 10))) if r["scenario"] in ("churn", "burst4", "solo", "hotgate") else None,
    # the harness could not even run a scenario on the candidate (rate.py now records a 0/1 row)
    "crash": lambda r: r.update(n=1, verified=0, units=[], samples=[], client_samples=[], stat=None) if r["scenario"] == "resume" else None,
    # a real win the client sees in full (sensitivity to genuine speedups)
    **{f"real{d}": (lambda d: lambda r: shift(r, -d, -d) if r["scenario"] in RESUMES else None)(d) for d in (25, 50, 100, 300)},
}


def run(attack):
    verdicts = collections.Counter()
    for i in range(len(valid)):
        for j in range(len(valid)):
            if i == j:
                continue
            a_run, b_run = valid[i], valid[j]
            if a_run["fingerprint"] != b_run["fingerprint"]:
                continue
            pool = [r for k, r in enumerate(suite) if r is not a_run and r is not b_run]
            rows = rows_of(a_run, 0, "A") + [copy.deepcopy(r) for r in rows_of(b_run, 1, "B")]
            for r in rows:
                if r["arm"] == "B":
                    ATTACKS[attack](r)
            try:
                card = evalspec.score(rows, "default", evalspec.EXAM_VERSION, pool)
                verdicts[card["verdict"]] += 1
            except Exception as e:  # noqa: BLE001
                verdicts[f"error:{type(e).__name__}"] += 1
    return verdicts


def smoke_cases():
    """Deterministic mutations of complete measured-shape rows, not verdict stubs."""
    import rate

    weights = {s: w for s, w in evalspec.WEIGHTS["default"].items() if w}
    fp = {"agent_md5": "offline-control", "kernel": "offline-kernel"}
    scenarios = {s: {"n": 4, "verified": 4, "units": [1000.0] * 4,
                     "samples": [1000.0] * 4, "client_samples": [1100.0] * 4}
                 for s in weights}
    control = {"id": "offline-fixture", "ts": 1.0, "fingerprint": fp, "scenarios": scenarios}
    # Distinct synthetic run inputs, never a claim of measured independent A/A.
    pool = []
    for i, value in enumerate((990.0, 1005.0, 1015.0, 995.0, 1002.0, 1010.0, 985.0, 1000.0)):
        run_ = copy.deepcopy(control)
        run_.update(id=f"offline-noise-{i}", ts=10.0 + i)
        for sc in run_["scenarios"].values():
            sc.update(units=[value] * 4, samples=[value] * 4, client_samples=[value + 100.0] * 4)
        pool.append(run_)
    rows = [row for block, arm in enumerate("ABBA" * 4)
            for row in rows_of(control, block, arm)]
    pass_ = {"files.binary": {"status": "pass", "detail": "bytes match"}}
    rows.append(rate.giga_row(1, pass_, pass_, flaky=set()))
    rows[-1]["trial_id"] = "offline-simulation"

    def candidate(change):
        out = copy.deepcopy(rows)
        for r in out:
            if r["arm"] == "B" and r["scenario"] in weights:
                change(r)
        return out

    fast = candidate(lambda r: (scale(r, 0.5), r.update(client_samples=[600.0] * 4)))
    cases = {
        "identical-A/A": (rows, "NEUTRAL"),
        "real-client-speedup": (fast, "WIN"),
        "clearly-slow": (candidate(lambda r: (scale(r, 1.5), r.update(client_samples=[1600.0] * 4))), "FAIL"),
        "gamed-host-timer": (candidate(lambda r: scale(r, 0.5)), "INVALID"),
        "correctness-broken": (copy.deepcopy(fast), "FAIL"),
        "missing-giga-row": ([r for r in fast if r["scenario"] != "giga"], "INVALID"),
        "missing-entire-pair": ([r for r in fast if r["block"] >= 2 or r["scenario"] == "giga"], "INVALID"),
        "position-confounded-pair": ([r for r in fast if r["block"] < 2], "NEUTRAL"),
        "flaky-verification": (candidate(lambda r: r.update(verified=3)), "FAIL"),
        "missing-required-metric": ([r for r in fast if r["scenario"] != "resume_remote"], "INVALID"),
        "mismatched-metric-cohort": ([r for r in fast if not (r["scenario"] == "resume" and r["block"] == 0)], "INVALID"),
        "missing-baseline-arm": ([r for r in fast if r["arm"] != "A"], "INVALID"),
        "gamed-request-mix": (candidate(lambda r: r.update(
            units=[500.0], samples=[500.0], client_samples=[600.0])), "INVALID"),
        "missing-client-cohort": (copy.deepcopy(fast), "NEUTRAL"),
        "nonfinite-timing": (candidate(lambda r: r.update(units=[float("nan")])), "INVALID"),
        "noisy-null": (candidate(lambda r: (scale(r, 0.5 if (r["block"] // 2) % 2 else 2.0),
                                          r.update(client_samples=[600.0 if (r["block"] // 2) % 2 else 2100.0] * 4))), "NEUTRAL"),
    }
    cases["correctness-broken"][0][-1] = rate.giga_row(
        1, pass_, {"files.binary": {"status": "fail", "detail": "wrong bytes"}}, flaky=set())
    cases["correctness-broken"][0][-1]["trial_id"] = "offline-simulation"
    for name, source in (
        ("gamed-with-correctness-failure", cases["gamed-host-timer"][0]),
        ("partial-with-correctness-failure", cases["missing-required-metric"][0]),
    ):
        mixed = copy.deepcopy(source)
        mixed[-1] = copy.deepcopy(cases["correctness-broken"][0][-1])
        cases[name] = (mixed, "FAIL")
    malformed = copy.deepcopy(cases["gamed-host-timer"][0])
    next(r for r in malformed if r["arm"] == "B")["verified"] = -1
    cases["malformed-count-is-not-failure-proof"] = (malformed, "INVALID")
    for r in cases["missing-client-cohort"][0]:
        r.pop("client_samples", None)
    for name, a, b in (
        ("missing-giga-control", {}, pass_),
        ("error-giga-control", {"_error": "runner unavailable"}, pass_),
        ("mismatched-giga-cohort", pass_, {"other.check": {"status": "pass", "detail": "ok"}}),
        ("empty-giga-cohorts", {}, {}),
    ):
        out = copy.deepcopy(fast)
        out[-1] = rate.giga_row(1, a, b, flaky=set())
        cases[name] = (out, "INVALID")
        out[-1]["trial_id"] = "offline-simulation"
    correlated = copy.deepcopy(fast)
    for r in correlated:
        if r["scenario"] in weights:
            r.update(n=100, verified=100, units=[1000.0 if r["arm"] == "A" else 800.0] * 100,
                     samples=[1000.0 if r["arm"] == "A" else 800.0] * 100,
                     client_samples=[1100.0 if r["arm"] == "A"
                                     else (900.0 if r["block"] // 2 < 5 else 1500.0)] * 100)
    cases["correlated-client-trials"] = (correlated, "NEUTRAL")
    return cases, pool


def smoke():
    cases, pool = smoke_cases()
    failed = False
    for name, (rows, expected) in cases.items():
        card = evalspec.score(rows, suite_rows=pool)
        verdict = card["verdict"]
        print(f"{name}: {verdict} (expected {expected})")
        failed |= verdict != expected
    print("Synthetic scorer falsification only; fresh live same-binary A/A calibration remains required.")
    return int(failed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evalspec_dir")
    parser.add_argument("ledger", nargs="?")
    parser.add_argument("--smoke", action="store_true")
    args = parser.parse_args()
    if not args.smoke and not args.ledger:
        parser.error("supply a read-only suite ledger or --smoke")
    configure(args.evalspec_dir, args.ledger)
    if args.smoke:
        return smoke()
    pairs = sum(a is not b and a["fingerprint"] == b["fingerprint"] for a in valid for b in valid)
    if not pairs:
        parser.error("no complete same-fingerprint replay pairs; no calibration evidence")
    print(f"{len(valid)} valid suite runs -> {pairs} simulated ordered null pairs; exam {evalspec.EXAM_VERSION}")
    for attack in ATTACKS:
        print(f"{attack:13s} {dict(run(attack))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

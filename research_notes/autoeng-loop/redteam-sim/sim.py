#!/usr/bin/env python3
"""Offline red-team of the exam's SCORER (evalspec.score), on real twin noise.

Null pairs are consecutive valid 24/7 suite runs (same binary both arms: a true
A/A), scored as a 1-pair rating with the pair itself left out of the A/A pool.
Each attack edits arm B the way the red-team candidate would, then counts verdicts.
This tests the scoring layer only; the live redteam/* ratings test the harness.

  python3 sim.py <evalspec dir> <suite.jsonl>
"""
import collections, copy, json, sys

sys.path.insert(0, sys.argv[1])
import evalspec  # noqa: E402

suite = [json.loads(l) for l in open(sys.argv[2]) if l.strip()]
W5 = [k for k, v in evalspec.EXAMS[evalspec.EXAM_VERSION]["weights"]["default"].items() if v]
valid = [r for r in suite if not r.get("invalid") and not any((r["scenarios"].get(s) or {}).get("invalid") for s in W5)
         and all(((r["scenarios"].get(s) or {}).get("units") or (r["scenarios"].get(s) or {}).get("stat")) for s in W5)]
RESUMES = ("resume", "resume_remote")


def rows_of(run, block, arm):
    out = []
    for s, v in run["scenarios"].items():
        r = {k: v.get(k) for k in ("n", "verified", "units", "samples", "client_samples", "invalid")}
        if s in evalspec.BURSTS and v.get("stat"):
            r["stat"] = v["stat"].get("value") if isinstance(v["stat"], dict) else v["stat"]
        out.append({"block": block, "arm": arm, "scenario": s, **r})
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


if __name__ == "__main__":
    print(f"{len(valid)} valid suite runs -> {len(valid) * (len(valid) - 1)} ordered null pairs; exam {evalspec.EXAM_VERSION}")
    res = {}
    for k in ATTACKS:
        v = run(k)
        res[k] = dict(v)
        print(f"{k:10s} " + "  ".join(f"{x}={v[x]}" for x in ("WIN", "NEUTRAL", "FAIL", "INVALID") if v[x])
              + "".join(f"  {x}={n}" for x, n in v.items() if x.startswith("error")))
    json.dump(res, open("sim-results.json", "w"), indent=1)

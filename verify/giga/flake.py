#!/usr/bin/env python3
"""Flake baseline: run the same checks N times on one target and measure how often each
one disagrees with itself. A gate built on a check that flips 1 run in 5 blocks good
releases and waves bad ones through, so this is the eval's own reliability number.

  python3 flake.py run --target dev --rounds 5 --parallel 2 --out /var/lib/giga/flakes/<stamp> [--cost light]
  python3 flake.py report --in /var/lib/giga/flakes/<stamp> [--json /var/lib/giga/flakes.json] [--md FLAKES.md]

A check's flake rate is the share of rounds that disagree with its majority status
(pass vs fail|error; a skip is its own status). The report keeps each failing round's
detail, so a flake can be attributed to the harness (fix the check) or to the platform
(a finding: the platform does not do the same thing twice).
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def norm(s):
    return "fail" if s in ("fail", "error") else s


def cmd_run(a):
    os.makedirs(a.out, exist_ok=True)
    for i in range(1, a.rounds + 1):
        path = os.path.join(a.out, f"round{i}.jsonl")
        if os.path.exists(path) and any('"header"' not in x for x in open(path)):
            continue
        t0 = time.time()
        args = [sys.executable, "-u", os.path.join(HERE, "giga.py"), "run", "--target", a.target, "--cost", a.cost,
                "--parallel", str(a.parallel), "--out", path]
        if a.check:
            args += ["--check", a.check]
        if a.only:
            args += ["--only", a.only]
        subprocess.run(args, cwd=HERE, timeout=a.timeout, stdout=open(os.path.join(a.out, f"round{i}.log"), "w"),
                       stderr=subprocess.STDOUT)
        print(f"round {i}/{a.rounds} done in {time.time() - t0:.0f}s", flush=True)


def report(d):
    by = collections.defaultdict(list)
    targets = set()
    for f in sorted(os.listdir(d)):
        if not (f.startswith("round") and f.endswith(".jsonl")):
            continue
        for x in open(os.path.join(d, f)):
            if not x.strip():
                continue
            r = json.loads(x)
            if r.get("target"):
                targets.add(r["target"])
            if not r.get("header"):
                by[r["check"]].append({"round": f[5:-6], "status": norm(r["status"]), "detail": r.get("detail", "")[:300],
                                       "wall_ms": r.get("wall_ms")})
    rows = []
    for c, runs in by.items():
        cnt = collections.Counter(x["status"] for x in runs)
        major, n_major = cnt.most_common(1)[0]
        flips = len(runs) - n_major
        rows.append({"check": c, "runs": len(runs), "statuses": dict(cnt), "majority": major,
                     "flake_rate": round(flips / len(runs), 3),
                     "minority": [x for x in runs if x["status"] != major]})
    rows.sort(key=lambda r: (-r["flake_rate"], r["check"]))
    flaky = [r for r in rows if r["flake_rate"] > 0]
    out = {"ts": time.time(), "dir": d, "target": ",".join(sorted(targets)), "checks": len(rows), "flaky": len(flaky),
           "always_fail": sorted(r["check"] for r in rows if r["majority"] == "fail" and r["flake_rate"] == 0),
           "rows": rows}
    return out


def markdown(res, top=25):
    lines = [f"Flake baseline: {res['checks']} checks × {max((r['runs'] for r in res['rows']), default=0)} rounds "
             f"(`{os.path.basename(res['dir'])}`): **{res['flaky']} flaky**, "
             f"{len(res['always_fail'])} fail every round.", "",
             "| check | rounds | statuses | flake rate | a minority round said |", "|---|---|---|---|---|"]
    for r in [x for x in res["rows"] if x["flake_rate"] > 0][:top]:
        d = (r["minority"][0]["detail"] or r["minority"][0]["status"]).replace("|", "/").replace("\n", " ")[:140]
        lines.append(f"| `{r['check']}` | {r['runs']} | {r['statuses']} | {r['flake_rate']:.0%} | {d} |")
    if res["always_fail"]:
        lines += ["", "Fail in every round (a bug or a target gap, not a flake): "
                  + ", ".join(f"`{c}`" for c in res["always_fail"]) + "."]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--target", required=True)
    r.add_argument("--rounds", type=int, default=5)
    r.add_argument("--parallel", type=int, default=2)
    r.add_argument("--cost", default="light")
    r.add_argument("--only")
    r.add_argument("--check")
    r.add_argument("--timeout", type=int, default=5400)
    r.add_argument("--out", required=True)
    p = sub.add_parser("report")
    p.add_argument("--in", dest="inp", required=True)
    p.add_argument("--json")
    p.add_argument("--md")
    a = ap.parse_args()
    if a.cmd == "run":
        return cmd_run(a)
    res = report(a.inp)
    md = markdown(res)
    print(md)
    if a.json:
        json.dump(res, open(a.json, "w"), indent=1)
    if a.md:
        open(a.md, "w").write(md + "\n")


if __name__ == "__main__":
    main()

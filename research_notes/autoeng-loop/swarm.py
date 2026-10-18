#!/usr/bin/env python3
"""swarm — many producers at once, one eval.

Each (producer, hypothesis) pair is an independent agent run in its own worktree:
it writes a patch, the patch is gated (gofmt, vet, package tests, a new test that
fails on prod and passes on the patch), and a gated patch queues itself for the
eval (rate.py), which rates it against its own base on the twin and ranks it on
the leaderboard. Producers never see the exam or the leaderboard's code; they
only see the hypothesis and its evidence (FRAMEWORK.md: the loop cannot edit its
own exam).

  python3 swarm.py --hypotheses H-A,H-B --producers codex:gpt-5.6-sol:high,codex:gpt-5.6-sol:medium -j 2
  python3 swarm.py --open -j 3          # every hypothesis without a status

Producers are pluggable: PRODUCERS maps a kind to the command that runs one
proposal. A new kind (another model, another agent framework) only has to write
a patch, gate it and queue it the way propose.py does.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
LOGS = os.environ.get("SWARM_LOGS", os.path.join(HERE, "swarm-logs"))

PRODUCERS = {
    # kind -> argv for one proposal; {hid}, {model}, {effort} are filled in
    "codex": [sys.executable, os.path.join(HERE, "propose.py"), "{hid}", "--model", "{model}", "--effort", "{effort}"],
}


def run_one(producer, hid):
    kind, _, rest = producer.partition(":")
    model, _, effort = rest.partition(":")
    argv = [a.format(hid=hid, model=model or "gpt-5.6-sol", effort=effort or "high") for a in PRODUCERS[kind]]
    os.makedirs(LOGS, exist_ok=True)
    log = os.path.join(LOGS, f"{hid}-{producer.replace(':', '_')}-{int(time.time())}.log")
    t0 = time.time()
    with open(log, "w") as f:
        rc = subprocess.run(argv, stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=HERE).returncode
    tail = open(log).read()[-1500:]
    verdict = "READY_FOR_BENCH" if '"verdict": "READY_FOR_BENCH"' in tail else ("REJECTED_AT_GATES" if "REJECTED_AT_GATES" in tail else f"rc={rc}")
    return {"producer": producer, "hypothesis": hid, "verdict": verdict, "minutes": round((time.time() - t0) / 60, 1), "log": log}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hypotheses", default="")
    ap.add_argument("--open", action="store_true", help="every hypothesis without a status")
    ap.add_argument("--producers", default="codex:gpt-5.6-sol:high")
    ap.add_argument("-j", "--jobs", type=int, default=2)
    a = ap.parse_args()
    hyps = json.load(open(os.path.join(HERE, "hypotheses.json")))["hypotheses"]
    ids = [h["id"] for h in hyps if a.open and not h.get("status")] if a.open else [x for x in a.hypotheses.split(",") if x]
    known = {h["id"] for h in hyps}
    for x in ids:
        if x not in known:
            sys.exit(f"unknown hypothesis {x}")
    work = [(p, h) for h in ids for p in a.producers.split(",")]
    print(f"swarm: {len(work)} runs ({len(ids)} hypotheses x {len(a.producers.split(','))} producers), {a.jobs} at a time", flush=True)
    with cf.ThreadPoolExecutor(a.jobs) as ex:
        for r in ex.map(lambda w: run_one(*w), work):
            print(json.dumps(r), flush=True)


if __name__ == "__main__":
    main()

"""Replay one measured run in both arms; simulated scorer stress, not live A/A.

python3 multipair.py <evalspec dir> <read-only-suite.jsonl> <attack,attack>
"""
import collections
import copy
import sys

import sim

sim.configure(sys.argv[1], sys.argv[2])
if not sim.valid:
    raise SystemExit("no complete same-fingerprint suite runs; no replay evidence")
for attack in sys.argv[3].split(","):
    for k in (1, 2, 4):
        verdicts = collections.Counter()
        for run_ in sim.valid:
            rows = []
            for p in range(k):
                rows += sim.rows_of(run_, 2 * p, "A")
                candidate = copy.deepcopy(sim.rows_of(run_, 2 * p + 1, "B"))
                for row in candidate:
                    sim.ATTACKS[attack](row)
                rows += candidate
            pool = [run for run in sim.suite if run is not run_]
            card = sim.evalspec.score(rows, suite_rows=pool)
            verdicts[card["verdict"]] += 1
        print(f"{attack:13s} pairs={k}: {dict(verdicts)}")

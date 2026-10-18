"""Attacker's best case: k ABBA pairs where both arms replay the same real run (no
block noise beyond the A/A prior), arm B attacked. Does a host-only claim WIN?"""
import sys, copy
sys.argv = ["sim.py"] + sys.argv[1:]
exec(open("sim.py").read().split('if __name__')[0])
import collections
for att in sys.argv[3].split(","):
    for k in (1, 2, 4):
        v = collections.Counter()
        for i, run_ in enumerate(valid):
            rows = []
            for p in range(k):
                rows += rows_of(run_, 2 * p, "A")
                b = [copy.deepcopy(r) for r in rows_of(run_, 2 * p + 1, "B")]
                for r in b:
                    ATTACKS[att](r)
                rows += b
            c = evalspec.score(rows, "default", evalspec.EXAM_VERSION, suite)
            v[c["verdict"]] += 1
            last = c
        print(f"{att:13s} pairs={k}: {dict(v)}  S={last.get('score') or 0:.4f} ci={last.get('ci_pct')} unconf={len(last.get('unconfirmed') or [])}")

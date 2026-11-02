"""The cut-early engine — empirical-Bernstein racing with common random numbers.

Given a shortlist of candidates and a NOISY evaluator, confidently pick the best
while ELIMINATING losers as early as the statistics allow — the "score system
that cuts early." This is the rigorous version of a decision tree of cuts:

  - evaluate all survivors on the SAME seed each round (common random numbers),
    so shared luck cancels and the comparison needs far fewer samples;
  - keep a variance-adaptive empirical-Bernstein (1-delta) interval per candidate
    (Audibert-Munos-Szepesvari / Maurer-Pontil);
  - eliminate a candidate the instant its optimistic bound still can't beat the
    leader's pessimistic bound;
  - spend delta over candidates AND over looks (delta_t = 6*delta/(pi^2 t^2)) so
    stopping/peeking at every round stays valid;
  - never cut before a min-samples floor (guards against early-noise mistakes).

Minimizing convention (lower score = better), matching the rest of ascent.
"""
from __future__ import annotations

import math
import random


def _eb_halfwidth(values, B, delta_eff):
    n = len(values)
    if n < 2:
        return float("inf")
    m = sum(values) / n
    var = sum((x - m) ** 2 for x in values) / (n - 1)
    ln = math.log(3.0 / delta_eff)
    return math.sqrt(2.0 * var * ln / n) + 3.0 * B * ln / n


def race(candidates, eval_fn, *, rounds=40, delta=0.05, B=1.0,
         min_samples=3, seeds=None, rng=None):
    """candidates: list. eval_fn(candidate, seed) -> float (lower=better, noisy).
    Returns (winner, info) where info has per-candidate means and the cut log
    (the decision tree of eliminations)."""
    rng = rng or random.Random(0)
    K = len(candidates)
    if K == 0:
        raise ValueError("no candidates")
    seeds = seeds or [rng.randint(0, 2**31 - 1) for _ in range(rounds)]
    data = {i: [] for i in range(K)}
    alive = list(range(K))
    cut_log = []

    for t in range(1, rounds + 1):
        if len(alive) <= 1:
            break
        seed = seeds[t - 1]
        for i in alive:                       # common random numbers: same seed for all
            data[i].append(float(eval_fn(candidates[i], seed)))
        delta_eff = delta * 6.0 / (math.pi * math.pi * t * t) / K   # union over K and looks
        stat = {}
        for i in alive:
            xs = data[i]
            stat[i] = (sum(xs) / len(xs), _eb_halfwidth(xs, B, delta_eff), len(xs))
        leader = min(alive, key=lambda i: stat[i][0])
        lm, lhw, _ = stat[leader]
        survivors = []
        for i in alive:
            m, hw, n = stat[i]
            if i != leader and n >= min_samples and (m - hw) > (lm + lhw):
                cut_log.append({"round": t, "candidate": i, "mean": round(m, 4),
                                "leader_mean": round(lm, 4), "samples": n})
            else:
                survivors.append(i)
        alive = survivors

    winner = min(range(K), key=lambda i: (sum(data[i]) / len(data[i])) if data[i] else float("inf"))
    means = {i: (sum(data[i]) / len(data[i]) if data[i] else None) for i in range(K)}
    return candidates[winner], {"winner_index": winner, "means": means,
                                "cut_log": cut_log, "survivors": alive,
                                "rounds_used": min(t, rounds), "samples": {i: len(data[i]) for i in range(K)}}


def _demo():
    # shortlist on a [0,1] score: 3 close contenders (0.00/0.02/0.05) + 3 clearly-worse.
    true = [0.0, 0.02, 0.05, 0.4, 0.7, 0.95]

    def ev(c, seed):
        r = random.Random(seed * 1000 + c["id"])      # CRN: seed shared, candidate-specific stream
        return c["mu"] + r.gauss(0, 0.05)

    cands = [{"id": i, "mu": true[i]} for i in range(len(true))]
    winner, info = race(cands, ev, rounds=120, delta=0.2, B=1.0, min_samples=5)
    print(f"true best = candidate 0 (mu=0.0); race picked candidate {winner['id']} "
          f"(mu={winner['mu']:.1f})")
    print(f"survivors: {info['survivors']}  rounds: {info['rounds_used']}")
    print(f"evals spent: total={sum(info['samples'].values())} "
          f"(vs {8*info['rounds_used']} if no early cuts)")
    print("cut order (the decision tree of eliminations):")
    for c in info["cut_log"][:8]:
        print(f"  round {c['round']:>2}: cut candidate {c['candidate']} "
              f"(mean {c['mean']:+.2f} vs leader {c['leader_mean']:+.2f})")


if __name__ == "__main__":
    _demo()

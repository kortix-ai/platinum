"""Anytime-valid decision gate: e-values + e-BH.

The red-team's #1 statistics fix. A 24/7 loop peeks at thousands of dependent
candidate tests continuously; classic p-values + Benjamini-Hochberg do NOT
control the false-discovery rate under optional stopping + dependence, so the
loop would ship a steady drip of false wins. e-values are valid at every peek,
and the e-BH procedure (Wang & Ramdas 2022) controls FDR under *arbitrary*
dependence with no correction — the only thing that legitimizes continuous,
dependent, peeked testing at swarm scale.

Convention: objectives are minimized, so "treatment better" means the mean of
(control - treatment) > 0. Feed paired, same-hardware observations (red-team §2).
"""
from __future__ import annotations

import math


def evalue_mean_positive(obs: list[float], sigma: float, min_effect: float) -> float:
    """Anytime-valid e-value for H0: mean(obs) <= 0  vs  H1: mean > 0,
    assuming sigma-sub-Gaussian observations. Tuned (GRO-style) for the minimum
    effect worth shipping. Reject H0 at level alpha the instant e >= 1/alpha —
    valid at ANY stopping time, so you may peek as often as you like."""
    n = len(obs)
    if n == 0 or sigma <= 0 or min_effect <= 0:
        return 1.0
    lam = min_effect / (sigma * sigma)
    expo = lam * sum(obs) - 0.5 * lam * lam * sigma * sigma * n
    try:
        return math.exp(expo)
    except OverflowError:
        return float("inf")


def ebh(evalues: list[float], alpha: float = 0.05) -> set[int]:
    """e-BH step-up (Wang & Ramdas 2022). Reject the k largest e-values where k
    is the largest index with e_(k) >= K/(alpha*k). FDR <= alpha under arbitrary
    dependence. Returns the set of rejected indices (into `evalues`)."""
    K = len(evalues)
    if K == 0:
        return set()
    order = sorted(range(K), key=lambda i: evalues[i], reverse=True)
    sorted_e = [evalues[i] for i in order]
    kstar = 0
    for k in range(1, K + 1):
        if sorted_e[k - 1] >= K / (alpha * k):
            kstar = k
    return set(order[:kstar])


class SequentialABTest:
    """One candidate vs control, decided with an anytime-valid e-value.
    observe() paired same-hardware readings; decision() may be called after
    every observation without inflating error. Guardrails veto regardless."""

    def __init__(self, sigma: float, min_effect: float, alpha: float = 0.05,
                 max_n: int | None = None):
        self.sigma = sigma
        self.min_effect = min_effect
        self.alpha = alpha
        self.max_n = max_n
        self.diffs: list[float] = []
        self.guardrail_breached = False

    def observe(self, control_val: float, treat_val: float) -> None:
        # lower is better -> improvement is control - treatment
        self.diffs.append(control_val - treat_val)

    def note_guardrail_breach(self) -> None:
        self.guardrail_breached = True

    def evalue(self) -> float:
        return evalue_mean_positive(self.diffs, self.sigma, self.min_effect)

    def decision(self) -> str:
        """'accept' (treatment is better, ship it), 'reject' (give up at max_n),
        or 'continue' (keep running)."""
        if self.guardrail_breached:
            return "reject"
        if self.evalue() >= 1.0 / self.alpha:
            return "accept"
        if self.max_n is not None and len(self.diffs) >= self.max_n:
            return "reject"
        return "continue"


def _demo() -> None:
    """Show e-BH controlling FDR under continuous peeking vs a naive p-value
    peeker (the classic always-stop-at-p<alpha mistake)."""
    import random
    rng = random.Random(7)
    K = 40
    true_better = set(range(8))     # 8 of 40 candidates are genuinely better
    sigma, mde, alpha, steps = 1.0, 0.3, 0.1, 200
    tests = {i: SequentialABTest(sigma, mde, alpha=alpha) for i in range(K)}
    naive_shipped_null = set()      # null candidates a peeking p-value would have shipped

    def phi(z):  # standard-normal CDF
        return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))

    for _ in range(steps):
        for i in range(K):
            effect = 0.5 if i in true_better else 0.0   # control - treat
            tests[i].observe(control_val=effect + rng.gauss(0, sigma), treat_val=0.0)
            d = tests[i].diffs
            n = len(d)
            if n >= 2:
                mean = sum(d) / n
                z = mean / (sigma / math.sqrt(n))
                p = 1.0 - phi(z)                        # one-sided
                if p < alpha and i not in true_better:  # NAIVE: stop at first cross
                    naive_shipped_null.add(i)

    evs = [tests[i].evalue() for i in range(K)]
    rejected = ebh(evs, alpha=alpha)
    tp = len(rejected & true_better)
    fp = len(rejected - true_better)
    fdr = fp / max(1, len(rejected))
    print(f"candidates={K}  truly-better={len(true_better)}  peeks={steps}")
    print(f"e-BH @alpha={alpha}: shipped={len(rejected)}  true={tp}  false={fp}  realized-FDR={fdr:.2f}")
    print(f"naive p<{alpha} peeking: would have FALSE-shipped {len(naive_shipped_null)} of "
          f"{K - len(true_better)} null candidates (peeking inflates error — this is what e-BH prevents)")


if __name__ == "__main__":
    _demo()

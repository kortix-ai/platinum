"""Live-experiment layer: switchback -> seasonality-adjusted paired diffs ->
anytime-valid e-value decision. The honest "is it really better in production?"
pipeline the red-team demanded (§2-3).

Why switchback: a config change hits a whole host (all its sandboxes), so you
can't A/B per user — you randomize over TIME. Adjacent control/treat windows are
paired so slow diurnal seasonality cancels, and a BURN-IN after each flip is
discarded because warm caches / long-lived sandboxes carry the treatment forward
(carryover). Skipping burn-in biases the estimate toward null — demonstrated below.
"""
from __future__ import annotations

import math
import random

from .decision import SequentialABTest


def run_switchback(*, n_windows: int = 80, window_ticks: int = 20, burn_in: int = 8,
                   true_effect: float = 0.4, carryover: float = 0.5, seasonal_amp: float = 1.0,
                   sigma_tick: float = 1.0, mde: float = 0.12, alpha: float = 0.05,
                   use_burnin: bool = True, seed: int = 0) -> tuple[SequentialABTest, float]:
    """Simulate a host under alternating treatment, measure with a switchback.
    Lower metric = better (cost). Returns (test, estimated_effect)."""
    rng = random.Random(seed)
    eff_ticks = window_ticks - (burn_in if use_burnin else 0)
    sigma = sigma_tick * math.sqrt(2.0 / max(eff_ticks, 1))   # std of a paired window-mean diff
    ab = SequentialABTest(sigma, mde, alpha=alpha)

    window_means = []
    prev_applied = 0.0
    for w in range(n_windows):
        treat = (w % 2 == 1)
        hour = w % 24
        applied = true_effect if treat else 0.0
        samples = []
        for t in range(window_ticks):
            seasonal = seasonal_amp * math.sin(2.0 * math.pi * hour / 24.0)
            carry = carryover * prev_applied * math.exp(-t / (window_ticks / 3.0))
            val = 10.0 - applied - carry + seasonal + rng.gauss(0.0, sigma_tick)
            samples.append(val)
        prev_applied = applied
        used = samples[burn_in:] if use_burnin else samples
        window_means.append((treat, sum(used) / len(used)))

    diffs = []
    for i in range(1, len(window_means)):
        (t_prev, m_prev), (t_cur, m_cur) = window_means[i - 1], window_means[i]
        if t_prev == t_cur:
            continue
        control_mean, treat_mean = (m_prev, m_cur) if t_cur else (m_cur, m_prev)
        ab.observe(control_val=control_mean, treat_val=treat_mean)
        diffs.append(control_mean - treat_mean)

    est = sum(diffs) / len(diffs) if diffs else 0.0
    return ab, est


def _demo() -> None:
    def line(label, **kw):
        ab, est = run_switchback(**kw)
        print(f"{label:<34} decision={ab.decision():<9} e-value={ab.evalue():7.2f}  "
              f"est_effect={est:+.3f} (true={kw.get('true_effect', 0.4):+.2f})")

    print("switchback -> e-value gate (lower cost = better; accept = ship):")
    line("A. true +0.40, burn-in ON", true_effect=0.40, carryover=0.5, use_burnin=True, seed=1)
    line("B. NULL  0.00, burn-in ON", true_effect=0.00, carryover=0.5, use_burnin=True, seed=2)
    line("C. true +0.40, burn-in OFF", true_effect=0.40, carryover=0.9, use_burnin=False, seed=1)
    print("  (C shows carryover bias: without burn-in the estimate is pulled toward null — "
          "the red-team's §2 validity threat, reproduced.)")


if __name__ == "__main__":
    _demo()

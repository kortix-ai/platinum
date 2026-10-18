"""Transfer / warm-start across studies — the compounding flywheel.

A new study shouldn't cold-start if it resembles past ones (same host class,
region, knob family). RGPE (Feurer/Letham/Bakshy) combines per-study surrogates
by rank-based weights fit on the new study's own early observations, so similar
priors dominate and dissimilar ones fade — the weighting IS the negative-transfer
guard. Here, a stdlib stand-in: seed the initial design from prior best configs,
weighted by similarity to the new study's emerging best, bounded so a drifted
prior can't dominate. (A GP-RGPE backend plugs in behind the same seeds() call.)

Biggest trap (research): negative transfer under silent drift. Prior influence
must be adaptive and bounded, never assumed — enforced by `max_influence`.
"""
from __future__ import annotations

import math
import random

from .optimizer import Optimizer
from .space import Categorical, SearchSpace
from .study import Study


def _distance(space: SearchSpace, a: dict, b: dict) -> float:
    """Normalized distance between two configs over shared active params."""
    total, n = 0.0, 0
    for name, p in space.params.items():
        if name in a and name in b:
            if isinstance(p, Categorical):
                total += 0.0 if a[name] == b[name] else 1.0
            else:
                span = (p.high - p.low) or 1.0
                total += ((a[name] - b[name]) / span) ** 2
            n += 1
    return math.sqrt(total / n) if n else 1.0


class WarmStart:
    def __init__(self, space: SearchSpace, prior_studies: list[Study],
                 top_k: int = 5, max_influence: float = 0.8):
        self.space = space
        self.max_influence = max_influence
        self.priors = []  # [(best_config, [top configs])]
        for s in prior_studies:
            tops = [self._adapt(cfg) for cfg, _ in s.top(top_k)]
            if tops:
                self.priors.append((tops[0], tops))

    def _adapt(self, cfg: dict) -> dict:
        """Project a prior config onto the current space (drop extra keys, fill
        missing active params by clipping or sampling)."""
        rng = random.Random(0)
        out: dict = {}
        for name, p in self.space.params.items():
            if not self.space._active(name, out):
                continue
            if name in cfg:
                out[name] = p.clip(cfg[name])
            else:
                out[name] = p.sample(rng)
        return out

    def weights(self, current_best: dict | None) -> list[float]:
        if current_best is None or not self.priors:
            return [1.0 / max(1, len(self.priors))] * len(self.priors)
        raw = [math.exp(-3.0 * _distance(self.space, best, current_best)) for best, _ in self.priors]
        s = sum(raw) or 1.0
        w = [r / s for r in raw]
        # bound any single prior's influence (negative-transfer guard)
        return [min(self.max_influence, wi) for wi in w]

    def seeds(self, n: int, rng: random.Random, current_best: dict | None = None) -> list[dict]:
        if not self.priors:
            return []
        w = self.weights(current_best)
        out: list[dict] = []
        for _ in range(n):
            r = rng.random() * (sum(w) or 1.0)
            acc = 0.0
            chosen = self.priors[0][1]
            for (best, tops), wi in zip(self.priors, w):
                acc += wi
                if r <= acc:
                    chosen = tops
                    break
            out.append(rng.choice(chosen))
        return out


class Warmstarted(Optimizer):
    """Wrap any optimizer: serve warm-start seeds for the first n_seed asks, then
    delegate. The base optimizer still learns from the seed results via tell(),
    so by the time it takes over it is primed near the prior optima."""
    name = "warmstarted"

    def __init__(self, base: Optimizer, warm: WarmStart, n_seed: int = 10, seed: int = 0):
        self.base = base
        self.warm = warm
        self.n_seed = n_seed
        self.rng = random.Random(seed)
        self.served = 0
        self.name = f"warm+{base.name}"
        self._best = None

    def ask(self, trial_id, pending=None):
        if self.served < self.n_seed:
            seeds = self.warm.seeds(1, self.rng, self._best)
            if seeds:
                self.served += 1
                return seeds[0]
        return self.base.ask(trial_id, pending=pending)

    def tell(self, trial_id, config, result):
        self.base.tell(trial_id, config, result)
        if result.truly_feasible and (self._best is None):
            self._best = config

"""Surrogate-driven optimization + pre-screen — the modeling layer applied.

SurrogateBackend is real Bayesian optimization: fit a Model to the trials so far,
then propose the candidate that maximizes Expected Improvement (weighted by a
cheap feasibility estimate, so a gate-violating region is penalized, not chased).
`prescreen` is the multi-fidelity rung-0: rank a big candidate pool by the model
for free, send only the top-k to a real (expensive) evaluation.
"""
from __future__ import annotations

import random

from .feasibility import scalarize
from .model import FeatureEncoder, GPModel, KNNModel, expected_improvement
from .optimizer import Optimizer
from .space import SearchSpace


class SurrogateBackend(Optimizer):
    name = "surrogate"

    def __init__(self, space: SearchSpace, weights: dict, kind: str = "gp",
                 n_startup: int = 12, pool: int = 128, xi: float = 0.01,
                 max_fit: int = 60, seed: int = 0):
        self.space = space
        self.weights = weights
        self.enc = FeatureEncoder(space)
        self.kind = kind
        self.n_startup = n_startup
        self.pool = pool
        self.xi = xi
        self.max_fit = max_fit  # cap GP training set (pure-python Cholesky is O(n^3))
        self.rng = random.Random(seed)
        self.obs: list[tuple[dict, object]] = []  # (config, Result)

    def _model(self):
        return GPModel(self.enc) if self.kind == "gp" else KNNModel(self.enc)

    def _p_feasible(self, cfg, k: int = 6) -> float:
        if not self.obs:
            return 1.0
        xs = self.enc.encode(cfg)
        d = sorted((sum((a - b) ** 2 for a, b in zip(xs, self.enc.encode(c))),
                    1.0 if r.truly_feasible else 0.0) for c, r in self.obs)
        near = d[:k]
        return sum(f for _, f in near) / len(near)

    def ask(self, trial_id, pending=None):
        feasible = [(c, scalarize(r, self.weights)) for c, r in self.obs if r.truly_feasible]
        if len(feasible) < self.n_startup:
            return self.space.sample(self.rng)
        if len(feasible) > self.max_fit:  # keep the best max_fit points (bound O(n^3) refit)
            feasible = sorted(feasible, key=lambda cy: cy[1])[: self.max_fit]
        model = self._model().fit([c for c, _ in feasible], [y for _, y in feasible])
        f_best = min(y for _, y in feasible)
        best_cfg, best_acq = None, -1.0
        for _ in range(self.pool):
            cfg = self.space.sample(self.rng)
            pred = model.predict(cfg)
            acq = expected_improvement(f_best, pred, self.xi) * self._p_feasible(cfg)
            if acq > best_acq:
                best_acq, best_cfg = acq, cfg
        return best_cfg if best_cfg is not None else self.space.sample(self.rng)

    def tell(self, trial_id, config, result):
        self.obs.append((config, result))


def prescreen(model, candidates: list[dict], f_best: float, k: int, xi: float = 0.01) -> list[dict]:
    """Rung-0: cheaply rank a candidate pool by the model, keep the top-k to send
    to a real evaluation. The whole point of a surrogate — spend real evals only
    on what the model thinks is worth it."""
    scored = sorted(candidates,
                    key=lambda c: expected_improvement(f_best, model.predict(c), xi),
                    reverse=True)
    return scored[:k]

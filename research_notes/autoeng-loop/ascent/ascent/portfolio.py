"""Portfolio meta-optimizer — the keystone of generality.

No-Free-Lunch: no single backend wins across problem types, so the top-level
driver is a bandit over backends. Each backend is an arm; reward = did its last
proposal advance the global best; budget shifts (softmax over decayed credit,
with an exploration floor) toward whatever is working on THIS problem. This is
the OpenTuner AUC-bandit idea in miniature.
"""
from __future__ import annotations

import math
import random

from .feasibility import deb_key
from .optimizer import Optimizer
from .types import Result


class Portfolio(Optimizer):
    name = "portfolio"

    def __init__(self, optimizers: list[Optimizer], weights: dict,
                 decay: float = 0.9, floor: float = 0.05, seed: int = 0):
        self.opts = list(optimizers)
        self.weights = weights
        self.credit = {o.name: 1.0 for o in self.opts}
        self.pulls = {o.name: 0 for o in self.opts}
        self.wins = {o.name: 0 for o in self.opts}
        self.decay = decay
        self.floor = floor
        self.rng = random.Random(seed)
        self.producer: dict[str, Optimizer] = {}
        self.best_key = None

    def _probs(self) -> list[float]:
        xs = [self.credit[o.name] for o in self.opts]
        m = max(xs)
        exps = [math.exp(x - m) for x in xs]
        s = sum(exps)
        p = [e / s for e in exps]
        # mix with uniform exploration floor
        k = len(self.opts)
        return [(1 - self.floor) * pi + self.floor / k for pi in p]

    def _choose(self) -> Optimizer:
        r = self.rng.random()
        acc = 0.0
        probs = self._probs()
        for o, pi in zip(self.opts, probs):
            acc += pi
            if r <= acc:
                return o
        return self.opts[-1]

    def ask(self, trial_id: str, pending=None) -> dict:
        o = self._choose()
        self.producer[trial_id] = o
        self.pulls[o.name] += 1
        return o.ask(trial_id, pending=pending)

    def tell(self, trial_id, config, result: Result):
        o = self.producer.pop(trial_id, None)
        k = deb_key(result, self.weights)
        improved = self.best_key is None or k < self.best_key
        if improved:
            self.best_key = k
        if o is not None:
            reward = 1.0 if improved else 0.0
            self.credit[o.name] = self.decay * self.credit[o.name] + reward
            if improved:
                self.wins[o.name] += 1
            o.tell(trial_id, config, result)

    def credit_report(self) -> dict:
        return dict(self.credit)

    def report(self) -> dict:
        """Per-backend {credit, pulls, wins} for the bandit panel."""
        return {n: {"credit": round(self.credit[n], 3), "pulls": self.pulls[n],
                    "wins": self.wins[n]} for n in self.credit}

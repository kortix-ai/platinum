"""Pluggable search backends behind one ask/tell interface.

ask(trial_id, pending) -> config; tell(trial_id, config, result). `pending` is
the set of in-flight configs so a model-based backend can stay unbiased under a
swarm (constant-liar). Ships: RandomSearch (baseline), LAHC (noise-tolerant
local search), TPE (model-based, density-ratio — real sample-efficiency, no
heavy deps). A GP/BoTorch backend plugs in behind the same contract (bo extra).
"""
from __future__ import annotations

import math
import random

from .feasibility import deb_key
from .space import Categorical, Float, Int, SearchSpace
from .types import Result

_SQRT2PI = math.sqrt(2.0 * math.pi)


class Optimizer:
    name = "base"

    def ask(self, trial_id: str, pending=None) -> dict:
        raise NotImplementedError

    def tell(self, trial_id: str, config: dict, result: Result) -> None:
        pass


class RandomSearch(Optimizer):
    name = "random"

    def __init__(self, space: SearchSpace, weights: dict, seed: int = 0):
        self.space = space
        self.weights = weights
        self.rng = random.Random(seed)
        self.best_key = None

    def ask(self, trial_id, pending=None):
        return self.space.sample(self.rng)

    def tell(self, trial_id, config, result):
        k = deb_key(result, self.weights)
        if self.best_key is None or k < self.best_key:
            self.best_key = k


class LAHC(Optimizer):
    """Late-Acceptance Hill Climbing: accept if the candidate beats the incumbent
    OR the cost L steps ago. The lag damps evaluation noise; order-robust."""
    name = "lahc"

    def __init__(self, space, weights, history: int = 20, scale: float = 0.12, seed: int = 0):
        self.space = space
        self.weights = weights
        self.rng = random.Random(seed)
        self.scale = scale
        self.incumbent = None
        self.incumbent_key = None
        self.hist = [None] * history
        self.i = 0

    def ask(self, trial_id, pending=None):
        if self.incumbent is None:
            return self.space.sample(self.rng)
        return self.space.perturb(self.incumbent, self.rng, self.scale)

    def tell(self, trial_id, config, result):
        k = deb_key(result, self.weights)
        v = self.i % len(self.hist)
        prev = self.hist[v]
        if (self.incumbent_key is None or k <= self.incumbent_key
                or (prev is not None and k <= prev)):
            self.incumbent, self.incumbent_key = config, k
        self.hist[v] = self.incumbent_key
        self.i += 1


class TPE(Optimizer):
    """Tree-structured Parzen Estimator (the Optuna default, here in stdlib).

    Split observations into 'good' (top gamma by feasibility-first key) and
    'bad'; model each with per-parameter Parzen densities; propose the candidate
    maximizing log l(x) - log g(x). Pending in-flight configs are folded in as
    constant-liar observations so a swarm doesn't re-propose the same region.
    """
    name = "tpe"

    def __init__(self, space, weights, seed: int = 0,
                 n_startup: int = 16, n_candidates: int = 32, gamma: float = 0.25):
        self.space = space
        self.weights = weights
        self.rng = random.Random(seed)
        self.n_startup = n_startup
        self.n_candidates = n_candidates
        self.gamma = gamma
        self.obs: list[tuple[dict, tuple]] = []

    def ask(self, trial_id, pending=None):
        if len(self.obs) < self.n_startup:
            return self.space.sample(self.rng)
        good, bad = self._split(pending)
        best_cfg, best_score = None, None
        for _ in range(self.n_candidates):
            cfg = self._sample_from(good)
            score = self._loglik(cfg, good) - self._loglik(cfg, bad)
            if best_score is None or score > best_score:
                best_score, best_cfg = score, cfg
        return best_cfg if best_cfg is not None else self.space.sample(self.rng)

    def tell(self, trial_id, config, result):
        self.obs.append((config, deb_key(result, self.weights)))

    # --- internals -------------------------------------------------------
    def _split(self, pending):
        obs = list(self.obs)
        if pending:
            lie = max((k for _, k in obs), default=(1, 0.0, 0.0))  # pessimistic
            obs.extend((c, lie) for c in pending)
        obs.sort(key=lambda ck: ck[1])
        n = len(obs)
        ngood = max(1, int(math.ceil(self.gamma * n)))
        good = [c for c, _ in obs[:ngood]]
        bad = [c for c, _ in obs[ngood:]] or [good[-1]]
        return good, bad

    def _bandwidth(self, p: Float) -> float:
        return max((p.high - p.low) * 0.08, 1e-9)

    def _vals(self, group, name):
        return [c[name] for c in group if name in c]

    def _sample_from(self, group) -> dict:
        cfg: dict = {}
        for name, p in self.space.params.items():
            if not self.space._active(name, cfg):
                continue
            vals = self._vals(group, name)
            if isinstance(p, Float):
                if vals:
                    mu = self.rng.choice(vals)
                    cfg[name] = p.clip(mu + self.rng.gauss(0.0, self._bandwidth(p)))
                else:
                    cfg[name] = p.sample(self.rng)
            elif isinstance(p, Int):
                if vals:
                    mu = self.rng.choice(vals)
                    cfg[name] = p.clip(mu + self.rng.gauss(0.0, max(1.0, (p.high - p.low) * 0.08)))
                else:
                    cfg[name] = p.sample(self.rng)
            elif isinstance(p, Categorical):
                cfg[name] = self._sample_cat(p, vals)
            else:
                cfg[name] = p.sample(self.rng)
        return cfg

    def _sample_cat(self, p: Categorical, vals):
        counts = {c: 1.0 for c in p.choices}  # Laplace prior
        for v in vals:
            counts[v] = counts.get(v, 1.0) + 1.0
        total = sum(counts.values())
        r = self.rng.random() * total
        acc = 0.0
        for c in p.choices:
            acc += counts[c]
            if r <= acc:
                return c
        return p.choices[-1]

    def _loglik(self, cfg, group) -> float:
        ll = 0.0
        for name, value in cfg.items():
            p = self.space.params.get(name)
            vals = self._vals(group, name)
            if isinstance(p, (Float, Int)):
                h = self._bandwidth(p) if isinstance(p, Float) else max(1.0, (p.high - p.low) * 0.08)
                if vals:
                    dens = sum(math.exp(-0.5 * ((value - xi) / h) ** 2) for xi in vals)
                    dens = dens / (len(vals) * h * _SQRT2PI)
                else:
                    dens = 1.0 / max(1e-9, (p.high - p.low))
                ll += math.log(max(dens, 1e-300))
            elif isinstance(p, Categorical):
                counts = {c: 1.0 for c in p.choices}
                for v in vals:
                    counts[v] = counts.get(v, 1.0) + 1.0
                total = sum(counts.values())
                ll += math.log(counts.get(value, 1.0) / total)
        return ll

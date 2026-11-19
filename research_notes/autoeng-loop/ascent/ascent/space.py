"""Symbolic, typed, conditional search space.

One representation for everything the framework optimizes: numeric knobs today,
code-diff / grammar params later (add a Param subclass). No single optimizer is
wired in here — the space only knows how to sample, perturb, and clip. This is
the decoupling No-Free-Lunch demands: space is universal, search is swappable.
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass, field
from typing import Callable


class Param:
    def sample(self, rng: random.Random):
        raise NotImplementedError

    def perturb(self, value, rng: random.Random, scale: float):
        raise NotImplementedError

    def clip(self, value):
        return value


@dataclass
class Float(Param):
    low: float
    high: float
    log: bool = False

    def sample(self, rng):
        if self.log:
            return math.exp(rng.uniform(math.log(self.low), math.log(self.high)))
        return rng.uniform(self.low, self.high)

    def perturb(self, value, rng, scale):
        if self.log:
            lo, hi = math.log(self.low), math.log(self.high)
            step = (hi - lo) * scale
            return self.clip(math.exp(math.log(max(value, self.low)) + rng.gauss(0, step)))
        step = (self.high - self.low) * scale
        return self.clip(value + rng.gauss(0, step))

    def clip(self, value):
        return min(self.high, max(self.low, float(value)))


@dataclass
class Int(Param):
    low: int
    high: int

    def sample(self, rng):
        return rng.randint(self.low, self.high)

    def perturb(self, value, rng, scale):
        step = max(1.0, (self.high - self.low) * scale)
        return self.clip(round(value + rng.gauss(0, step)))

    def clip(self, value):
        return int(min(self.high, max(self.low, round(value))))


@dataclass
class Categorical(Param):
    choices: list

    def sample(self, rng):
        return rng.choice(self.choices)

    def perturb(self, value, rng, scale):
        # flip to a different choice with probability ~scale*3 (capped)
        if rng.random() < min(1.0, scale * 3.0) and len(self.choices) > 1:
            return rng.choice([c for c in self.choices if c != value])
        return value

    def clip(self, value):
        return value if value in self.choices else self.choices[0]


@dataclass
class SearchSpace:
    """params in insertion order. A param may be CONDITIONAL on earlier params
    via `conditions[name](config_so_far) -> bool`; it exists only when active."""
    params: dict[str, Param]
    conditions: dict[str, Callable[[dict], bool]] = field(default_factory=dict)

    def _active(self, name: str, partial: dict) -> bool:
        cond = self.conditions.get(name)
        return True if cond is None else bool(cond(partial))

    def sample(self, rng) -> dict:
        cfg: dict = {}
        for name, p in self.params.items():
            if self._active(name, cfg):
                cfg[name] = p.sample(rng)
        return cfg

    def clip(self, cfg: dict) -> dict:
        return {k: self.params[k].clip(v) for k, v in cfg.items() if k in self.params}

    def perturb(self, cfg: dict, rng, scale: float = 0.1) -> dict:
        # perturb each active value, then re-resolve conditions (a flipped
        # categorical may activate/deactivate a conditional param).
        nudged = dict(cfg)
        for name, p in self.params.items():
            if name in nudged and self._active(name, nudged):
                nudged[name] = p.perturb(nudged[name], rng, scale)
        resolved: dict = {}
        for name, p in self.params.items():
            if self._active(name, resolved):
                resolved[name] = nudged.get(name, p.sample(rng))
        return resolved

    def validate(self, cfg: dict) -> bool:
        resolved: dict = {}
        for name, p in self.params.items():
            if self._active(name, resolved):
                if name not in cfg:
                    return False
                resolved[name] = cfg[name]
        return True

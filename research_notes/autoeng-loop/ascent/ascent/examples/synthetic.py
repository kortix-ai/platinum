"""A toy problem that exercises every part of the SDK at once:
  - typed + CONDITIONAL search space (x5 exists only when mode == 'b'),
  - MULTI-OBJECTIVE (f1, f2),
  - a HARD GATE (x0 + x1 <= 6) -> feasibility-first,
  - NOISE that shrinks across fidelity RUNGS (pruning sees noisy early reads).

`build()` returns (space, evaluator) — the contract the CLI expects.
"""
from __future__ import annotations

import random

from ..evaluator import Evaluator
from ..space import Categorical, Float, SearchSpace
from ..types import Pruned, Result

_N = 5


def build():
    params = {f"x{i}": Float(-5.0, 5.0) for i in range(_N)}
    params["mode"] = Categorical(["a", "b"])
    params["x5"] = Float(0.0, 10.0)
    space = SearchSpace(params, conditions={"x5": lambda c: c.get("mode") == "b"})
    return space, SyntheticEval()


class SyntheticEval(Evaluator):
    objectives = ["f1", "f2"]

    def evaluate(self, config, report=None):
        xs = [config[f"x{i}"] for i in range(_N)]
        f1 = sum(x * x for x in xs)                 # sphere, optimum at 0
        f2 = sum((x - 2.0) ** 2 for x in xs)        # shifted sphere, optimum at 2
        viol = max(0.0, config["x0"] + config["x1"] - 6.0)
        feasible = viol <= 0.0

        # multi-fidelity: noisy cheap rungs predict the expensive clean score.
        rng = random.Random()
        for rung, noise in ((0, 2.0), (1, 1.0), (2, 0.3)):
            noisy = f1 + rng.gauss(0.0, noise)
            if report is not None and report(rung, noisy):
                raise Pruned()

        return Result(
            objectives={"f1": f1, "f2": f2},
            feasible=feasible,
            violations={"x0_plus_x1_le_6": viol},
            cost=1.0,
            meta={"mode": config.get("mode")},
        )

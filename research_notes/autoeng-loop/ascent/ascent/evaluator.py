"""The evaluator contract — the ONLY thing a user implements to point ascent at
a new domain. Subclass, declare `objectives`, implement `evaluate`. The optimizer
never knows what runs inside; the evaluator never knows what algorithm chose the
config. That decoupling is what makes the SDK agnostic.

A Platinum adapter is just an Evaluator whose evaluate() applies the config via
setConfig, runs the benchmark workloads, checks the gates, and returns a Result.
"""
from __future__ import annotations

from typing import Callable, Optional

from .types import Result


class Evaluator:
    objectives: list[str] = []

    def evaluate(self, config: dict, report: Optional[Callable[[int, float], bool]] = None) -> Result:
        """Run one candidate. Call report(rung, value) at cheap intermediate
        fidelities; if it returns True, raise Pruned (the runner handles it)."""
        raise NotImplementedError

"""Core value types for the ascent optimizer SDK.

Convention: every objective is MINIMIZED. A caller who wants to maximize a
quantity negates it. Feasibility is first-class (Deb feasibility-first): a
candidate that violates a hard gate can never beat a feasible one, no matter
its objective values.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional


class Pruned(Exception):
    """Raised by an Evaluator (via the report callback) to stop a trial early."""


@dataclass
class Result:
    """What an Evaluator returns for one candidate.

    objectives : name -> value, all minimized.
    feasible   : did every hard gate pass?
    violations : gate name -> violation margin (>0 means that gate is breached).
    partials   : [(rung, value)] intermediate values, for the pruner.
    noise      : measured observation noise (variance), if known.
    cost       : what this evaluation cost (seconds, dollars, whatever is scarce).
    meta       : free-form provenance (seeds, versions, host) — never trusted as a metric.
    """
    objectives: dict[str, float]
    feasible: bool = True
    violations: dict[str, float] = field(default_factory=dict)
    partials: list = field(default_factory=list)
    noise: Optional[float] = None
    cost: float = 1.0
    meta: dict = field(default_factory=dict)

    def total_violation(self) -> float:
        return sum(max(0.0, v) for v in self.violations.values())

    @property
    def truly_feasible(self) -> bool:
        return self.feasible and self.total_violation() <= 0.0


@dataclass
class Candidate:
    trial_id: str
    config: dict
    producer: str = ""  # which optimizer proposed it (for portfolio credit)

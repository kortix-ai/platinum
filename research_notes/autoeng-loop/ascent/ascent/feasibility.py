"""Feasibility-first comparison (Deb's rules) + Pareto helpers.

A single sortable key gives the whole ordering:
  feasible beats infeasible;
  among infeasible, least total violation wins;
  among feasible, lowest scalarized objective wins.
Lower key = better. This is the one place all single-objective ranking flows
through, so a hard gate can never be scalarized away.
"""
from __future__ import annotations

from .types import Result


def scalarize(result: Result, weights: dict[str, float]) -> float:
    return sum(weights.get(k, 1.0) * v for k, v in result.objectives.items())


def deb_key(result: Result, weights: dict[str, float]) -> tuple:
    if result.truly_feasible:
        return (0, 0.0, scalarize(result, weights))
    return (1, result.total_violation(), scalarize(result, weights))


def dominates(a: Result, b: Result, objectives: list[str]) -> bool:
    """Pareto dominance, feasibility-first."""
    if a.truly_feasible != b.truly_feasible:
        return a.truly_feasible
    if not a.truly_feasible:
        return a.total_violation() < b.total_violation()
    le = all(a.objectives[o] <= b.objectives[o] for o in objectives)
    lt = any(a.objectives[o] < b.objectives[o] for o in objectives)
    return le and lt


def pareto_front(results: list[tuple], objectives: list[str]) -> list[tuple]:
    """results: [(trial_id, Result)]. Returns the non-dominated subset.

    O(n log n + n*|front|), not O(n^2): in the feasibility-first lexicographic
    order below, a later point can never dominate an earlier one, and dominance
    is transitive, so each point only has to be checked against the front built
    so far. (The pairwise version stalled a 6.6k-trial study for minutes.)"""
    inf = float("inf")

    def order(item):
        r = item[1]
        objs = tuple(r.objectives.get(o, inf) for o in objectives)
        return (0, 0.0, objs) if r.truly_feasible else (1, r.total_violation(), objs)

    front = []
    for tid, r in sorted(results, key=order):
        if not any(dominates(f, r, objectives) for _, f in front):
            front.append((tid, r))
    return front

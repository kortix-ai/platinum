"""Platinum adapter — the general engine pointed at Platinum's overcommit knobs.

SAFE BY DEFAULT. The default backend is an in-process SIMULATOR; it never
touches prod. The live backend lives in platinum_live.py: it applies configs to
the ISOLATED bench lane only (host allowlist, *.platinum.dev refused) and
measures real sandbox workloads (see ../../RED-TEAM.md §6, ../../phase-a-baseline.md).

The search space is built from the knobs + bounds verified in apps/api/src/config.ts
(the min/max ARE the domain, so the optimizer physically can't propose an
out-of-bounds config). The simulator encodes the real, documented failure mode:
pushing ram_alloc_ratio too high relative to host_ram_refuse_pct spills RAM
overcommit to disk until ENOSPC — a HARD GATE, never traded for cost.
"""
from __future__ import annotations

import random

from ..evaluator import Evaluator
from ..space import Float, Int, SearchSpace
from ..types import Pruned, Result

# (default, low, high) — verified against config.ts REGISTRY on 2026-10-13.
REGISTRY_SNAPSHOT = {
    "overcommit.ram_alloc_ratio": (0.8, 0.5, 1.5),
    "overcommit.cpu_alloc_ratio": (1.0, 1.0, 16.0),
    "overcommit.host_cpu_refuse_pct": (85.0, 1.0, 100.0),
    "overcommit.host_ram_refuse_pct": (90.0, 1.0, 100.0),
    "warmpool.spare_multiplier": (0.0, 0.0, 8.0),
}


# Knobs whose LIVE domain is narrower than the registry admits. The registry
# accepts any number in [1,16] for cpu_alloc_ratio, but scheduler.ts binds it
# into SQL without the ::float8 cast its RAM twin has, so a fractional value
# 500s every create (found by the live loop, BENCH.md P5). Search the domain
# that works today; drop this entry once the cast ships.
INTEGER_ONLY = {"overcommit.cpu_alloc_ratio"}


def platinum_space() -> SearchSpace:
    return SearchSpace({k: (Int(int(lo), int(hi)) if k in INTEGER_ONLY else Float(lo, hi))
                        for k, (_d, lo, hi) in REGISTRY_SNAPSHOT.items()})


class SimBackend:
    """A toy but faithful cost model. Encodes the real tradeoff + the ENOSPC gate.
    Deterministic given a seed, with per-rung noise shrinking at higher fidelity."""

    def __init__(self, seed: int = 0):
        self.rng = random.Random(seed)

    def evaluate(self, config, report=None) -> Result:
        r = config["overcommit.ram_alloc_ratio"]
        c = config["overcommit.cpu_alloc_ratio"]
        refuse_ram = config["overcommit.host_ram_refuse_pct"]
        w = config["warmpool.spare_multiplier"]

        # density rises with RAM overcommit (RAM is the binding resource here)
        cells_per_host = 20.0 * r
        host_dollars_per_hour = 2.0
        # cost per 1k tasks: host cost spread over density, + idle cost from a bigger warm pool
        cost = (host_dollars_per_hour / max(cells_per_host, 1e-6)) * 1000.0 + 0.4 * w
        # spawn p95: a warm pool cuts cold starts, with diminishing returns
        spawn_p95 = 1200.0 * (0.4 + 0.6 * (2.718 ** (-0.35 * w)))

        # HARD GATE: RAM overcommit beyond the refuse-pct-derived safe line spills to disk -> ENOSPC.
        safe_ram_line = (refuse_ram / 100.0) * 1.45
        mem_violation = max(0.0, r - safe_ram_line)
        # a second gate: absurd cpu overcommit starves scheduling
        cpu_violation = max(0.0, c - 12.0)
        feasible = mem_violation <= 0.0 and cpu_violation <= 0.0

        # noisy fidelity rungs (cheap early reads are noisy) — feed the pruner
        for rung, noise in ((0, 90.0), (1, 40.0), (2, 12.0)):
            noisy_cost = cost + self.rng.gauss(0.0, noise)
            if report is not None and report(rung, noisy_cost):
                raise Pruned()

        return Result(
            objectives={"cost_per_ktask": cost, "spawn_p95_ms": spawn_p95},
            feasible=feasible,
            violations={"ram_enospc": mem_violation, "cpu_starve": cpu_violation},
            cost=1.0,
            meta={"cells_per_host": round(cells_per_host, 2)},
        )


class PlatinumEvaluator(Evaluator):
    """Same objectives whichever backend measures them: SimBackend (default) or
    platinum_live.LiveBackend (real sandboxes, fenced to the isolated bench)."""
    objectives = ["cost_per_ktask", "spawn_p95_ms"]

    def __init__(self, backend=None):
        self.backend = backend or SimBackend()

    def evaluate(self, config, report=None) -> Result:
        return self.backend.evaluate(config, report=report)

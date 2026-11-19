"""The control loop / swarm executor — pending-aware.

Drives ask -> evaluate -> tell across W concurrent workers. Ask/tell and study
writes are serialized under a lock (the backends ship here are not thread-safe);
the slow part — the evaluation — runs unlocked and in parallel, which is where
the swarm speedup lives (and why Python's GIL is irrelevant: workers block on
remote evals, not CPU). In-flight configs are passed to ask() so a model-based
backend (TPE) treats them as constant-liar observations and doesn't pile every
worker onto the same point.

Swarm sizing (from the research): ~20-50 diverse workers, wide-and-shallow then
deepen; the gain dies once workers correlate — measure correlation, not headcount.
"""
from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

from .evaluator import Evaluator
from .optimizer import Optimizer
from .pruner import NoPruner
from .study import Study
from .types import Pruned


def run(space, evaluator: Evaluator, study: Study, optimizer: Optimizer,
        pruner=None, n_trials: int = 200, workers: int = 8) -> None:
    pruner = pruner or NoPruner()
    lock = threading.Lock()
    pending: dict[str, dict] = {}

    def one_trial(_i: int):
        with lock:
            tid = study.new_trial_id()
            cfg = optimizer.ask(tid, pending=list(pending.values()))
            pending[tid] = cfg
            study.record_ask(tid, cfg, producer=getattr(optimizer, "name", ""))

        def report(rung: int, value: float) -> bool:
            return pruner.report(rung, value)  # pruner has its own lock

        try:
            result = evaluator.evaluate(cfg, report=report)
        except Pruned:
            with lock:
                pending.pop(tid, None)
                study.record_pruned(tid)
            return

        with lock:
            optimizer.tell(tid, cfg, result)
            pending.pop(tid, None)
            study.record_result(tid, result)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        list(ex.map(one_trial, range(n_trials)))

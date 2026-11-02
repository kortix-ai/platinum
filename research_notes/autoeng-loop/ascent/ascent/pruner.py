"""Early-stopping (the cheap→expensive ladder). Kills a trial that is already
losing at a low fidelity rung so the swarm reclaims its slot — the ASHA idea,
here as a simple median pruner over per-rung intermediate values."""
from __future__ import annotations

import threading
from collections import defaultdict


class NoPruner:
    def report(self, rung: int, value: float) -> bool:
        return False


class MedianPruner:
    def __init__(self, min_samples: int = 5):
        self.min_samples = min_samples
        self._by_rung = defaultdict(list)
        self._lock = threading.Lock()

    def report(self, rung: int, value: float) -> bool:
        """Return True if this trial should be pruned at this rung (minimizing)."""
        with self._lock:
            vals = self._by_rung[rung]
            prune = False
            if len(vals) >= self.min_samples:
                s = sorted(vals)
                median = s[len(s) // 2]
                prune = value > median
            vals.append(value)
            return prune

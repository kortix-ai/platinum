"""The Platinum adapter in SIMULATION — the general engine tuning Platinum's
overcommit knobs against a cost model with the real ENOSPC gate. Safe: no prod.

    python -m ascent.cli run --example platinum_sim --optimizer tpe --trials 300 --prune
"""
from __future__ import annotations

from ..adapters.platinum import PlatinumEvaluator, platinum_space


def build():
    return platinum_space(), PlatinumEvaluator()

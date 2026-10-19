"""Deterministic discovery payloads, not reviewed mixes or live-passing results.

Only lane payloads are generated. The real runner validates each payload lazily;
its target, cost, fixture, lock and cleanup gates still apply when it is run.
"""
from __future__ import annotations

import copy
import hashlib
import itertools
import json
import re

import loadlab_scenarios as scenarios


LOAD_SPACE_ID = "load-variations-v1"
_GENERATORS = ("C1", "C3", "C8", "C11")
_PAIRS = tuple(itertools.combinations(_GENERATORS, 2))
# AggGen consumes level, not the input float. One representative per plateau.
_LEVELS = (("small", 0.2), ("knee", 0.6))
_LEVEL_PAIRS = tuple(itertools.product(_LEVELS, repeat=2))
_DURATIONS = tuple(range(60, 961, 60))
_WARMUPS = (0, 10, 30, 60)
_VICTIMS = (("W1",), ("W5",), ("W7",), ("W1", "W5"),
            ("W1", "W7"), ("W5", "W7"), ("W1", "W5", "W7"))
PAYLOAD_COUNT = len(_PAIRS) * len(_LEVEL_PAIRS) * len(_DURATIONS) * len(_WARMUPS) * len(_VICTIMS)


def executable_configuration(spec):
    """Canonical consumed fields of a normalized runner payload.

    IDs, labels, lock waits and ignored kwargs are not executable dimensions.
    Closed-loop generators consume level only; scenario generators ignore both
    level and intensity. This deliberately collapses intensity plateau aliases.
    Workflow/check order is retained because the runner consumes that order.
    """
    config = scenarios.configuration(spec)
    consumed = []
    for item in config["load"]:
        gid = item["gen"]
        if gid == "mix":
            rate = item.get("rate_x")
            if isinstance(rate, bool) or not isinstance(rate, (int, float)) or not 0.1 <= rate <= 8:
                raise ValueError("normalized mix rate_x is missing or invalid")
            consumed.append({"gen": gid, "rate_x": rate})
        elif re.fullmatch(r"C(?:[1-9]|1[0-9]|20)", gid):
            level = item.get("level")
            if level not in ("small", "knee", "large"):
                raise ValueError("normalized generator level is missing or invalid")
            consumed.append({"gen": gid, "level": level})
        elif gid.startswith("scenario:"):
            consumed.append({"gen": gid})
        else:
            raise ValueError(f"unknown executable generator {gid}")
    config["load"] = consumed
    # These optional policies are consumed by the runner, unlike labels/seeds.
    # Project known consumed fields so ignored nested kwargs cannot invent loads.
    for key in ("journey_reps", "dynamic_cases", "case_sandbox_budget", "benchmark_profile"):
        config.pop(key, None)
    journey_reps = spec.get("journey_reps") or {}
    if not isinstance(journey_reps, dict):
        raise ValueError("normalized journey_reps must be an object")
    effective_reps = {wid: journey_reps[wid] for wid in config["workflows"]
                      if wid in journey_reps and journey_reps[wid] != config["reps"]}
    if effective_reps:
        config["journey_reps"] = copy.deepcopy(effective_reps)
    cases = spec.get("dynamic_cases")
    if cases is not None:
        if not isinstance(cases, dict):
            raise ValueError("normalized dynamic_cases must be an object")
        fields = ("case_set_id", "case_set_sha256", "selection", "family_concurrency", "per_case_s", "cleanup_s", "request_timeout_s")
        config["dynamic_cases"] = {key: copy.deepcopy(cases[key]) for key in fields if key in cases}
        if cases.get("selection") == "explicit":
            config["dynamic_cases"]["case_ids"] = copy.deepcopy(cases.get("case_ids"))
    if spec.get("case_sandbox_budget") is not None:
        config["case_sandbox_budget"] = spec["case_sandbox_budget"]
    profile = spec.get("benchmark_profile")
    if profile is not None:
        if not isinstance(profile, dict):
            raise ValueError("normalized benchmark_profile must be an object")
        fields = ("baseline_id", "feature_ids", "catalog_sha256", "selection_signature")
        config["benchmark_profile"] = {key: copy.deepcopy(profile[key]) for key in fields if key in profile}
    return config


def payload_sha256(spec):
    """Hash the consumed normalized configuration, never display identity."""
    raw = json.dumps(executable_configuration(spec), sort_keys=True, separators=(",", ":"),
                     ensure_ascii=True, allow_nan=False)
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def catalog():
    """A definition/count only; neither generation nor execution coverage."""
    return {
        "id": LOAD_SPACE_ID, "schema_version": 1, "planned_payloads": PAYLOAD_COUNT,
        "count_basis": {"generator_pairs": len(_PAIRS), "effective_level_pairs": len(_LEVEL_PAIRS),
                        "durations": len(_DURATIONS), "warmups": len(_WARMUPS),
                        "victim_sets": len(_VICTIMS)},
        "targets": ["lane"], "generators": list(_GENERATORS),
        "levels": [level for level, _ in _LEVELS],
        "duration_s": list(_DURATIONS), "warmup_s": list(_WARMUPS),
        "victim_sets": [list(victims) for victims in _VICTIMS],
        "safety": {"template": "pt-base", "dangerous": False, "max_generators": 2,
                   "max_workflow_victims": 3, "checks": ["exec.rtt"],
                   "requirements": list(scenarios.SAFETY["requirements"])},
        "limitations": [
            "Generated pair mixes are not reviewed-safe scenarios and have not been certified live.",
            "Counts describe executable definitions, not admitted load, achieved pressure or passing coverage.",
            "C1 small/knee schedules 6/24 jobs per round; C3 holds 4/12 boxes, C8 1/4, C11 2/8.",
            "No large levels, fault generators, host exhaustion, Production or target override.",
            "Resource admission, QA fixture, target lock, budget and cleanup gates remain the runner's responsibility.",
        ],
    }


def _variation(index):
    import loadlab_engine as engine

    remainder, victim_index = divmod(index, len(_VICTIMS))
    remainder, warmup_index = divmod(remainder, len(_WARMUPS))
    remainder, duration_index = divmod(remainder, len(_DURATIONS))
    pair_index, level_index = divmod(remainder, len(_LEVEL_PAIRS))
    pair, levels = _PAIRS[pair_index], _LEVEL_PAIRS[level_index]
    spec, warnings = engine.validate({
        "target": "lane", "template": "pt-base", "duration_s": _DURATIONS[duration_index],
        "warmup_s": _WARMUPS[warmup_index], "recovery_s": 120, "wait_s": 1800,
        "reps": 3, "dangerous": False,
        "load": [{"gen": gid, "intensity": intensity} for gid, (_, intensity) in zip(pair, levels)],
        "workflows": list(_VICTIMS[victim_index]), "checks": ["exec.rtt"],
    })
    if warnings or any(item["level"] != level for item, (level, _) in zip(spec["load"], levels)):
        raise ValueError("load-variations-v1 no longer matches the runner's normalization")
    return {
        "id": f"{LOAD_SPACE_ID}-{index:05d}", "load_space_id": LOAD_SPACE_ID,
        "payload": spec, "payload_sha256": payload_sha256(spec),
        "provenance": {"index": index, "generator_pair": list(pair),
                       "effective_levels": [level for level, _ in levels],
                       "duration_s": spec["duration_s"], "warmup_s": spec["warmup_s"],
                       "victim_set": list(spec["workflows"]),
                       "normalizer": "loadlab_engine.validate",
                       "review_status": "generated-unreviewed", "execution_status": "not-observed"},
    }


def iter_variations(*, start=0, stop=None):
    """Yield one independently owned normalized payload at a time in stable order."""
    if stop is None:
        stop = PAYLOAD_COUNT
    if (isinstance(start, bool) or isinstance(stop, bool) or not isinstance(start, int)
            or not isinstance(stop, int) or not 0 <= start <= stop <= PAYLOAD_COUNT):
        raise ValueError(f"variation range must be within [0, {PAYLOAD_COUNT}]")
    for index in range(start, stop):
        yield _variation(index)


def get_variation(variation_id):
    """Resolve one stable ID without materializing its predecessors."""
    match = re.fullmatch(re.escape(LOAD_SPACE_ID) + r"-([0-9]{5})", variation_id) if isinstance(variation_id, str) else None
    if match is None or int(match[1]) >= PAYLOAD_COUNT:
        raise ValueError(f"unknown load variation {variation_id!r}")
    return _variation(int(match[1]))

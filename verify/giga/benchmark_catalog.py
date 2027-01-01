"""Declarative baseline + additive features; executable registries stay authoritative.

This module is credential-free. Python expands Giga/scenario refs only; tests/test.ts
owns flow/suite expansion and validation. Definitions never certify run results.
"""
from __future__ import annotations

import copy
from functools import lru_cache
import hashlib
import json
from pathlib import Path
import re

CATALOG_PATH = Path(__file__).with_name("benchmark_catalog.json")
_ARRAYS = ("flow_refs", "suites", "eval_suites", "eval_profiles", "check_ids",
           "check_prefixes", "scenario_ids", "limitations")
_ID = re.compile(r"^[a-z][a-z0-9.-]*$")


def _strings(value, label):
    if not isinstance(value, list) or any(not isinstance(x, str) or not x.strip() or x != x.strip() for x in value):
        raise ValueError(f"{label} must be an array of nonempty strings")
    if len(value) != len(set(value)):
        raise ValueError(f"{label} contains duplicate refs")
    return value


def validate(data):
    """Validate schema, not copied flow maps. Return the supplied object unchanged."""
    top = {"schema_version", "baseline", "features", "load_space", "dynamic_case_sets", "decision"}
    if not isinstance(data, dict) or set(data) != top or type(data.get("schema_version")) is not int or data["schema_version"] != 1:
        raise ValueError("catalog requires schema_version 1 and the declared v1 fields")
    if not isinstance(data["features"], list):
        raise ValueError("features must be an array")
    seen = set()
    for index, entry in enumerate([data["baseline"], *data["features"]]):
        fields = {"id", "name", "description", *_ARRAYS} | ({"suite_tiers"} if index == 0 else set())
        if not isinstance(entry, dict) or set(entry) != fields:
            raise ValueError("catalog entry has missing or unknown fields")
        for key in ("id", "name", "description"):
            if not isinstance(entry[key], str) or not entry[key].strip():
                raise ValueError(f"entry {key} must be nonempty")
        eid = entry["id"]
        if not _ID.fullmatch(eid) or eid in seen or (index == 0 and eid != "baseline"):
            raise ValueError(f"invalid or duplicate entry id: {eid}")
        seen.add(eid)
        for key in _ARRAYS:
            _strings(entry[key], f"{eid}.{key}")
        if not entry["flow_refs"]:
            raise ValueError(f"{eid} must reference an actual primary journey")
        if set(entry["eval_profiles"]) - {"default"}:
            raise ValueError(f"{eid}: unknown eval profile")
        if index == 0 and entry["suite_tiers"] != ["offline"]:
            raise ValueError("baseline must inherit the current offline tier")
    required_baseline = {"flow_refs": {"load-correctness", "eval-honesty"},
                         "eval_suites": {"eval-honesty"}, "eval_profiles": {"default"},
                         "check_ids": {"exec.rtt"}, "scenario_ids": {"api-read-pressure"}}
    for key, required in required_baseline.items():
        if not required.issubset(data["baseline"][key]):
            raise ValueError(f"baseline is missing required {key}")
    space = data["load_space"]
    if (not isinstance(space, dict) or set(space) != {"id", "minimum_payloads"}
            or space["id"] != "load-variations-v1" or type(space["minimum_payloads"]) is not int
            or space["minimum_payloads"] < 10001):
        raise ValueError("invalid load_space reference")
    sets = data["dynamic_case_sets"]
    if not isinstance(sets, list) or not sets:
        raise ValueError("dynamic_case_sets must not be empty")
    case_ids = set()
    for entry in sets:
        if (not isinstance(entry, dict) or set(entry) != {"id", "minimum_cases"}
                or entry["id"] != "underload-500-v1" or entry["id"] in case_ids
                or type(entry["minimum_cases"]) is not int or entry["minimum_cases"] < 500):
            raise ValueError("invalid or duplicate dynamic case set reference")
        case_ids.add(entry["id"])
    decision = data["decision"]
    if (not isinstance(decision, dict) or set(decision) != {"id", "required_case_set", "required_load_ids", "metric", "minimum_samples_per_load", "journey_id", "fixed_duration_s"}
            or decision["id"] != "correctness-first-tail-v1" or not isinstance(decision["required_case_set"], str)
            or decision["required_case_set"] not in case_ids
            or decision["metric"] != "worst_verified_journey_p95_ratio"
            or type(decision["minimum_samples_per_load"]) is not int or decision["minimum_samples_per_load"] < 20
            or decision["journey_id"] != "W1" or type(decision["fixed_duration_s"]) is not int or decision["fixed_duration_s"] != 1800):
        raise ValueError("invalid correctness-first decision reference")
    if len(_strings(decision["required_load_ids"], "decision.required_load_ids")) != 8:
        raise ValueError("decision requires all eight fixed load IDs")
    return data


def _object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"duplicate JSON key: {key}")
        obj[key] = value
    return obj


@lru_cache(maxsize=8)
def _load(path):
    raw = Path(path).read_bytes()
    data = json.loads(raw, object_pairs_hook=_object,
                      parse_constant=lambda value: (_ for _ in ()).throw(ValueError(f"invalid JSON constant: {value}")))
    validate(data)
    return data, hashlib.sha256(raw).hexdigest()


def describe(path=None):
    """Once-loaded strict JSON plus actual raw-byte hash; callers receive owned data."""
    data, digest = _load(str(Path(path or CATALOG_PATH).resolve()))
    return {**copy.deepcopy(data), "catalog_sha256": digest}


def _unique(values):
    return list(dict.fromkeys(values))


def _registry_ids(registry, label):
    rows = list(registry.keys()) if isinstance(registry, dict) else [r["id"] if isinstance(r, dict) else r.id for r in registry]
    if any(not isinstance(x, str) or not x for x in rows) or len(rows) != len(set(rows)):
        raise ValueError(f"invalid or duplicate {label} registry IDs")
    return rows


def resolve(feature_ids=(), *, checks, scenarios, catalog=None):
    """Resolve baseline-first check/scenario refs using actual supplied registries.

    catalog may be describe() output for a different on-disk fixture; a raw dict has
    no raw-file provenance and therefore must supply its own catalog_sha256.
    Test refs remain declarations until resolved against the TS runner registry.
    """
    source = copy.deepcopy(catalog) if catalog is not None else describe()
    if not isinstance(source, dict):
        raise ValueError("catalog must be a parsed catalog object")
    digest = source.pop("catalog_sha256", None)
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("catalog requires actual raw-file SHA256 provenance")
    validate(source)
    check_ids = _registry_ids(checks, "check")
    scenario_ids = _registry_ids(scenarios, "scenario")
    known_checks, known_scenarios = set(check_ids), set(scenario_ids)
    # Validate every declaration, including unselected features: typos cannot hide
    # behind a baseline-only request.
    for entry in [source["baseline"], *source["features"]]:
        for cid in entry["check_ids"]:
            if cid not in known_checks:
                raise ValueError(f"{entry['id']}: unknown check ref {cid}")
        for prefix in entry["check_prefixes"]:
            if not any(cid.startswith(prefix) for cid in check_ids):
                raise ValueError(f"{entry['id']}: empty-matching check prefix {prefix}")
        for sid in entry["scenario_ids"]:
            if sid not in known_scenarios:
                raise ValueError(f"{entry['id']}: unknown scenario ref {sid}")
    for sid in source["decision"]["required_load_ids"]:
        if sid not in known_scenarios:
            raise ValueError(f"decision: unknown scenario ref {sid}")
    if isinstance(feature_ids, str):
        feature_ids = [feature_ids]
    if not isinstance(feature_ids, (list, tuple)) or any(not isinstance(fid, str) or not fid for fid in feature_ids):
        raise ValueError("feature selection must contain nonempty IDs")
    selected = _unique(feature_ids)
    if "baseline" in selected and len(selected) > 1:
        raise ValueError("baseline is implicit; do not combine it with feature IDs")
    selected = [fid for fid in selected if fid != "baseline"]
    features = {entry["id"]: entry for entry in source["features"]}
    for fid in selected:
        if fid not in features:
            raise ValueError(f"unknown feature: {fid}")
    entries = [source["baseline"], *(features[fid] for fid in selected)]
    merged = {key: _unique(value for entry in entries for value in entry[key]) for key in _ARRAYS}
    expanded = []
    for entry in entries:
        expanded.extend(entry["check_ids"])
        for prefix in entry["check_prefixes"]:
            expanded.extend(cid for cid in check_ids if cid.startswith(prefix))
    result = {"schema_version": 1, "catalog_sha256": digest, "baseline_id": "baseline", "feature_ids": selected,
              "flow_refs": merged["flow_refs"], "suite_tiers": list(source["baseline"]["suite_tiers"]),
              "suite_refs": merged["suites"], "eval_suite_refs": merged["eval_suites"],
              "eval_profiles": merged["eval_profiles"], "check_ids": _unique(expanded),
              "scenario_ids": merged["scenario_ids"], "limitations": merged["limitations"],
              **{key: source[key] for key in ("load_space", "dynamic_case_sets", "decision")}}
    semantic = {key: value for key, value in result.items() if key not in ("catalog_sha256", "limitations")}
    raw = json.dumps({"version": "benchmark-selection-v1", **semantic}, sort_keys=True, separators=(",", ":"))
    result["selection_signature"] = "sha256:" + hashlib.sha256(raw.encode()).hexdigest()
    return result

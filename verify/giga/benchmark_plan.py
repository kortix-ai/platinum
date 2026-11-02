"""Small declarative selections; execution and correctness stay in existing runners.

The native decision cohort is deliberately distinct from the short nominal
scenario presets and from the 10,752-payload discovery space. Compiling a plan
never starts a load, supplies credentials or claims a passing observation.
"""
from __future__ import annotations

import hashlib
import json
import re

import benchmark_catalog
import dynamic_cases
import loadlab_scenarios as scenarios

ORACLE_ID = "native-complete-workflow-v1"


def selection(feature_ids=()):
    import loadlab_engine as engine
    if isinstance(feature_ids, str):
        feature_ids = [feature_ids]
    if not isinstance(feature_ids, (list, tuple)) or any(not isinstance(fid, str) for fid in feature_ids):
        raise ValueError("feature selection must contain declared feature IDs")
    return benchmark_catalog.resolve(sorted(set(feature_ids)), checks=engine._load_all(), scenarios=scenarios.scenario_presets())


def profile_header(feature_ids=()):
    resolved = selection(feature_ids)
    return {key: resolved[key] for key in ("baseline_id", "feature_ids", "catalog_sha256", "selection_signature")}


def normalize_run(spec, *, target, config, workflows, has_load, planning=False):
    """Resolve one opt-in policy; planning never grants real fixture permissions."""
    runtime_pin = spec.get("expected_runtime_identity")
    if runtime_pin is not None and (not isinstance(runtime_pin, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", runtime_pin)):
        raise ValueError("expected_runtime_identity must be an actual observed runtime SHA256 signature")
    if "benchmark_profile" not in spec:
        if any(key in spec for key in ("journey_reps", "dynamic_cases", "case_sandbox_budget", "benchmark_pin_id")):
            raise ValueError("native fixture policy requires benchmark_profile")
        if runtime_pin is None:
            raise ValueError("expected_runtime_identity must be an actual observed runtime SHA256 signature")
        return {"expected_runtime_identity": runtime_pin}
    raw = spec.get("benchmark_profile")
    allowed = {"baseline_id", "feature_ids", "catalog_sha256", "selection_signature"}
    if not isinstance(raw, dict) or set(raw) - allowed or raw.get("baseline_id", "baseline") != "baseline":
        raise ValueError("benchmark_profile requires baseline and declared feature IDs")
    header = profile_header(raw.get("feature_ids", []))
    for key in ("catalog_sha256", "selection_signature"):
        if key in raw and raw[key] != header[key]:
            raise ValueError("stale or unproven benchmark " + key)
    if target != "lane" or not has_load:
        raise ValueError("native benchmark cases require independent load on the isolated lane")
    policy = benchmark_catalog.describe()["decision"]
    journey_id = policy["journey_id"]
    if journey_id not in workflows:
        raise ValueError("native benchmark profile requires workflow " + journey_id)
    repetitions = spec.get("journey_reps", {journey_id: policy["minimum_samples_per_load"]})
    if (not isinstance(repetitions, dict) or set(repetitions) != {journey_id}
            or type(repetitions[journey_id]) is not int or not 1 <= repetitions[journey_id] <= 40):
        raise ValueError("journey_reps requires W1 with an integer count in [1,40]")
    bank = dynamic_cases.metadata()
    requested = spec.get("dynamic_cases", {})
    fields = {"case_set_id", "case_set_sha256", "selection", "case_ids", "per_case_s", "cleanup_s", "request_timeout_s", "family_concurrency"}
    if not isinstance(requested, dict) or set(requested) - fields:
        raise ValueError("dynamic_cases has unknown fields")
    for key, expected in (("case_set_id", bank["id"]), ("case_set_sha256", bank["case_set_sha256"])):
        if key in requested and requested[key] != expected:
            raise ValueError("stale or unknown dynamic " + key)
    mode = requested.get("selection", "all")
    if mode not in ("all", "explicit"):
        raise ValueError("dynamic case selection must be all or explicit")
    case_policy = {"case_set_id": bank["id"], "case_set_sha256": bank["case_set_sha256"], "selection": mode}
    concurrency = requested.get("family_concurrency", bank["fixture_family_count"])
    if type(concurrency) is not int or not 1 <= concurrency <= bank["fixture_family_count"]:
        raise ValueError("family_concurrency must be an integer between one and the owned fixture group count")
    case_policy["family_concurrency"] = concurrency
    if mode == "all":
        if "case_ids" in requested:
            raise ValueError("all-case selection cannot hide an explicit subset")
    else:
        ids = requested.get("case_ids")
        known = {row["case_id"] for row in dynamic_cases.catalog()}
        if (not isinstance(ids, list) or not ids or any(not isinstance(cid, str) or cid not in known for cid in ids)
                or len(set(ids)) != len(ids)):
            raise ValueError("explicit dynamic cases must be unique executable case IDs")
        case_policy["case_ids"] = list(ids)
    for key, maximum in (("per_case_s", 1800), ("cleanup_s", 600), ("request_timeout_s", 300)):
        value = requested.get(key, bank[key])
        if type(value) is not int or not 1 <= value <= maximum:
            raise ValueError(f"{key} must be an integer in [1,{maximum}]")
        case_policy[key] = value
    budget = spec.get("case_sandbox_budget", bank["cumulative_sandbox_budget"])
    if type(budget) is not int or budget < 1 or budget > 10000:
        raise ValueError("case_sandbox_budget must be an explicit integer in [1,10000]")
    if mode == "all" and budget < bank["cumulative_sandbox_budget"]:
        raise ValueError("whole case bank requires its full declared cumulative sandbox budget")
    if not planning and runtime_pin is None:
        raise ValueError("bind expected_runtime_identity from the live runtime endpoint before starting a cohort")
    pin_id = spec.get("benchmark_pin_id")
    if pin_id is not None and (not isinstance(pin_id, str) or not re.fullmatch(r"[0-9a-f]{64}", pin_id)):
        raise ValueError("benchmark_pin_id must identify an existing immutable manifest")
    if not planning:
        meta = config.get("meta") or {}
        configured = config.get("budget_sandboxes", 40)
        if ("heavy" not in config.get("allow", ["light"]) or not isinstance(meta, dict)
                or meta.get("file_workflow_isolated") is not True):
            raise ValueError("native cases require an explicitly isolated lane with heavy checks enabled")
        if "api.platinum.dev" in str(config.get("api", "")).lower():
            raise ValueError("Production is never a native benchmark target")
        if type(configured) is not int or budget > configured:
            raise ValueError("requested case budget exceeds the configured target budget; planning grants no increase")
    return {"benchmark_profile": header, "journey_reps": dict(repetitions),
            "dynamic_cases": case_policy, "case_sandbox_budget": budget,
            **({"expected_runtime_identity": runtime_pin} if runtime_pin is not None else {}),
            **({"benchmark_pin_id": pin_id} if pin_id is not None else {})}


def instrument_sha256():
    import loadlab_engine as engine
    value = engine.instrument_fingerprint()
    if value is None:
        raise ValueError("native instrument identity is unavailable")
    return value


def journey_definition(*, instrument=None):
    """Bind the homogeneous journey to its recorded producer, not a later viewer."""
    policy = benchmark_catalog.describe()["decision"]
    instrument = instrument_sha256() if instrument is None else instrument
    if not isinstance(instrument, str) or not re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", instrument):
        raise ValueError("journey definition requires an actual producer instrument SHA256")
    instrument = instrument.removeprefix("sha256:")
    definition = {"journey_id": policy["journey_id"], "oracle_id": ORACLE_ID,
                  "instrument_sha256": instrument}
    digest = hashlib.sha256(json.dumps(definition, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"journey_id": definition["journey_id"], "oracle_id": ORACLE_ID,
            "definition_sha256": "sha256:" + digest}


def fixed_load_payloads(feature_ids=()):
    """Exactly eight credential-free plans; real starts recheck target prerequisites.

    All nominal pressure, victims and checks remain. The versioned decision
    policy extends every running window to 30 minutes, requests 20 W1 journeys
    and adds the complete owned dynamic case bank. An explicit smoke subset is
    executable, but never matches these full-cohort payloads.
    """
    import loadlab_engine as engine
    resolved = selection(feature_ids)
    policy, bank = resolved["decision"], dynamic_cases.metadata()
    header = {key: resolved[key] for key in ("baseline_id", "feature_ids", "catalog_sha256", "selection_signature")}
    payloads = {}
    for load_id in policy["required_load_ids"]:
        preset = scenarios.get_scenario(load_id)
        if preset is None:
            raise ValueError("unknown fixed load: " + load_id)
        requested = {**preset["spec"], "benchmark_profile": header,
                     "duration_s": policy["fixed_duration_s"],
                     "journey_reps": {policy["journey_id"]: policy["minimum_samples_per_load"]},
                     "case_sandbox_budget": bank["cumulative_sandbox_budget"],
                     "dynamic_cases": {"case_set_id": bank["id"], "case_set_sha256": bank["case_set_sha256"],
                                       "selection": "all", "family_concurrency": bank["fixture_family_count"], "per_case_s": bank["per_case_s"],
                                       "cleanup_s": bank["cleanup_s"], "request_timeout_s": bank["request_timeout_s"]}}
        clean, warnings = engine.validate(requested, planning=True)
        if warnings:
            raise ValueError("fixed policy was clamped: " + "; ".join(warnings))
        if any(clean.get(key) != requested[key] for key in ("benchmark_profile", "journey_reps", "dynamic_cases", "case_sandbox_budget")):
            raise ValueError("runner did not preserve the complete correctness policy")
        payloads[load_id] = clean
    return payloads


def plan(feature_ids=()):
    """Keep standalone suite/check refs separate from executable under-load specs."""
    import loadlab_variations
    resolved = selection(feature_ids)
    bank = dynamic_cases.metadata()
    return {"schema_version": 1, "selection": resolved,
            "standalone": {"suite_tiers": resolved["suite_tiers"], "suite_refs": resolved["suite_refs"],
                           "eval_suite_refs": resolved["eval_suite_refs"], "eval_profiles": resolved["eval_profiles"],
                           "check_ids": resolved["check_ids"], "flow_refs": resolved["flow_refs"]},
            "native": {"scope": "all dynamic file/execution/snapshot cases plus each fixed scenario's original victims/checks; not full feature certification",
                       "payloads": fixed_load_payloads(resolved["feature_ids"]), "case_set": bank,
                       "journey": journey_definition(),
                       "prerequisites": ["isolated native lane with heavy checks enabled", "configured per-context sandbox budget at least " + str(bank["cumulative_sandbox_budget"]),
                                         "guest Python and actual lifecycle endpoints", "complete readable CP/host runtime identity"],
                       "evidence": "defined only; no executions or passes are inferred"},
            "discovery": loadlab_variations.catalog(),
            "decision": resolved["decision"], "metric": None,
            "metric_unavailable_reason": "A plan is not a pinned, complete reference/candidate receipt pair."}

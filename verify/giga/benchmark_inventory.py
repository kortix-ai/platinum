"""Disk-only benchmark definitions and exact-cohort observations; never a run trigger.

Persisted running case banks expose execution and failures before a terminal
summary exists. Missing summaries confer no window, authority or passing credit.
"""
from __future__ import annotations

from collections import Counter
import copy
import json
import math
from pathlib import Path
import re

import benchmark_catalog
import benchmark_plan
import benchmark_receipts
import dynamic_cases
import loadlab_metrics
import loadlab_scenarios
import loadlab_variations

_CACHE = {}
_RUN = re.compile(r"ll-[A-Za-z0-9_-]{1,96}")
_MEASUREMENTS = ("executed_cases", "passed_cases", "failed_cases", "unproven_cases",
                 "executed_observations", "passed_observations")


def _read(path):
    """Cache immutable snapshots by actual disk identity, not elapsed time."""
    stat = path.stat()
    signature = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    key = str(path)
    cached = _CACHE.get(key)
    if cached is not None and cached[0] == signature:
        return copy.deepcopy(cached[1])
    with path.open() as source:
        value = json.load(source, parse_constant=lambda value: (_ for _ in ()).throw(ValueError(value)))
    if not isinstance(value, dict):
        raise ValueError("expected JSON object: " + path.name)
    if len(_CACHE) >= 128:
        _CACHE.clear()
    _CACHE[key] = (signature, value)
    return copy.deepcopy(value)


def _sets(spec, bank, summary):
    window = summary.get("running_window")
    start, end = window if isinstance(window, list) and len(window) == 2 else (None, None)
    evidence = loadlab_metrics.dynamic_case_evidence(spec, bank, start, end)
    definitions = {row["case_id"]: row for row in dynamic_cases.catalog()}
    rows = bank.get("results", [])
    if not isinstance(rows, list):
        raise ValueError("dynamic results are not an array")
    executed, passed, failed = set(), set(), set()
    duplicates = set(evidence["duplicate_case_ids"])
    for row in rows:
        if not isinstance(row, dict):
            continue
        cid = row.get("case_id")
        if not isinstance(cid, str) or cid not in definitions:
            continue
        if row.get("status") == "fail":
            failed.add(cid)
        definition = definitions[cid]
        if any(row.get(key) != definition[key] for key in ("oracle_id", "definition_sha256")):
            continue
        if row.get("executed") is True:
            executed.add(cid)
        interval = row.get("t")
        inside = (loadlab_metrics.number(start) and loadlab_metrics.number(end) and start < end
                  and isinstance(interval, (list, tuple)) and len(interval) == 2
                  and all(loadlab_metrics.number(t) for t in interval)
                  and start <= interval[0] < interval[1] <= end)
        cleanup = row.get("cleanup") or {}
        if (isinstance(cleanup, dict) and row.get("status") == "pass" and row.get("executed") is True
                and row.get("oracle_verified") is True and type(row.get("rep")) is int and row["rep"] == 0
                and inside and isinstance(row.get("evidence_sha256"), str)
                and re.fullmatch(r"sha256:[0-9a-f]{64}", row["evidence_sha256"])
                and cleanup.get("status") == "pass" and not cleanup.get("pending_operations")
                and not cleanup.get("quarantined")):
            passed.add(cid)
    passed -= failed | duplicates
    # The authoritative whole-bank helper owns qualifications. Never credit a
    # locally projected set if its accounting diverges as that helper evolves.
    if len(passed) != evidence["passed"] or not evidence["identity_matches"] or not evidence["cleanup_verified"]:
        passed.clear()
    return executed, passed, failed


def _coverage(root, catalog, definitions):
    ids = {row["case_id"] for row in definitions}
    loads = catalog["decision"]["required_load_ids"]
    coverage = {"available": True, "defined_cases": len(ids), "required_loads": len(loads),
                "required_observations": len(ids) * len(loads), "cohort_id": None, "run_ids": [],
                "scope": "Exact latest correctness-first-tail-v1 nightly manifest; unique cases require all eight canonical loads; standalone suite refs are not live execution."}
    sets = {lid: (set(), set(), set()) for lid in loads}
    try:
        store_entries = {path.name for path in root.iterdir()}
        nightly = root / "nightly"
        manifests = []
        if "nightly" in store_entries:
            for path in sorted(nightly.iterdir(), key=lambda p: p.name):
                if path.name.endswith("-manifest.json"):
                    value = _read(path)
                    if value.get("cohort_kind") == catalog["decision"]["id"]:
                        manifests.append((path, value))
        if manifests:
            path, manifest = manifests[-1]
            coverage["cohort_id"] = manifest.get("id") or path.stem
            jobs = manifest.get("jobs")
            if not isinstance(jobs, list) or any(not isinstance(job, dict) for job in jobs):
                raise ValueError("malformed benchmark manifest jobs")
            counts = Counter(job.get("preset") for job in jobs)
            run_counts = Counter(job.get("id") for job in jobs if isinstance(job.get("id"), str))
            features = (manifest.get("benchmark_profile") or {}).get("feature_ids", [])
            fixed = benchmark_plan.fixed_load_payloads(features)
            current_instrument = benchmark_plan.instrument_sha256().removeprefix("sha256:")
            for job in jobs:
                lid, rid = job.get("preset"), job.get("id")
                if lid not in sets or counts[lid] != 1 or not isinstance(rid, str) or not _RUN.fullmatch(rid):
                    continue
                coverage["run_ids"].append(rid)
                folder = root / rid
                try:
                    spec, status, bank = (_read(folder / name) for name in
                                          ("spec.json", "status.json", "dynamic-cases.json"))
                except FileNotFoundError:
                    continue  # accepted but unexecuted/incomplete is explicitly unproven
                try:
                    summary = _read(folder / "summary.json")
                except FileNotFoundError:
                    summary = {}  # a running bank is observable, not terminally qualified
                observed = _sets(spec, bank, summary)
                canonical = (spec.get("scenario_id") == lid and run_counts[rid] == 1
                             and loadlab_variations.payload_sha256(spec) == loadlab_variations.payload_sha256(fixed[lid]))
                accepted = job.get("state") in ("submitted", "done", "finished")
                pin = manifest.get("expected_runtime_identity")
                source = (summary.get("evidence") or {}).get("source") or {}
                declared = manifest.get("benchmark_source") or {}
                authority = all(isinstance(source.get(key), str)
                                and source[key].removeprefix("sha256:") == expected.removeprefix("sha256:")
                                and isinstance(declared.get(key), str)
                                and declared[key].removeprefix("sha256:") == source[key].removeprefix("sha256:")
                                for key, expected in (("catalog_sha256", catalog["catalog_sha256"]),
                                                      ("instrument_sha256", current_instrument)))
                archive = source.get("source_sha256")
                declared_archive = declared.get("source_sha256")
                authority = (authority and isinstance(archive, str) and isinstance(declared_archive, str)
                             and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", archive) is not None
                             and archive.removeprefix("sha256:") == declared_archive.removeprefix("sha256:"))
                qualified = False
                if (summary and canonical and accepted and status.get("state") == "done"
                        and isinstance(pin, str) and spec.get("expected_runtime_identity") == pin and authority):
                    checked = benchmark_receipts.engine.apply_verdict(
                        copy.deepcopy(summary), spec, status.get("state"), status.get("error"))
                    qualified = checked.get("verdict") == "PASS"
                sets[lid] = (observed[0], observed[1] if qualified else set(), observed[2])
        executed = set().union(*(row[0] for row in sets.values()))
        failed = set().union(*(row[2] for row in sets.values()))
        passed = set.intersection(*(row[1] for row in sets.values())) - failed
        coverage.update(executed_cases=len(executed), passed_cases=len(passed), failed_cases=len(failed),
                        unproven_cases=len(ids - passed - failed),
                        executed_observations=sum(len(row[0]) for row in sets.values()),
                        passed_observations=sum(len(row[1] - row[2]) for row in sets.values()))
        return coverage, (executed, passed, failed)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        coverage.update(available=False, **dict.fromkeys(_MEASUREMENTS), unavailable_reason=type(exc).__name__ + ": " + str(exc))
        return coverage, None


def inventory(root, registry):
    """Return the shared ``catalog.benchmark`` v1 object from real sources/disk.

    ``root`` is the loadlab run-store directory; ``registry`` is engine._load_all().
    This function performs no credential/config reads, network calls or execution.
    """
    root = Path(root)
    catalog = benchmark_catalog.describe()
    scenarios = loadlab_scenarios.scenario_presets()
    baseline_refs = benchmark_catalog.resolve(checks=registry, scenarios=scenarios)
    baseline = {**catalog["baseline"], "check_ids": baseline_refs["check_ids"]}
    definitions = dynamic_cases.catalog()
    coverage, measured = _coverage(root, catalog, definitions)
    features = []
    for entry in catalog["features"]:
        refs = benchmark_catalog.resolve([entry["id"]], checks=registry, scenarios=scenarios)
        ids = {row["case_id"] for row in definitions if row["feature_id"] == entry["id"]}
        observed = {"defined": len(ids), "executed": None, "passed": None, "failed": None, "unproven": None}
        if measured is not None:
            executed, passed, failed = measured
            observed.update(executed=len(ids & executed), passed=len(ids & passed), failed=len(ids & failed),
                            unproven=len(ids - passed - failed))
        limitations = list(entry["limitations"])
        limitations.append("Standalone suite/check references are definitions, not live execution or feature-wide certification.")
        if not ids:
            limitations.append("Not covered by the native dynamic case bank; zero definitions is not 100% correctness.")
        features.append({**entry, "check_ids": [cid for cid in refs["check_ids"] if cid not in baseline_refs["check_ids"]],
                         "case_definition_count": len(ids), "coverage": observed, "limitations": limitations})
    optimization = {"eligible": False, "verdict": "UNPROVEN", "metric": None,
                    "metric_name": catalog["decision"]["metric"], "reason": "No recorded pinned reference/candidate decision.", "decision_id": None}
    optimization["scope"] = "Latest recorded immutable pinned reference/candidate cohort decision, not current global readiness."
    try:
        record = benchmark_receipts.latest_decision(root)
        if record is None:
            decision_folder = root / "benchmarks" / "decisions"
            if decision_folder.exists() and any(
                    re.fullmatch(r"bd-[0-9]{20}-[0-9a-f]{8}\.json", path.name)
                    for path in decision_folder.iterdir()):
                optimization.update(verdict="INVALID", reason="Latest recorded decision is unreadable or corrupt.")
        if record is not None:
            result = record.get("result") or {}
            metric = result.get("metric")
            eligible = (result.get("status") == "PASS" and result.get("eligible") is True
                        and type(metric) in (float, int) and math.isfinite(metric) and metric > 0)
            policy_mismatch = False
            if eligible:
                pin = benchmark_receipts.load_pin(root, record.get("pin_id"))
                source = pin["manifest"]["source"]
                authority = (source.get("catalog_sha256"), source.get("instrument_sha256"), source.get("case_set_sha256"))
                current = (catalog["catalog_sha256"], benchmark_plan.instrument_sha256(), dynamic_cases.bank_sha256())
                eligible = all(isinstance(value, str) and value.removeprefix("sha256:") == expected.removeprefix("sha256:")
                               for value, expected in zip(authority, current))
                if not eligible:
                    policy_mismatch = True
                    optimization["scope"] += " Stored decision policy differs from this executable catalog/instrument; historical PASS is not re-certified."
            optimization.update(eligible=eligible, verdict="INVALID" if policy_mismatch else result.get("status", "INVALID"),
                                metric=metric if eligible else None, decision_id=record.get("id"),
                                reason="Descriptive fixed-cohort p95 objective, not a statistically certified win." if eligible else
                                ("Stored decision uses a different executable policy; historical PASS is not re-certified." if policy_mismatch else
                                 json.dumps(result.get("reasons") or ["Latest decision is not eligible."], ensure_ascii=True)))
    except (OSError, ValueError, TypeError, AttributeError, KeyError) as exc:
        optimization.update(verdict="INVALID", reason="Latest decision unavailable: " + str(exc))
    return {"schema_version": 1, "catalog_sha256": catalog["catalog_sha256"], "baseline": baseline,
            "features": features, "load_space": loadlab_variations.catalog(), "case_set": dynamic_cases.metadata(),
            "decision": catalog["decision"], "coverage": coverage, "optimization": optimization,
            "limitations": ["10,752 executable load definitions are not 10,752 recorded runs.",
                            "528 consumed-input case definitions use five oracle families, not 528 independently authored implementations.",
                            "The shared native bank belongs to the baseline; additive features do not multiply its observations.",
                            "Standalone suite/check references do not establish live execution or full feature certification.",
                            "Only the exact latest benchmark manifest is counted; old or last-green per-load runs are never substituted."]}

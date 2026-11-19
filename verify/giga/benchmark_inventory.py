"""Disk-only benchmark definitions and exact-cohort observations; never a run trigger.

Persisted running case banks expose execution and failures before a terminal
summary exists. Missing summaries confer no window, authority or passing credit.
Observer modules are part of the producer instrument fingerprint. Viewing old
receipts never changes their identities or re-certifies them under this reader.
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
import journey_inventory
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


def _cohort_cases(root, manifest, definitions):
    """Recover saved membership only; historical records never define an oracle."""
    source = manifest.get("benchmark_source")
    if source is None:
        return definitions, None
    if not isinstance(source, dict):
        raise ValueError("malformed saved case authority")
    identity = (source.get("case_set_id"), source.get("case_set_sha256"))
    if (not isinstance(identity[0], str) or not identity[0]
            or not isinstance(identity[1], str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", identity[1])):
        raise ValueError("missing saved case authority")
    if identity == (dynamic_cases.CASE_SET_ID, dynamic_cases.bank_sha256()):
        return definitions, None
    members, counts = {}, set()
    for job in manifest["jobs"]:
        rid = job.get("id")
        if not isinstance(rid, str) or not _RUN.fullmatch(rid):
            raise ValueError("historical run identity unavailable")
        spec = _read(root / rid / "spec.json")
        policies = [(spec.get("dynamic_cases") or {}), ((job.get("spec") or {}).get("dynamic_cases") or {})]
        for policy in policies:
            if ((policy.get("case_set_id"), policy.get("case_set_sha256")) != identity
                    or policy.get("selection") != "all"):
                raise ValueError("ambiguous historical case authority")
        pin_id = spec.get("benchmark_pin_id")
        if pin_id is not None:
            pin = benchmark_receipts.load_pin(root, pin_id)["manifest"]
            pinned_source = pin.get("source") or {}
            required = pin.get("required_cases")
            if ((pinned_source.get("case_set_id"), pinned_source.get("case_set_sha256")) != identity
                    or not isinstance(required, list) or not required
                    or benchmark_receipts.decision.content_sha256(required) != identity[1]):
                raise ValueError("historical pinned membership differs from saved authority")
            counts.add(len(required))
            pinned_ids = set()
            for row in required:
                cid = row.get("case_id") if isinstance(row, dict) else None
                if (not isinstance(cid, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", cid)
                        or cid in pinned_ids or set(row) != {"case_id", "oracle_id", "definition_sha256"}
                        or not isinstance(row.get("oracle_id"), str)
                        or not isinstance(row.get("definition_sha256"), str)
                        or not re.fullmatch(r"sha256:[0-9a-f]{64}", row["definition_sha256"])
                        or cid in members and members[cid] != row):
                    raise ValueError("ambiguous pinned case membership")
                pinned_ids.add(cid)
                members[cid] = row
        try:
            bank = _read(root / rid / "dynamic-cases.json")
        except FileNotFoundError:
            continue
        if (bank.get("case_set_id"), bank.get("case_set_sha256")) != identity:
            raise ValueError("historical bank differs from saved authority")
        rows, coverage = bank.get("results"), bank.get("coverage")
        if (not isinstance(rows, list) or not isinstance(coverage, dict)
                or type(coverage.get("selected", coverage.get("required"))) is not int
                or coverage.get("selected", coverage.get("required")) <= 0
                or type(coverage.get("completed")) is not int or coverage["completed"] != len(rows)):
            raise ValueError("historical selection accounting unavailable")
        counts.add(coverage.get("selected", coverage.get("required")))
        seen = set()
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("malformed historical case record")
            cid = row.get("case_id")
            if (not isinstance(cid, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", cid)
                    or cid in seen or row.get("status") not in ("pass", "fail", "error", "skip")
                    or type(row.get("executed")) is not bool
                    or type(row.get("rep")) is not int or row["rep"] != 0
                    or not isinstance(row.get("oracle_id"), str)
                    or not isinstance(row.get("definition_sha256"), str)
                    or not re.fullmatch(r"sha256:[0-9a-f]{64}", row["definition_sha256"])):
                raise ValueError("ambiguous historical case record")
            seen.add(cid)
            member = {key: row[key] for key in ("case_id", "oracle_id", "definition_sha256")}
            if cid in members and members[cid] != member:
                raise ValueError("conflicting historical case identities")
            members[cid] = member
    if len(counts) != 1 or len(members) > next(iter(counts)):
        raise ValueError("ambiguous historical membership count")
    count = next(iter(counts))
    # Sparse receipts recover IDs and saved identity references, not parameters,
    # oracle validity, family attribution, or definitions of unrecorded cases.
    membership = {"kind": "historical", "case_set_id": identity[0], "case_set_sha256": identity[1],
                  "required_cases": count, "recovered_case_ids": len(members),
                  "availability": "available" if len(members) == count else "partial",
                  "definitions_availability": "unavailable",
                  "scope": "Saved manifest/spec/bank membership only; recorded identity references are not executable definitions or verified oracles. Unrecovered IDs remain unknown."}
    return list(members.values()), membership


def _sets(spec, bank, summary, *, historical=False):
    window = summary.get("running_window")
    start, end = window if isinstance(window, list) and len(window) == 2 else (None, None)
    evidence = None if historical else loadlab_metrics.dynamic_case_evidence(spec, bank, start, end)
    definitions = {} if historical else {row["case_id"]: row for row in dynamic_cases.catalog()}
    rows = bank.get("results", [])
    if not isinstance(rows, list):
        raise ValueError("dynamic results are not an array")
    executed, passed, failed, local_passed = set(), set(), set(), set()
    duplicates = set(evidence["duplicate_case_ids"]) if evidence is not None else set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        cid = row.get("case_id")
        if not isinstance(cid, str):
            continue
        if row.get("status") == "fail":
            failed.add(cid)
        if historical:
            if row.get("executed") is True:
                executed.add(cid)
            continue
        if cid not in definitions:
            continue
        definition = definitions[cid]
        if any(row.get(key) != definition[key] for key in ("oracle_id", "definition_sha256")):
            continue
        if row.get("executed") is True:
            executed.add(cid)
        if (row.get("status") == "pass" and row.get("executed") is True and row.get("oracle_verified") is True
                and type(row.get("rep")) is int and row["rep"] == 0):
            local_passed.add(cid)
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
    local_passed -= failed | duplicates
    # The authoritative whole-bank helper owns qualifications. Never credit a
    # locally projected set if its accounting diverges as that helper evolves.
    if evidence is None or len(passed) != evidence["passed"] or not evidence["identity_matches"] or not evidence["cleanup_verified"]:
        passed.clear()
    return executed, passed, failed, local_passed


def _blocker_sets(spec, bank, *, canonical, terminal):
    """Retain diagnostic sets only from an unambiguous identity-matched ledger."""
    policy = spec.get("dynamic_cases") or {}
    if (not canonical or bank.get("case_set_id") != dynamic_cases.CASE_SET_ID
            or bank.get("case_set_sha256") != policy.get("case_set_sha256")
            or bank.get("case_set_sha256") != dynamic_cases.bank_sha256()):
        return None
    rows = bank.get("results")
    if not isinstance(rows, list):
        return None
    definitions = {row["case_id"]: row for row in dynamic_cases.catalog()}
    coverage = bank.get("coverage")
    if coverage is not None and (not isinstance(coverage, dict)
                                 or type(coverage.get("completed")) is not int
                                 or coverage["completed"] != len(rows)):
        return None
    result = {key: set() for key in ("executed", "error", "skipped", "cleanup", "prior_pass_cleanup",
                                    "prior_known", "prior_missing")}
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            return None
        cid = row.get("case_id")
        if not isinstance(cid, str) or cid not in definitions or cid in seen:
            return None
        seen.add(cid)
        if (any(row.get(key) != definitions[cid][key] for key in ("oracle_id", "definition_sha256"))
                or row.get("status") not in ("pass", "fail", "error", "skip")
                or type(row.get("executed")) is not bool
                or type(row.get("rep")) is not int or row["rep"] != 0):
            return None
        cleanup = row.get("cleanup")
        if not isinstance(cleanup, dict) or cleanup.get("status") not in ("pass", "error"):
            return None
        blocked = (row.get("failure_category") == "cleanup" or cleanup["status"] != "pass"
                   or bool(cleanup.get("pending_operations")) or bool(cleanup.get("quarantined"))
                   or bool(cleanup.get("failure_categories")))
        prior = row.get("oracle_outcome")
        if ("oracle_outcome" in row and prior not in ("pass", "fail", "error", "skip")
                or prior is not None and row["status"] != "error" and prior != row["status"]
                or prior is not None and row["status"] == "error" and prior != "error"
                   and (not blocked or prior == "fail")
                or prior == "pass" and not row["executed"]
                or type(row.get("oracle_verified")) is not bool
                or row["oracle_verified"] != (row["status"] == "pass")):
            return None
        if row["executed"]:
            result["executed"].add(cid)
        if row["status"] == "error":
            result["error"].add(cid)
        if row["status"] == "skip":
            result["skipped"].add(cid)
        if blocked:
            result["cleanup"].add(cid)
        result["prior_known" if prior is not None else "prior_missing"].add(cid)
        if prior == "pass" and blocked:
            result["prior_pass_cleanup"].add(cid)
    result["authoritative"] = (terminal and isinstance(coverage, dict)
                               and coverage.get("selected", coverage.get("required")) == len(definitions))
    return result


def _case_blockers(sources, ids):
    """Non-exclusive unique-ID diagnostics, never a partition of unproven."""
    valid = [source for source in sources if source is not None]
    complete = bool(sources) and len(valid) == len(sources) and all(source["authoritative"] for source in valid)
    availability = "available" if complete else "partial" if valid else "unavailable"
    def union(key):
        return set().union(*(source[key] for source in valid)) & ids
    known, missing = union("prior_known"), union("prior_missing")
    prior_available = ("available" if complete and known and not missing else
                       "partial" if known else "unavailable")
    return {"availability": availability,
            "error_cases": len(union("error")) if valid else None,
            "skipped_cases": len(union("skipped")) if valid else None,
            "unexecuted_cases": len(ids - union("executed")) if complete else None,
            "cleanup_blocked_cases": len(union("cleanup")) if valid else None,
            "oracle_passed_cleanup_blocked_cases": len(union("prior_pass_cleanup")) if known else None,
            "prior_oracle_availability": prior_available,
            "scope": "Unique identity-matched case IDs in the exact cohort; error, skip and explicit per-record cleanup sets overlap across loads and are not a partition of unproven. Partial counts are lower bounds; unexecuted requires authoritative terminal ledgers for every source. Prior oracle passes require explicit oracle_outcome; missing historical outcomes are unknown, never reconstructed from cleanup text."}


_FAMILIES = {
    "ranges": ("File ranges", "Exact bytes at empty, edge and end-of-file boundaries."),
    "mutations": ("File mutations", "Overwrite, append, truncate, rename and deletion against client-owned bytes."),
    "metadata": ("File metadata", "Contents, permissions, hard links and symbolic links."),
    "execution": ("Command execution", "Exit codes, separate output streams and environment isolation."),
    "snapshots": ("Snapshots and clones", "Named rollback generations and independently verified parent/clone contents."),
    "transactions": ("File publication", "Concurrent old/new visibility, rollback and byte-exact committed generations."),
    "pipeline": ("Process pipelines", "Failed jobs preserve the last good artifact; repaired jobs publish complete bytes."),
    "history": ("Checkpoint histories", "Historical selection, divergent branches and rollback without cross-branch state loss."),
}


def _case_observations(bank, observed, *, load_id, run_id, qualified, definitions, blockers=None, scope_reason=None,
                       historical=False):
    """Project bounded facts, not another qualification or raw receipt payload."""
    grouped = {}
    for record in bank.get("results", []):
        if not isinstance(record, dict):
            continue
        cid = record.get("case_id")
        if not isinstance(cid, str) or cid not in definitions:
            continue
        definition = definitions[cid]
        matched = all(record.get(key) == definition[key] for key in ("oracle_id", "definition_sha256"))
        if historical:
            matched = True  # saved identity reference, never oracle verification
        # Coverage conservatively retains known-ID failures even with a stale
        # definition. Expose that fact without copying any foreign metadata.
        if matched or cid in observed[2]:
            grouped.setdefault(cid, []).append((record, matched))
    result = {}
    for cid, records in grouped.items():
        credited = qualified and cid in observed[1]
        if cid in observed[2]:
            status, detail = "fail", "Recorded failure; no passing credit."
        elif credited:
            status, detail = "pass", "Qualified case observation in this complete load."
        elif cid in observed[3]:
            status, detail = "pass", "Local oracle pass only; this load lacks complete passing qualification."
        else:
            statuses = {record.get("status") for record, matched in records if matched and isinstance(record.get("status"), str)}
            status = "error" if "error" in statuses else "skip" if "skip" in statuses else "unproven"
            detail = "Recorded outcome does not establish a qualified pass; prior oracle outcome is unknown unless explicitly recorded."
        if historical:
            status = "fail" if cid in observed[2] else records[0][0]["status"]
            detail = "Saved historical outcome only; definition and oracle validity unavailable; no passing credit."
        if blockers is not None:
            if cid in blockers["prior_pass_cleanup"]:
                detail = "Explicit prior oracle pass; cleanup blocked passing qualification."
            elif cid in blockers["cleanup"]:
                detail = "Recorded cleanup blocked this observation; prior oracle outcome is " + (
                    "unknown." if cid in blockers["prior_missing"] else "explicitly recorded.")
        if not all(matched for _, matched in records):
            detail = "Recorded failure references a different definition; retained conservatively without foreign details."
        elif len(records) > 1:
            detail = "Duplicate case records; no passing credit."
        if scope_reason and not credited:
            detail = scope_reason + " " + detail
        times = [record["t"][1] for record, matched in records if matched
                 and isinstance(record.get("t"), (list, tuple)) and len(record["t"]) == 2
                 and all(loadlab_metrics.number(value) for value in record["t"]) and record["t"][0] < record["t"][1]]
        result[cid] = {"load_id": load_id, "run_id": run_id, "status": status,
                       "qualified": credited, "detail": detail[:240], "observed_at": max(times) if times else None}
    return result


def _case_inventory(definitions, required, coverage, sets, sources, observations):
    complete = bool(sources) and all(source is not None and source["authoritative"] for source in sources.values())
    available = coverage["available"]
    rows = []
    for definition in definitions:
        cid, family = definition["case_id"], definition.get("family")
        observed = [lid for lid in required if cid in sets[lid][0]]
        passed = [lid for lid in required if cid in sets[lid][1] and cid not in sets[lid][2]]
        failed = [lid for lid in required if cid in sets[lid][2]]
        facts = observations.get(cid, [])
        known = available and (bool(facts or observed or passed or failed) or complete)
        params = definition.get("params")
        inputs = ("; ".join(f"{key}={format(value, '04o') if key == 'mode' else value}"
                            for key, value in params.items()) if params is not None else None)
        rows.append({"id": cid, "name": _FAMILIES[family][0] + ": " + inputs if family else cid,
                     "family_id": family, "family_name": _FAMILIES[family][0] if family else None,
                     "feature_id": definition.get("feature_id"), "oracle": _FAMILIES[family][1] if family else None,
                     "inputs": inputs, "status": "FAIL" if available and failed else
                     "PASS" if available and len(passed) == len(required) else "UNPROVEN",
                     "execution": "observed" if observed else "unexecuted" if available and complete else
                     "not_recorded" if available else "unavailable",
                     "observed_loads": len(observed) if known else None,
                     "passed_loads": len(passed) if known else None,
                     "failed_loads": len(failed) if known else None,
                     "required_loads": len(required), "observations": facts})
    result = {"schema_version": 1, "availability": "available" if available and complete else
              "partial" if available or observations else "unavailable",
              "cohort_id": coverage["cohort_id"], "required_load_ids": list(required), "rows": rows,
              "scope": "Selected cohort membership, separate from current executable definitions. Status and load counts project the same exact-manifest sets as coverage. FAIL takes precedence; PASS requires every required load. Sparse observations are saved facts, not synthesized executions or validated historical oracles. Historical producer identities are never migrated or re-certified by this reader."}
    if not available:
        result["reason"] = coverage["unavailable_reason"]
    if available and coverage.get("membership"):
        result["membership"] = coverage["membership"]
        result["availability"] = "partial" if available else "unavailable"
        result["reason"] = "Historical definitions are unavailable; rows contain only recovered saved case IDs and unqualified outcomes."
    elif available and not complete:
        result["reason"] = "Complete authoritative case ledgers are not recorded for every required load; missing observations are unknown, not zero or never-run."
    return result


def _workflow_observations(spec, summary, *, load_id, run_id):
    evidence = summary.get("evidence") or {}
    workflows = evidence.get("workflows") or {}
    if not isinstance(workflows, dict):
        return {}
    result = {}
    for wid in spec.get("workflows", []):
        workflow = workflows.get(wid)
        if not isinstance(workflow, dict) or not isinstance(workflow.get("repetitions"), list):
            continue
        repetitions = []
        for index, record in enumerate(workflow["repetitions"]):
            if not isinstance(record, dict):
                repetitions.append({"index": index, "status": "unknown", "wall_ms": None, "observed_at": None})
                continue
            status, wall, interval = record.get("status"), record.get("wall_ms"), record.get("t")
            timestamp = (interval[1] if isinstance(interval, (list, tuple)) and len(interval) == 2
                         and all(loadlab_metrics.number(value) for value in interval) and interval[0] < interval[1] else None)
            repetitions.append({"index": index, "status": status if isinstance(status, str) and status in ("pass", "fail", "error", "skip") else "unknown",
                                "wall_ms": wall if loadlab_metrics.number(wall) and wall >= 0 else None, "observed_at": timestamp})
        requested = loadlab_metrics.workflow_repetitions(spec, wid)
        result[wid] = {"load_id": load_id, "run_id": run_id,
                       "requested_repetitions": requested if type(requested) is int and requested >= 0 else None,
                       "repetitions": repetitions}
    return result


def _workflow_inventory(coverage, required, observations):
    import checks_continuity
    import loadlab_engine
    rows = [{"id": wid, "name": loadlab_engine.WORKFLOW_NAMES.get(wid, wid), "kind": definition[0],
             "description": ", ".join(definition[1]) if isinstance(definition[1], list) else definition[1],
             "status": "UNPROVEN", "observations": observations.get(wid, [])}
            for wid, definition in checks_continuity.ROWS.items()]
    result = {"schema_version": 1, "availability": "partial" if observations else "unavailable",
              "cohort_id": coverage["cohort_id"], "required_load_ids": list(required), "rows": rows,
              "scope": "W1–W16 native workflow definitions and repetitions recorded in summaries from the exact selected manifest. Raw statuses/timings, including continuous window slices, are not product journey certification, qualified case passes or an optimization score."}
    if not coverage["available"]:
        result["reason"] = coverage["unavailable_reason"]
    elif not observations:
        result["reason"] = "No workflow repetition ledgers recorded for the selected cohort."
    return result


def _metrics(spec, summary):
    """Small diagnostic projections, never an optimization score or HTTP goodput."""
    evidence = summary.get("evidence") or {}
    window = summary.get("running_window")
    window = window if isinstance(window, list) and len(window) == 2 and all(loadlab_metrics.number(t) for t in window) and window[0] < window[1] else None
    requests = evidence.get("requests") or {}
    attempts, retries = requests.get("attempts") or {}, requests.get("retries") or {}
    outcomes, waits = attempts.get("outcomes") or {}, retries.get("waits") or {}
    journey_p95 = None
    source = evidence.get("source") or {}
    instrument = source.get("instrument_sha256")
    if isinstance(instrument, str) and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", instrument):
        definition = benchmark_plan.journey_definition(instrument=instrument)
        if loadlab_metrics.qualified_journeys(spec, evidence, window, definition, "client_end_to_end_verified_journey"):
            samples = evidence["workflows"][definition["journey_id"]]["repetitions"]
            if len(samples) >= 20:
                journey_p95 = sorted(row["wall_ms"] for row in samples)[math.ceil(.95 * len(samples)) - 1]
    rows = [
        ("journey_p95_ms", "Verified journey p95", journey_p95, "ms", "Complete homogeneous W1 client journey, including dispatch wait and retries.", "lower",
         "At least 20 verified, enclosed samples; diagnostic timing is not an eligible optimization score."),
        ("completed_requests_per_s", "Completed load requests", requests.get("completed_per_s"), "req/s", "Tapped load-generator logical completions, including errors; excludes untapped case/file/edge traffic and is not correctness goodput.", "context",
         requests.get("availability", "unavailable")),
        ("refused_429_attempts", "Rate-limited load attempts", outcomes.get("429"), "attempts", "Tracked load-generator HTTP429 attempts, including intermediate refusals; not all test/case refusals.", "context",
         attempts.get("availability", "unavailable")),
        ("refused_503_attempts", "Unavailable load attempts", outcomes.get("503"), "attempts", "Tracked load-generator HTTP503 attempts, including intermediate refusals; not all test/case refusals.", "context",
         attempts.get("availability", "unavailable")),
        ("retry_wait_ms", "Load retry wait work", waits.get("overlap_actual_ms"), "ms", "Completed tracked load retry waits clipped to this window, summed across calls; not wall utilization or all case waits.", "context",
         waits.get("availability", "unavailable")),
    ]
    return [{"id": key, "name": name, "value": value if window is not None and type(value) in (int, float) and math.isfinite(value) and value >= 0 else None,
             "unit": unit, "window": window, "meaning": meaning, "direction": direction, "qualification": qualification}
            for key, name, value, unit, meaning, direction, qualification in rows]


def _coverage(root, catalog, definitions):
    ids = {row["case_id"] for row in definitions}
    by_case = {row["case_id"]: row for row in definitions}
    required = catalog["decision"]["required_load_ids"]
    preset_rows = {row["id"]: row for row in loadlab_scenarios.scenario_presets()}
    scenario_rows = {row["id"]: row for row in loadlab_scenarios.scenario_catalog()["scenarios"]}
    load_rows = {lid: {"id": lid, "name": preset_rows[lid]["name"],
                       "description": scenario_rows[lid]["resource_hypothesis"], "state": "not_run", "run_id": None,
                       "executed_cases": 0, "passed_cases": 0, "failed_cases": 0, "unproven_cases": len(ids),
                       "qualified": False, "verdict": "UNPROVEN", "reason": "No recorded run for this required load.",
                       "metrics": [], "source": {}, "case_blockers": _case_blockers([None], ids)} for lid in required}
    details = {"loads": list(load_rows.values()), "failures": []}
    blocker_sources = dict.fromkeys(required)
    ambiguous = False
    membership = None
    required_count = len(ids)
    coverage = {"available": True, "defined_cases": len(ids), "required_loads": len(required),
                "required_observations": len(ids) * len(required), "cohort_id": None, "run_ids": [], "updated_at": None,
                "scope": "Exact latest correctness-first-tail-v1 nightly manifest; unique cases require all eight canonical loads; standalone suite refs are not live execution."}
    coverage.update(definitions_scope="current", current_defined_cases=len(ids))
    sets = {lid: (set(), set(), set()) for lid in required}
    case_observations, workflow_observations = {}, {}
    try:
        unique_counts_pending = False
        store_entries = {path.name for path in root.iterdir()}
        manifests = []
        if "nightly" in store_entries:
            for path in sorted((root / "nightly").iterdir(), key=lambda p: p.name):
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
            if manifest.get("benchmark_source") is not None:
                coverage.update(definitions_scope="saved_authority", defined_cases=None, required_observations=None)
            definitions, membership = _cohort_cases(root, manifest, definitions)
            ids = {row["case_id"] for row in definitions}
            by_case = {row["case_id"]: row for row in definitions}
            required_count = membership["required_cases"] if membership else len(ids)
            coverage.update(definitions_scope="historical" if membership else "current",
                            defined_cases=required_count, required_observations=required_count * len(required))
            if membership:
                coverage["membership"] = membership
                coverage["scope"] = "Exact saved eight-load manifest; historical selection count and recovered IDs only, not current executable definitions, oracle validity or qualification."
                for row in load_rows.values():
                    row.update(unproven_cases=required_count, passed_cases=None)
            counts = Counter(job.get("preset") for job in jobs)
            run_counts = Counter(job.get("id") for job in jobs if isinstance(job.get("id"), str))
            fixed = benchmark_plan.fixed_load_payloads((manifest.get("benchmark_profile") or {}).get("feature_ids", []))
            current_instrument = benchmark_plan.instrument_sha256().removeprefix("sha256:")
            ambiguous = set(counts) != set(required) or any(counts[lid] != 1 for lid in required)
            for job in jobs:
                lid, rid = job.get("preset"), job.get("id")
                if lid not in sets:
                    continue
                row = load_rows[lid]
                row.update(state=job.get("state", "unknown"), reason=str(job.get("error") or "Awaiting persisted case evidence.")[:240])
                if counts[lid] != 1:
                    row.update(state="invalid", reason="Duplicate attempts cannot replace a failed load.", run_id=None,
                               executed_cases=None, passed_cases=None, failed_cases=None, unproven_cases=None)
                if not isinstance(rid, str) or not _RUN.fullmatch(rid):
                    continue
                coverage["run_ids"].append(rid)
                folder = root / rid
                def optional(name):
                    try:
                        return _read(folder / name)
                    except FileNotFoundError:
                        return {}
                spec, status, bank, summary = (optional(name) for name in ("spec.json", "status.json", "dynamic-cases.json", "summary.json"))
                if counts[lid] == 1:
                    row.update(run_id=rid, state=status.get("state", "unknown"), verdict=summary.get("verdict", "UNPROVEN"),
                               reason=str(status.get("error") or "Full load, case, source and cleanup qualification is required.")[:240])
                if (bank and membership is None
                        and (bank.get("case_set_id"), bank.get("case_set_sha256")) !=
                        (dynamic_cases.CASE_SET_ID, dynamic_cases.bank_sha256())):
                    raise ValueError("bank identity lacks matching saved membership authority")
                observed = _sets(spec, bank, summary, historical=membership is not None)
                if not (observed[0] | observed[2]) <= ids:
                    raise ValueError("recorded case IDs are outside selected membership")
                canonical = (spec.get("scenario_id") == lid and counts[lid] == 1 and run_counts[rid] == 1
                             and loadlab_variations.payload_sha256(spec) == loadlab_variations.payload_sha256(fixed[lid]))
                blocker_sources[lid] = _blocker_sets(
                    spec, bank, canonical=canonical,
                    terminal=status.get("state") in ("done", "error", "failed", "cancelled", "aborted"))
                source = (summary.get("evidence") or {}).get("source") or {}
                declared = manifest.get("benchmark_source") or {}
                authority = all(isinstance(source.get(key), str) and isinstance(declared.get(key), str)
                                and source[key].removeprefix("sha256:") == expected.removeprefix("sha256:")
                                and declared[key].removeprefix("sha256:") == source[key].removeprefix("sha256:")
                                for key, expected in (("catalog_sha256", catalog["catalog_sha256"]), ("instrument_sha256", current_instrument)))
                archive, declared_archive = source.get("source_sha256"), declared.get("source_sha256")
                authority = (authority and isinstance(archive, str) and isinstance(declared_archive, str)
                             and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", archive) is not None
                             and archive.removeprefix("sha256:") == declared_archive.removeprefix("sha256:"))
                pin = manifest.get("expected_runtime_identity")
                qualified = False
                if (membership is None and not ambiguous and summary and canonical and job.get("state") in ("submitted", "done", "finished") and status.get("state") == "done"
                        and isinstance(pin, str) and spec.get("expected_runtime_identity") == pin and authority):
                    checked = benchmark_receipts.engine.apply_verdict(copy.deepcopy(summary), spec, status.get("state"), status.get("error"))
                    qualified = checked.get("verdict") == "PASS"
                previous = sets[lid]
                sets[lid] = (previous[0] | observed[0], previous[1] | (observed[1] if qualified else set()), previous[2] | observed[2])
                for cid, fact in _case_observations(
                        bank, observed, load_id=lid, run_id=rid, qualified=qualified, definitions=by_case,
                        blockers=blocker_sources[lid], historical=membership is not None,
                        scope_reason="Run or manifest identity differs from this required load." if not canonical else
                        "Stored producer identity is absent or differs from this observer; historical results are not re-certified."
                        if summary and not authority else None).items():
                    case_observations.setdefault(cid, []).append(fact)
                if canonical:
                    for wid, fact in _workflow_observations(spec, summary, load_id=lid, run_id=rid).items():
                        workflow_observations.setdefault(wid, []).append(fact)
                for record in bank.get("results", []):
                    if not isinstance(record, dict) or record.get("status") != "fail" or record.get("case_id") not in by_case:
                        continue
                    definition = by_case[record["case_id"]]
                    if len(details["failures"]) < 8:
                        family = definition.get("family")
                        details["failures"].append({"case_id": record["case_id"], "family": family,
                            "name": _FAMILIES[family][0] + " oracle" if family else "Saved historical failure",
                            "detail": str(record.get("detail") or "No detailed comparison was recorded.")[:240],
                            "run_id": rid, "load_id": lid})
                if counts[lid] == 1:
                    progress = status.get("dynamic_progress") or {}
                    provisional = not bank and isinstance(progress, dict) and type(progress.get("executed")) is int
                    unique_counts_pending |= provisional and progress["executed"] > 0
                    row.update(executed_cases=progress["executed"] if provisional else len(observed[0]),
                               failed_cases=progress.get("failed") if provisional else len(observed[2]),
                               passed_cases=None if membership else progress.get("oracle_pass", progress.get("passed")) if provisional else len(observed[3]),
                               unproven_cases=progress.get("unproven") if provisional else required_count - len(observed[3] | observed[2]),
                               qualified=qualified, provisional=provisional, metrics=_metrics(spec, summary) if summary else [],
                               cleanup=bank.get("cleanup"), source={key: source.get(key) for key in ("product_identity", "catalog_sha256", "instrument_sha256", "source_sha256")})
                    if provisional and type(progress.get("failed")) is int and progress["failed"] > 0 and len(details["failures"]) < 8:
                        details["failures"].append({"case_id": None, "family": None, "name": "Live oracle failures",
                            "detail": str(progress["failed"]) + " failures reported; final per-case ledger is pending.", "run_id": rid, "load_id": lid})
                    if observed[2]:
                        row["reason"] = str(len(observed[2])) + " recorded case failures; no passing qualification."
                    elif qualified:
                        row["reason"] = "Complete stored correctness and source qualification."
                for name in ("status.json", "dynamic-cases.json"):
                    file = folder / name
                    if file.exists():
                        coverage["updated_at"] = max(coverage["updated_at"] or 0, file.stat().st_mtime)
        if (manifests and ambiguous) or unique_counts_pending:
            coverage.update(available=False, **dict.fromkeys(_MEASUREMENTS),
                            unavailable_reason="Unique cohort counts await an unambiguous eight-load manifest and persisted case IDs; reported local outcomes remain visible.")
            return coverage, None, details
        executed = set().union(*(row[0] for row in sets.values()))
        failed = set().union(*(row[2] for row in sets.values()))
        passed = set.intersection(*(row[1] for row in sets.values())) - failed
        coverage.update(executed_cases=len(executed), passed_cases=len(passed), failed_cases=len(failed), unproven_cases=required_count - len(passed | failed),
                        executed_observations=sum(len(row[0]) for row in sets.values()), passed_observations=sum(len(row[1] - row[2]) for row in sets.values()))
        return coverage, (executed, passed, failed), details
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        coverage.update(available=False, **dict.fromkeys(_MEASUREMENTS), unavailable_reason=type(exc).__name__ + ": " + str(exc))
        blocker_sources = dict.fromkeys(required)
        for row in details["loads"]:
            row.update(state="unavailable", qualified=False, executed_cases=None, passed_cases=None, failed_cases=None, unproven_cases=None)
        return coverage, None, details
    finally:
        sources = [None] if ambiguous else list(blocker_sources.values())
        details["case_blockers"] = _case_blockers(sources, ids)
        details["family_case_blockers"] = {
            family: _case_blockers(sources, {row["case_id"] for row in definitions if row.get("family") == family})
            for family in _FAMILIES}
        for lid, row in load_rows.items():
            row["case_blockers"] = _case_blockers([blocker_sources[lid]], ids)
        details["case_inventory"] = _case_inventory(definitions, required, coverage, sets, blocker_sources, case_observations)
        details["workflow_inventory"] = _workflow_inventory(coverage, required, workflow_observations)


def inventory(root, registry):
    """Return the shared ``catalog.benchmark`` v1 object from real sources/disk.

    ``root`` is the loadlab run-store directory; ``registry`` is engine._load_all().
    Reads credential-free definitions and disk receipts; the static journey registry
    exporter may run locally, but no tests, platform requests or loads are started.
    """
    root = Path(root)
    catalog = benchmark_catalog.describe()
    scenarios = loadlab_scenarios.scenario_presets()
    baseline_refs = benchmark_catalog.resolve(checks=registry, scenarios=scenarios)
    baseline = {**catalog["baseline"], "check_ids": baseline_refs["check_ids"]}
    definitions = dynamic_cases.catalog()
    coverage, measured, details = _coverage(root, catalog, definitions)
    families = []
    for family, (name, description) in _FAMILIES.items():
        ids = {row["case_id"] for row in definitions if row["family"] == family}
        row = {"id": family, "name": name, "description": description, "defined": len(ids),
               "executed": None, "passed": None, "failed": None, "unproven": None,
               "case_blockers": details["family_case_blockers"][family]}
        if measured is not None and coverage["definitions_scope"] == "current":
            executed, passed, failed = measured
            row.update(executed=len(ids & executed), passed=len(ids & passed), failed=len(ids & failed), unproven=len(ids - passed - failed))
        families.append(row)
    features = []
    for entry in catalog["features"]:
        refs = benchmark_catalog.resolve([entry["id"]], checks=registry, scenarios=scenarios)
        ids = {row["case_id"] for row in definitions if row["feature_id"] == entry["id"]}
        observed = {"defined": len(ids), "executed": None, "passed": None, "failed": None, "unproven": None}
        if measured is not None and coverage["definitions_scope"] == "current":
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
            cohort_mismatch = False
            if eligible:
                candidate_ids = record.get("candidate_run_ids")
                same_cohort = (isinstance(candidate_ids, list) and len(candidate_ids) == len(catalog["decision"]["required_load_ids"])
                               and all(isinstance(rid, str) for rid in candidate_ids)
                               and len(set(candidate_ids)) == len(candidate_ids) and set(candidate_ids) == set(coverage["run_ids"]))
                cohort_mismatch = (not same_cohort or coverage.get("available") is not True
                                   or coverage.get("passed_cases") != len(definitions) or coverage.get("failed_cases") != 0)
                if cohort_mismatch:
                    eligible = False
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
            optimization.update(eligible=eligible, verdict="BLOCKED" if cohort_mismatch else "INVALID" if policy_mismatch else result.get("status", "INVALID"),
                                metric=metric if eligible else None, decision_id=record.get("id"),
                                reason="Descriptive fixed-cohort p95 objective, not a statistically certified win." if eligible else
                                ("The latest native cohort is not the same fully qualified eight-load candidate; an older stored score cannot clear its failures or missing evidence." if cohort_mismatch else
                                 "Stored decision uses a different executable policy; historical PASS is not re-certified." if policy_mismatch else
                                 json.dumps(result.get("reasons") or ["Latest decision is not eligible."], ensure_ascii=True)))
    except (OSError, ValueError, TypeError, AttributeError, KeyError) as exc:
        optimization.update(verdict="INVALID", reason="Latest decision unavailable: " + str(exc))
    return {"schema_version": 1, "catalog_sha256": catalog["catalog_sha256"], "baseline": baseline,
            "features": features, "case_families": families, "loads": details["loads"], "failures": details["failures"],
            "load_space": loadlab_variations.catalog(), "case_set": dynamic_cases.metadata(),
            "decision": catalog["decision"], "coverage": coverage, "optimization": optimization,
            "case_blockers": details["case_blockers"],
            "case_inventory": details["case_inventory"], "workflow_inventory": details["workflow_inventory"],
            "journey_inventory": journey_inventory.inventory(Path(__file__).resolve().parents[2]),
            "limitations": ["10,752 executable load definitions are not 10,752 recorded runs.",
                            "Consumed-input definitions share oracle implementations; definitions are not executions or independently authored tests.",
                            "The shared native bank belongs to the baseline; additive features do not multiply its observations.",
                            "Standalone suite/check references do not establish live execution or full feature certification.",
                            "Observer modules participate in instrument identity; historical producer identities are unchanged and never re-certified against this reader.",
                            "Only the exact latest benchmark manifest is counted; old or last-green per-load runs are never substituted."]}

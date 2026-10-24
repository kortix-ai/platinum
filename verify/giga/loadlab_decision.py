"""Pinned correctness-first-tail-v1 decisions over actual, append-only receipts.

This is not an execution authenticator: the caller must obtain the manifest hash
and the reference receipt from a trusted source, independently of the candidate.
It never converts legacy rows, HTTP success or generated definitions into proof.

Manifest v1: decision_id, load_space_id, feature_ids (sorted additive IDs; [] is
baseline), source {source_sha256, catalog_sha256, instrument_sha256, case_set_id,
case_set_sha256}, loads [{load_id,payload,payload_sha256}], required_cases
[{case_id,oracle_id,definition_sha256}], repeats (zero-based repetitions),
minimum_samples_per_load >=20, journey
{journey_id, oracle_id, definition_sha256}, arms {reference: {product_identity,
receipt_sha256}, candidate: {product_identity}}. All are covered by the external
manifest_sha256 pin. Product identities are loadlab_identity snapshot signatures,
not arbitrary control-plane version labels. They must be observed stable within
each arm, not equal across intentionally different arms. Proof scope is configured
endpoint snapshots before/after measurement, never continuous/fleet attestation.

The current on-disk catalog, full dynamic bank and benchmark_plan compiler are
authoritative even if a smaller/easier document has its own trusted hash. Every
catalog fixed load and every real case tuple is mandatory; payloads must match
the compiled baseline+feature policy, never caller-selected weaker pressure.

Receipt v1: decision_id, arm, source, load_space_id, feature_ids, loads. Each load records
load_id, payload, payload_sha256, product_identity_proof {before,after} using real
loadlab_identity.observe snapshots, product_verdict='PASS', window [start,end],
cleanup {verified:true,leaked:0,unverified:[]}, load_evidence
{executed:true,verified:true,evidence_sha256,running_window:[start,end]}, cases and
samples. window must equal the verified native running_window; its duration must
match compiled duration within one bounded second of scheduling/clock tolerance.
Cases: case_id, rep, oracle_id, definition_sha256, status, executed,
oracle_verified, evidence_sha256, t [start,end]. Samples use the same actual
oracle proof fields, but journey_id and sample_id instead of case_id/rep, plus
scope=JOURNEY_SCOPE, includes_retries_and_waits=true and wall_ms. Sample t is the
client end-to-end wall interval in seconds, including retries/waits. It must lie
inside the actual fixed-load window and agree with wall_ms. Samples are one
pinned journey, never pooled operations, request-attempt latencies or own idle C0.

Reference receipt_sha256 hashes the complete canonical receipt, not a subset.
The receipt does not contain its manifest hash, avoiding a circular reference.
"""
from __future__ import annotations

import hashlib
import json
import math
import re

import loadlab_variations as variations
import loadlab_identity as identity_evidence


DECISION_ID = "correctness-first-tail-v1"
JOURNEY_SCOPE = "client_end_to_end_verified_journey"
MINIMUM_CASES = 500
MINIMUM_SAMPLES = 20
_SOURCE_HASHES = ("source_sha256", "catalog_sha256", "instrument_sha256", "case_set_sha256")


def content_sha256(value):
    """Canonical JSON content digest; no stringification or nonfinite fallback."""
    def json_value(item):
        if item is None or isinstance(item, (str, bool, int)):
            return
        if isinstance(item, float) and math.isfinite(item):
            return
        if isinstance(item, list):
            for child in item:
                json_value(child)
            return
        if isinstance(item, dict) and all(isinstance(key, str) for key in item):
            for child in item.values():
                json_value(child)
            return
        raise ValueError("evidence must contain only finite JSON values")

    json_value(value)
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def _hash(value):
    return isinstance(value, str) and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", value) is not None


def _same_hash(left, right):
    return _hash(left) and _hash(right) and left.removeprefix("sha256:") == right.removeprefix("sha256:")


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and value.strip().lower() not in ("unknown", "unavailable", "none")


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _integer(value, minimum=0):
    return not isinstance(value, bool) and isinstance(value, int) and value >= minimum


def _interval(value, window=None):
    return (isinstance(value, list) and len(value) == 2 and all(_number(v) for v in value)
            and value[0] < value[1] and (window is None or window[0] <= value[0] < value[1] <= window[1]))


def _p95(values):
    # Pinned nearest-rank definition, computed from raw verified journey samples.
    return sorted(values)[math.ceil(0.95 * len(values)) - 1]


def _failures(receipt, arm, add):
    """Retain failures even when another part of the receipt is malformed."""
    failed = False
    if not isinstance(receipt, dict):
        return failed
    rows = [(receipt, "receipt", None)]
    loads = receipt.get("loads")
    for load in loads if isinstance(loads, list) else []:
        if not isinstance(load, dict):
            continue
        load_id = load.get("load_id")
        rows.append((load, "load", load_id))
        if str(load.get("product_verdict", "")).upper() == "FAIL":
            failed = True
            add("product_correctness_failure", "selected native checks/workflows retain an overall product FAIL",
                arm=arm, load_id=load_id)
        evidence = load.get("load_evidence")
        if isinstance(evidence, dict):
            rows.append((evidence, "load_evidence", load_id))
        for key in ("cases", "samples"):
            entries = load.get(key)
            if isinstance(entries, list):
                rows.extend((row, key, load_id) for row in entries if isinstance(row, dict))
    for row, scope, load_id in rows:
        if str(row.get("status", "")).lower() == "fail":
            failed = True
            add("demonstrated_failure", "an actual receipt retains a failure; retries cannot erase it",
                arm=arm, load_id=load_id, scope=scope, case_id=row.get("case_id"), rep=row.get("rep"))
    return failed


def evaluate(manifest, reference, candidate, *, manifest_sha256):
    """Return PASS/FAIL/INVALID, null-gated metric, reasons and observed coverage.

    PASS means eligible for this descriptive objective only. It is never a
    statistical WIN; paired calibration and independent replication are separate.
    The externally trusted manifest hash is required, not inferred from receipts.
    """
    reasons = []
    coverage = {"planned_loads": 0, "required_cases_per_load": 0, "repeats": 0,
                "expected_cases_per_arm": 0, "arms": {}}
    tails = {"reference": {}, "candidate": {}}

    def add(code, detail, **identity):
        reasons.append({"code": code, "detail": detail, **{k: v for k, v in identity.items() if v is not None}})

    failed = _failures(reference, "reference", add) | _failures(candidate, "candidate", add)
    manifest_reason_start = len(reasons)

    def result():
        status = "FAIL" if failed else "INVALID" if reasons else "PASS"
        ratios = {}
        if status == "PASS":
            for load_id in tails["reference"]:
                ratio = tails["candidate"][load_id] / tails["reference"][load_id]
                if not _number(ratio) or ratio <= 0:
                    add("invalid_ratio", "p95 ratio is nonfinite or nonpositive", load_id=load_id)
                else:
                    ratios[load_id] = ratio
            if reasons or not ratios:
                status = "INVALID"
        eligible = status == "PASS"
        return {"decision_id": DECISION_ID, "schema_version": 1, "status": status,
                "manifest_sha256": manifest_sha256 if _hash(manifest_sha256) else None,
                "eligible": eligible, "metric": max(ratios.values()) if eligible else None,
                "metric_name": "worst_verified_journey_p95_ratio", "lower_is_better": True,
                "ratios_by_load": ratios if eligible else {}, "p95_ms_by_arm": tails,
                "tail_definition": "nearest-rank p95 of raw same-journey verified client wall samples",
                "coverage": coverage, "reasons": reasons,
                "runtime_identity_scope": "before/after configured endpoint snapshots; not continuous or fleet-wide attestation",
                "statistical_performance_win": False, "causal_performance_win": False,
                "calibration_replication": "separate; not established by this scalar"}

    if not isinstance(manifest, dict):
        add("malformed_manifest", "trusted manifest must be an object")
        return result()
    try:
        digest = content_sha256(manifest)
    except (ValueError, TypeError, OverflowError, RecursionError):
        digest = None
    if not _same_hash(digest, manifest_sha256):
        add("manifest_pin_mismatch", "manifest does not match the externally trusted content hash")
    if manifest.get("schema_version") != 1 or isinstance(manifest.get("schema_version"), bool) or manifest.get("decision_id") != DECISION_ID:
        add("manifest_version", "unsupported decision or manifest schema")
    if manifest.get("load_space_id") != variations.LOAD_SPACE_ID:
        add("unknown_load_space", "manifest must name load-variations-v1")
    source = manifest.get("source")
    if (not isinstance(source, dict) or any(not _hash(source.get(key)) for key in _SOURCE_HASHES)
            or source.get("case_set_id") != "underload-500-v1"):
        add("manifest_source", "source/catalog/instrument/full case-set identities must all be pinned")
    # Authority is local executable policy, not whichever easier cohort a pinned
    # document happens to describe. Imports stay lazy to avoid the engine cycle.
    try:
        import benchmark_catalog
        import dynamic_cases
        import benchmark_plan

        catalog = benchmark_catalog.describe()
        bank_rows = dynamic_cases.catalog()
        bank_sha256 = dynamic_cases.bank_sha256()
        expected_journey = benchmark_plan.journey_definition()
        expected_instrument = benchmark_plan.instrument_sha256()
    except (ImportError, OSError, ValueError, TypeError, KeyError):
        add("policy_authority_unavailable", "authoritative catalog, case bank and compiled journey policy are required")
        return result()
    feature_ids = manifest.get("feature_ids")
    known_features = {entry["id"] for entry in catalog["features"]}
    valid_features = (isinstance(feature_ids, list)
                      and all(isinstance(fid, str) and fid in known_features for fid in feature_ids)
                      and feature_ids == sorted(set(feature_ids)))
    if not valid_features:
        add("manifest_feature_profile", "feature_ids must be a canonical unique list of declared additive features; baseline is []")
    if not isinstance(source, dict) or not _same_hash(source.get("catalog_sha256"), catalog["catalog_sha256"]):
        add("catalog_authority_mismatch", "catalog pin must match the authoritative local benchmark catalog")
    if not isinstance(source, dict) or not _same_hash(source.get("instrument_sha256"), expected_instrument):
        add("instrument_authority_mismatch", "instrument pin must match the actual executable native instrument")
    bank = {row["case_id"]: (row["oracle_id"], row["definition_sha256"].removeprefix("sha256:"))
            for row in bank_rows}
    if (not isinstance(source, dict) or source.get("case_set_id") != dynamic_cases.CASE_SET_ID
            or not _same_hash(source.get("case_set_sha256"), bank_sha256)):
        add("case_bank_authority_mismatch", "case-set pin must match the complete executable dynamic case bank")
    compiled = {}
    if valid_features:
        try:
            compiled = benchmark_plan.fixed_load_payloads(feature_ids=feature_ids)
        except (ImportError, OSError, ValueError, TypeError, KeyError):
            add("fixed_policy_unavailable", "the canonical selected fixed-load profile could not be compiled")
    required = manifest.get("required_cases")
    cases = {}
    case_definitions = set()
    if not isinstance(required, list) or len(required) < MINIMUM_CASES:
        add("manifest_case_cohort", f"at least {MINIMUM_CASES} fixed case definitions are required")
    else:
        for row in required:
            if (not isinstance(row, dict) or not _text(row.get("case_id")) or not _text(row.get("oracle_id"))
                    or not _hash(row.get("definition_sha256"))):
                add("manifest_case_definition", "each required case must pin its identity, oracle and consumed definition")
                continue
            if row["case_id"] in cases:
                add("manifest_duplicate_case", "required case IDs must be unique", case_id=row["case_id"])
            definition = row["definition_sha256"].removeprefix("sha256:")
            if definition in case_definitions:
                add("manifest_aliased_case", "renamed copies of one consumed case definition cannot inflate the cohort",
                    case_id=row["case_id"])
            case_definitions.add(definition)
            cases[row["case_id"]] = row
    declared_bank = {cid: (row["oracle_id"], row["definition_sha256"].removeprefix("sha256:"))
                     for cid, row in cases.items()}
    if declared_bank != bank or not isinstance(required, list) or len(required) != len(bank):
        add("case_cohort_authority_mismatch", "required cases must be exactly every executable bank case/oracle/definition tuple")
    repeats = manifest.get("repeats")
    if not _integer(repeats, 1):
        add("manifest_repeats", "a positive integer repetition count is required")
    minimum = manifest.get("minimum_samples_per_load")
    sample_floor = max(MINIMUM_SAMPLES, catalog["decision"]["minimum_samples_per_load"])
    if not _integer(minimum, sample_floor):
        add("manifest_sample_floor", f"at least {sample_floor} samples per load are required by the fixed policy")
    journey = manifest.get("journey")
    if (not isinstance(journey, dict) or not _text(journey.get("journey_id"))
            or not _text(journey.get("oracle_id")) or not _hash(journey.get("definition_sha256"))):
        add("manifest_journey", "one fixed end-to-end journey and its oracle/definition are required")
    if (not isinstance(journey, dict) or journey.get("journey_id") != expected_journey["journey_id"]
            or journey.get("oracle_id") != expected_journey["oracle_id"]
            or not _same_hash(journey.get("definition_sha256"), expected_journey["definition_sha256"])):
        add("journey_authority_mismatch", "journey identity/oracle/definition must match the authoritative native workflow instrument")
    arms = manifest.get("arms")
    if not isinstance(arms, dict) or set(arms) != {"reference", "candidate"}:
        add("manifest_arms", "separate reference and candidate arm pins are required")
    else:
        for arm in ("reference", "candidate"):
            pin = arms[arm]
            if not isinstance(pin, dict) or not _hash(pin.get("product_identity")):
                add("manifest_product_identity", "each arm needs a pinned observed runtime identity signature", arm=arm)
        if not isinstance(arms["reference"], dict) or not _hash(arms["reference"].get("receipt_sha256")):
            add("manifest_reference_pin", "the complete reference receipt hash must be pinned")
    load_rows = manifest.get("loads")
    loads = {}
    load_definitions = set()
    if not isinstance(load_rows, list) or not load_rows:
        add("manifest_load_cohort", "a nonempty fixed load cohort is required")
    else:
        for row in load_rows:
            if not isinstance(row, dict) or not _text(row.get("load_id")):
                add("manifest_load_definition", "each fixed load needs an ID and normalized payload hash")
                continue
            load_id = row["load_id"]
            if load_id in loads:
                add("manifest_duplicate_load", "fixed load IDs must be unique", load_id=load_id)
            try:
                digest = variations.payload_sha256(row.get("payload"))
            except (ValueError, TypeError, KeyError, OverflowError):
                digest = None
            if not _same_hash(digest, row.get("payload_sha256")):
                add("manifest_payload_hash", "fixed load payload is missing, malformed or hash-mismatched", load_id=load_id)
            expected = compiled.get(load_id)
            if expected is None or not _same_hash(digest, variations.payload_sha256(expected)):
                add("fixed_payload_policy_mismatch", "load payload must equal the server-compiled canonical fixed policy", load_id=load_id)
            if digest is not None:
                if digest in load_definitions:
                    add("manifest_aliased_load", "renamed executable payloads cannot inflate the fixed cohort", load_id=load_id)
                load_definitions.add(digest)
            loads[load_id] = row
    fixed_ids = catalog["decision"]["required_load_ids"]
    if set(loads) != set(fixed_ids) or len(loads) != len(fixed_ids):
        add("load_cohort_authority_mismatch", "every authoritative catalog decision load is required; no subset or replacement")
    if valid_features and (set(compiled) != set(fixed_ids) or len(compiled) != len(fixed_ids)):
        add("fixed_policy_unavailable", "compiled policy must define exactly the authoritative fixed load cohort")
    coverage.update(planned_loads=len(loads), required_cases_per_load=len(cases),
                    repeats=repeats if _integer(repeats, 1) else 0,
                    expected_cases_per_arm=len(loads) * len(cases) * (repeats if _integer(repeats, 1) else 0))
    if len(reasons) > manifest_reason_start:
        return result()

    for arm, receipt in (("reference", reference), ("candidate", candidate)):
        arm_coverage = coverage["arms"][arm] = {"observed_loads": 0, "valid_case_passes": 0,
                                                "expected_cases": coverage["expected_cases_per_arm"], "loads": {}}
        if not isinstance(receipt, dict):
            add("malformed_receipt", "actual receipt must be an object", arm=arm)
            continue
        if (receipt.get("schema_version") != 1 or isinstance(receipt.get("schema_version"), bool)
                or receipt.get("decision_id") != DECISION_ID or receipt.get("arm") != arm):
            add("receipt_identity", "receipt schema, decision and arm identity must match", arm=arm)
        if receipt.get("feature_ids") != feature_ids:
            add("feature_profile_mismatch", "both arms must use the exact canonical manifest feature profile", arm=arm)
        if "status" in receipt and receipt["status"] != "pass":
            add("receipt_outcome_unproven", "declared receipt outcome is not PASS", arm=arm)
        observed_source = receipt.get("source")
        if (not isinstance(observed_source, dict) or observed_source.get("case_set_id") != source["case_set_id"]
                or any(not _same_hash(observed_source.get(key), source[key]) for key in _SOURCE_HASHES)
                or receipt.get("load_space_id") != manifest["load_space_id"]):
            add("source_mismatch", "observed source/catalog/instrument/case-set identity does not match the pin", arm=arm)
        try:
            digest = content_sha256(receipt)
        except (ValueError, TypeError, OverflowError, RecursionError):
            digest = None
            add("malformed_receipt", "receipt contains nonfinite or non-JSON evidence", arm=arm)
        if arm == "reference" and not _same_hash(digest, arms[arm]["receipt_sha256"]):
            add("reference_receipt_mismatch", "reference is not the exact pinned receipt", arm=arm)
        rows = receipt.get("loads")
        if not isinstance(rows, list):
            add("malformed_loads", "receipt loads must be an append-only list", arm=arm)
            rows = []
        seen_loads = set()
        arm_valid_cases = set()
        for load in rows:
            if not isinstance(load, dict) or not isinstance(load.get("load_id"), str):
                add("malformed_load", "actual load record is malformed", arm=arm)
                continue
            load_id = load["load_id"]
            if load_id not in loads:
                add("unknown_load", "load is outside the fixed cohort", arm=arm, load_id=load_id)
                continue
            if load_id in seen_loads:
                add("duplicate_load", "duplicate/retried load records cannot replace earlier evidence", arm=arm, load_id=load_id)
            seen_loads.add(load_id)
            fixed = loads[load_id]
            identity = {"arm": arm, "load_id": load_id}
            before = len(reasons)
            if "status" in load and load["status"] != "pass":
                add("load_outcome_unproven", "declared load outcome is not PASS", **identity)
            try:
                digest = variations.payload_sha256(load.get("payload"))
            except (ValueError, TypeError, KeyError, OverflowError):
                digest = None
            if (not _same_hash(digest, fixed["payload_sha256"])
                    or not _same_hash(load.get("payload_sha256"), fixed["payload_sha256"])):
                add("load_payload_mismatch", "observed executable payload does not match the fixed load", **identity)
            if load.get("product_verdict") != "PASS":
                add("product_verdict_unproven", "all selected native checks/workflows must have an overall product PASS", **identity)
            cleanup = load.get("cleanup")
            if (not isinstance(cleanup, dict) or cleanup.get("verified") is not True
                    or type(cleanup.get("leaked")) is not int or cleanup["leaked"] != 0
                    or cleanup.get("unverified") != [] or cleanup.get("left")
                    or cleanup.get("error") or cleanup.get("errors")
                    or ("status" in cleanup and cleanup["status"] != "pass")):
                add("cleanup_unproven", "owned-resource cleanup must be explicitly verified with no leaks or uncertainty", **identity)
            window = load.get("window")
            native_window = (load.get("load_evidence") or {}).get("running_window") if isinstance(load.get("load_evidence"), dict) else None
            if (not _interval(window) or window != native_window or not _interval(native_window)
                    or abs(window[1] - window[0] - fixed["payload"]["duration_s"]) > 1.0):
                add("load_window_unproven", "receipt window must equal the verified native window and fixed duration within one second", **identity)
                window = None
            proof = load.get("product_identity_proof")
            signature, identity_reason = None, "missing_runtime_identity"
            if isinstance(proof, dict) and window is not None:
                before_snapshot = proof.get("before")
                cp_version = before_snapshot.get("control_plane_version") if isinstance(before_snapshot, dict) else None
                try:
                    signature, identity_reason = identity_evidence.bound_signature(
                        {"product_observation": proof, "product_identity": cp_version}, window[0], window[1])
                except (ValueError, TypeError, KeyError, OverflowError):
                    identity_reason = "malformed_runtime_identity"
            if not _same_hash(signature, arms[arm]["product_identity"]):
                add("product_identity_mismatch", identity_reason or "observed runtime signature does not match pinned arm", **identity)
            evidence = load.get("load_evidence")
            if (not isinstance(evidence, dict) or evidence.get("executed") is not True
                    or evidence.get("verified") is not True or not _hash(evidence.get("evidence_sha256"))):
                add("load_execution_unproven", "actual fixed load execution evidence is required", **identity)
            if isinstance(evidence, dict) and "status" in evidence and evidence["status"] != "pass":
                add("load_execution_unproven", "declared load execution outcome is not PASS", **identity)
            load_valid = before == len(reasons)
            observed = load.get("cases")
            if not isinstance(observed, list):
                add("malformed_cases", "actual case observations must be an append-only list", **identity)
                observed = []
            seen_cases, valid_cases = set(), set()
            for row in observed:
                if not isinstance(row, dict):
                    add("malformed_case", "actual case observation must be an object", **identity)
                    continue
                cid, rep = row.get("case_id"), row.get("rep")
                if not isinstance(cid, str) or cid not in cases or not _integer(rep) or rep >= repeats:
                    add("unknown_case_identity", "case or repetition is outside the fixed cohort", **identity)
                    continue
                key = (cid, rep)
                if key in seen_cases:
                    add("duplicate_case", "duplicate/retried cases never overwrite previous observations", case_id=cid, rep=rep, **identity)
                seen_cases.add(key)
                pinned = cases[cid]
                valid = (row.get("status") == "pass" and row.get("executed") is True
                         and row.get("oracle_verified") is True and row.get("oracle_id") == pinned["oracle_id"]
                         and _same_hash(row.get("definition_sha256"), pinned["definition_sha256"])
                         and _hash(row.get("evidence_sha256")) and window is not None and _interval(row.get("t"), window))
                if not valid:
                    add("case_unproven", "case must be an actual oracle-verified PASS with matching definition and running-window evidence",
                        case_id=cid, rep=rep, **identity)
                else:
                    valid_cases.add(key)
            expected = len(cases) * repeats
            missing = expected - len(seen_cases)
            if missing:
                add("missing_cases", f"{missing} required (case,rep) observations are absent", **identity)
            samples = load.get("samples")
            if not isinstance(samples, list):
                add("malformed_samples", "raw verified journey samples are required", **identity)
                samples = []
            sample_ids, sample_intervals, values = set(), set(), []
            for row in samples:
                if not isinstance(row, dict):
                    add("malformed_sample", "journey sample must be an object", **identity)
                    continue
                sample_id, wall = row.get("sample_id"), row.get("wall_ms")
                interval = row.get("t")
                valid = (_text(sample_id) and sample_id not in sample_ids and row.get("status") == "pass"
                         and row.get("executed") is True and row.get("oracle_verified") is True
                         and row.get("journey_id") == journey["journey_id"] and row.get("oracle_id") == journey["oracle_id"]
                         and _same_hash(row.get("definition_sha256"), journey["definition_sha256"])
                         and _hash(row.get("evidence_sha256")) and row.get("scope") == JOURNEY_SCOPE
                         and row.get("includes_retries_and_waits") is True and _number(wall) and wall > 0
                         and window is not None and _interval(interval, window)
                         and tuple(interval) not in sample_intervals
                         and math.isclose((interval[1] - interval[0]) * 1000, wall, rel_tol=1e-6, abs_tol=0.001))
                if _text(sample_id):
                    sample_ids.add(sample_id)
                if not valid:
                    add("journey_sample_unproven", "sample is duplicate, sparse/invalid, unverified or not the pinned client journey", **identity)
                else:
                    values.append(wall)
                    sample_intervals.add(tuple(interval))
            if len(values) < minimum:
                add("insufficient_journey_samples", f"{len(values)}/{minimum} required verified journey samples", **identity)
            elif load_valid:
                tails[arm][load_id] = _p95(values)
            counts = {"expected_cases": expected, "observed_case_records": len(observed),
                      "observed_case_keys": len(seen_cases), "valid_case_passes": len(valid_cases),
                      "missing_cases": missing, "observed_samples": len(samples), "verified_journey_samples": len(values)}
            # Preserve per-record observations, but retries cannot inflate unique cohort coverage.
            arm_coverage["loads"].setdefault(load_id, []).append(counts)
            arm_valid_cases.update((load_id, cid, rep) for cid, rep in valid_cases)
        arm_coverage["observed_loads"] = len(seen_loads)
        arm_coverage["valid_case_passes"] = len(arm_valid_cases)
        for load_id in loads.keys() - seen_loads:
            add("missing_load", "required fixed load has no actual receipt; no renormalization", arm=arm, load_id=load_id)
    return result()

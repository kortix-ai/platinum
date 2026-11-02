"""Build immutable decisions from actual saved runs, never caller-authored outcomes."""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path
import re
import time
import uuid

import benchmark_catalog
import benchmark_plan
import dynamic_cases
import loadlab_decision as decision
import loadlab_engine as engine
import loadlab_identity as identity
import loadlab_variations as variations

_RUN = re.compile(r"ll-[A-Za-z0-9_-]{1,96}")
_HASH = re.compile(r"(?:sha256:)?[0-9a-f]{64}")
_SOURCE = ("source_sha256", "catalog_sha256", "instrument_sha256", "case_set_id", "case_set_sha256")


def read_json(path):
    try:
        with open(path) as source:
            return json.load(source)
    except (OSError, ValueError):
        return None


def _hash(value):
    return isinstance(value, str) and _HASH.fullmatch(value) is not None


def _same_hash(left, right):
    return _hash(left) and _hash(right) and left.removeprefix("sha256:") == right.removeprefix("sha256:")


def _ids(run_ids):
    if (not isinstance(run_ids, list) or len(run_ids) != 8
            or any(not isinstance(rid, str) or not _RUN.fullmatch(rid) for rid in run_ids)
            or len(set(run_ids)) != len(run_ids)):
        raise ValueError("exactly eight unique stored run IDs are required")
    return run_ids


def _cleanup(summary, bank):
    """Qualify every recorded sweep and final ownership report without empty defaults."""
    recorded = [(key, summary[key]) for key in ("cleanup", "after_exit") if key in summary]
    sweeps = [sweep for _, sweep in recorded if isinstance(sweep, dict)]
    errors = [key + ": recorded cleanup proof is malformed" for key, sweep in recorded if not isinstance(sweep, dict)]
    owned = bank.get("cleanup") if isinstance(bank, dict) else None
    values = [s.get("leaked") for s in sweeps]
    if isinstance(owned, dict):
        values.extend((owned.get("remaining_sandboxes"), owned.get("remaining_snapshots")))
    complete = bool(sweeps) and isinstance(owned, dict) and owned.get("status") == "pass"
    complete = complete and all(type(value) is int and value == 0 for value in values)
    unverified, left = [], []
    for key, sweep in recorded:
        if not isinstance(sweep, dict):
            continue
        for field, output in (("unverified", unverified), ("left", left)):
            value = sweep.get(field)
            if isinstance(value, list):
                output.extend(value)
            else:
                errors.append(key + ": " + field + " cleanup inventory unavailable")
        if sweep.get("error"):
            errors.append(sweep["error"])
    if not isinstance(owned, dict):
        errors.append("dynamic final cleanup proof unavailable")
    else:
        for field, output in (("failure_categories", errors), ("pending_operations", unverified)):
            value = owned.get(field)
            if isinstance(value, list):
                output.extend(value)
            else:
                errors.append("dynamic final " + field + " cleanup proof unavailable")
        if owned.get("quarantined") is not False:
            errors.append("dynamic fixture quarantine state is not explicitly clear")
    # Max is a known residue lower bound, not a sum double-counting the same VM.
    known = [value for value in values if type(value) is int and value >= 0]
    leaked = max(known) if known and max(known) else 0 if complete else None
    return {"verified": bool(complete and not errors and not unverified and not left), "leaked": leaked,
            "unverified": unverified, "left": left,
            "errors": errors, "scope": "all recorded sandbox sweeps plus final dynamic sandbox/snapshot ownership proof; positive residue is a lower bound"}


def demonstrated_failure(value):
    """Retain observed failures even when auxiliary metadata cannot be exported."""
    if not isinstance(value, dict):
        return False
    if (str(value.get("status", "")).lower() == "fail"
            or any(str(value.get(key, "")).upper() == "FAIL" for key in ("verdict", "product_verdict"))
            or (isinstance(value.get("grades"), dict) and "✗" in value["grades"].values())):
        return True
    # Only the final bank ownership report is a residue authority. Per-case
    # cleanup legitimately retains reusable family guests until the bank closes.
    cleanup = value.get("cleanup")
    if (value.get("case_set_id") == dynamic_cases.CASE_SET_ID and isinstance(cleanup, dict)
            and any(type(cleanup.get(key)) is int and cleanup[key] > 0
                    for key in ("remaining_sandboxes", "remaining_snapshots"))):
        return True
    checks = value.get("checks")
    if isinstance(checks, dict) and any(isinstance(row, dict) and type(row.get("fail")) is int and row["fail"] > 0 for row in checks.values()):
        return True
    return any(demonstrated_failure(row) for key in ("loads", "cases", "samples", "results")
               for row in (value.get(key) if isinstance(value.get(key), list) else []))


def export_runs(root, run_ids, arm, feature_ids=()):
    """Project observed artifacts; malformed metadata never erases known failure."""
    if arm not in ("reference", "candidate"):
        raise ValueError("unknown decision arm")
    run_ids = _ids(run_ids)
    selected = benchmark_plan.selection(feature_ids)["feature_ids"]
    loads, sources, signatures, created, submission_pins, issues, verdicts = [], [], [], [], [], [], []
    for rid in run_ids:
        folder = Path(root) / rid
        spec, status, saved, bank = (read_json(folder / name) for name in
                                   ("spec.json", "status.json", "summary.json", "dynamic-cases.json"))
        known_failure = demonstrated_failure(saved) or demonstrated_failure(bank)
        try:
            if not isinstance(spec, dict) or not isinstance(status, dict):
                raise ValueError("stored spec/status unavailable")
            summary = engine.apply_verdict(copy.deepcopy(saved) if isinstance(saved, dict) else {"partial": True},
                                           spec, status.get("state"), status.get("error"))
            if not isinstance(bank, dict):
                raise ValueError("actual dynamic case receipts unavailable")
            evidence = summary.get("evidence") or {}
            source = evidence.get("source") or {}
            case_policy = spec.get("dynamic_cases") or {}
            observed_source = {key: source.get(key) for key in ("source_sha256", "catalog_sha256", "instrument_sha256")}
            observed_source.update(case_set_id=bank.get("case_set_id"), case_set_sha256=bank.get("case_set_sha256"))
            if (bank.get("case_set_id") != case_policy.get("case_set_id")
                    or not _same_hash(bank.get("case_set_sha256"), case_policy.get("case_set_sha256"))
                    or bank.get("case_set_id") != dynamic_cases.CASE_SET_ID
                    or not _same_hash(bank.get("case_set_sha256"), dynamic_cases.bank_sha256())):
                issues.append(rid + ": recorded case-bank identity differs or is missing")
            sources.append(observed_source)
            window = summary.get("running_window")
            proof = source.get("product_observation")
            if isinstance(window, list) and len(window) == 2:
                signature, problem = identity.bound_signature(source, *window)
            else:
                signature, problem = None, "missing native running window"
            signatures.append(signature)
            if problem or signature != spec.get("expected_runtime_identity"):
                issues.append(rid + ": native runtime is not proven against the submission pin")
            created.append(status.get("created"))
            submission_pins.append(spec.get("benchmark_pin_id"))
            verdict = "FAIL" if known_failure else summary.get("verdict")
            verdicts.append(verdict)
            journey_id = benchmark_catalog.describe()["decision"]["journey_id"]
            repetitions = ((evidence.get("workflows") or {}).get(journey_id) or {}).get("repetitions")
            samples = None
            if isinstance(repetitions, list):
                samples = []
                for row in repetitions:
                    if not isinstance(row, dict):
                        samples.append(row)
                        continue
                    sample = {key: row.get(key) for key in ("sample_id", "journey_id", "oracle_id", "definition_sha256", "status",
                              "executed", "scope", "includes_retries_and_waits", "wall_ms", "t")}
                    sample["oracle_verified"] = row.get("oracle_verified") is True and row.get("grade") in ("✓", "~")
                    sample["evidence_sha256"] = decision.content_sha256({"run_id": rid, "recorded_journey": row})
                    samples.append(sample)
            if (spec.get("benchmark_profile") or {}).get("feature_ids") != selected:
                issues.append(rid + ": recorded additive feature profile differs")
            loads.append({"load_id": spec.get("scenario_id"), "run_id": rid, "created_at": status.get("created"),
                          "payload": spec, "payload_sha256": variations.payload_sha256(spec),
                          "product_identity_proof": proof, "product_verdict": verdict,
                          "window": window, "cleanup": _cleanup(summary, bank), "load_evidence": summary.get("load_evidence"),
                          "cases": bank.get("results"), "samples": samples, "observed_source": observed_source})
        except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError) as exc:
            issues.append(rid + ": " + type(exc).__name__ + ": native artifacts cannot be completely exported")
            verdicts.append("FAIL" if known_failure else "INVALID")
            loads.append({"run_id": rid, "load_id": spec.get("scenario_id") if isinstance(spec, dict) else None,
                          "product_verdict": "FAIL" if known_failure else "INVALID",
                          "cases": bank.get("results") if isinstance(bank, dict) else None})
    common_source = sources[0] if len(sources) == 8 and all(source == sources[0] for source in sources) else {"per_load": sources}
    if any(not _hash(common_source.get(key)) for key in _SOURCE if key != "case_set_id"):
        issues.append("a single complete observed source authority is unavailable")
    common_runtime = signatures[0] if len(signatures) == 8 and signatures[0] is not None and all(s == signatures[0] for s in signatures) else None
    if common_runtime is None:
        issues.append("runtime identities differ or are unproven across the fixed cohort")
    failed = "FAIL" in verdicts
    receipt = {"schema_version": 1, "decision_id": decision.DECISION_ID, "load_space_id": variations.LOAD_SPACE_ID,
               "arm": arm, "feature_ids": selected, "source": common_source, "loads": loads,
               "status": "fail" if failed else "error" if issues else "pass", "export_errors": issues}
    context = {"run_ids": run_ids, "runtime_identity": common_runtime, "created_at": created, "submission_pins": submission_pins,
               "native_verdict": "FAIL" if failed else "INVALID" if len(verdicts) != 8 or any(v != "PASS" for v in verdicts) else "PASS"}
    return receipt, context


def _store(root, kind, name, value):
    folder = Path(root) / "benchmarks" / kind
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = folder / ("." + name + "." + uuid.uuid4().hex + ".tmp")
    final = folder / (name + ".json")
    try:
        with open(temporary, "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as output:
            json.dump(value, output, sort_keys=True, separators=(",", ":"), allow_nan=False)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, final)  # immutable: never overwrite an earlier pin/decision
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)
    return final


def create_pin(root, reference_run_ids, candidate_runtime_identity, feature_ids=()):
    if not isinstance(candidate_runtime_identity, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", candidate_runtime_identity):
        raise ValueError("candidate runtime must be observed and pinned before candidate creation")
    reference, context = export_runs(root, reference_run_ids, "reference", feature_ids)
    source = reference["source"]
    if (not context["runtime_identity"] or source.get("case_set_id") != dynamic_cases.CASE_SET_ID
            or any(not _hash(source.get(key)) for key in _SOURCE if key != "case_set_id")):
        raise ValueError("reference lacks an actual complete source/runtime authority; legacy data is not converted")
    catalog = benchmark_catalog.describe()
    if (not _same_hash(source["catalog_sha256"], catalog["catalog_sha256"])
            or not _same_hash(source["instrument_sha256"], benchmark_plan.instrument_sha256())
            or not _same_hash(source["case_set_sha256"], dynamic_cases.bank_sha256())):
        raise ValueError("reference authority differs from this immutable executable policy")
    payloads = benchmark_plan.fixed_load_payloads(reference["feature_ids"])
    manifest = {"schema_version": 1, "decision_id": decision.DECISION_ID, "load_space_id": variations.LOAD_SPACE_ID,
                "feature_ids": reference["feature_ids"], "source": source, "pinned_at": time.time(),
                "loads": [{"load_id": lid, "payload": payload, "payload_sha256": variations.payload_sha256(payload)} for lid, payload in payloads.items()],
                "required_cases": [{key: row[key] for key in ("case_id", "oracle_id", "definition_sha256")} for row in dynamic_cases.catalog()],
                "repeats": 1, "minimum_samples_per_load": catalog["decision"]["minimum_samples_per_load"],
                "journey": benchmark_plan.journey_definition(),
                "arms": {"reference": {"product_identity": context["runtime_identity"], "receipt_sha256": decision.content_sha256(reference)},
                         "candidate": {"product_identity": candidate_runtime_identity}}}
    digest = decision.content_sha256(manifest)
    pin_id = digest.removeprefix("sha256:")
    pin = {"pin_id": pin_id, "manifest_sha256": digest, "manifest": manifest, "reference": reference,
           "reference_run_ids": context["run_ids"], "reference_verdict": context["native_verdict"],
           "reference_evidence_status": reference["status"], "metric": None,
           "scope": "immutable reference commitment, not an optimization verdict; failed/unproven reference cannot earn a later metric"}
    _store(root, "pins", pin_id, pin)
    return pin


def load_pin(root, pin_id, manifest_sha256=None):
    if not isinstance(pin_id, str) or not re.fullmatch(r"[0-9a-f]{64}", pin_id):
        raise ValueError("invalid immutable pin ID")
    pin = read_json(Path(root) / "benchmarks" / "pins" / (pin_id + ".json"))
    if not isinstance(pin, dict):
        raise ValueError("stored pin unavailable")
    actual = decision.content_sha256(pin.get("manifest"))
    if actual != "sha256:" + pin_id or pin.get("manifest_sha256") != actual:
        raise ValueError("stored manifest authority is corrupt")
    if manifest_sha256 is not None and not _same_hash(actual, manifest_sha256):
        raise ValueError("supplied manifest authority does not match the independently stored pin")
    return pin


def validate_submission(root, spec):
    """An existing immutable commitment must causally precede candidate queueing."""
    pin_id = spec.get("benchmark_pin_id")
    if pin_id is None:
        return
    pin = load_pin(root, pin_id)
    manifest = pin["manifest"]
    if spec.get("expected_runtime_identity") != manifest["arms"]["candidate"]["product_identity"]:
        raise ValueError("candidate submission runtime differs from its immutable pin")
    if (spec.get("benchmark_profile") or {}).get("feature_ids") != manifest["feature_ids"]:
        raise ValueError("candidate additive profile differs from its immutable pin")
    fixed = next((row for row in manifest["loads"] if row["load_id"] == spec.get("scenario_id")), None)
    if fixed is None or not _same_hash(variations.payload_sha256(spec), fixed["payload_sha256"]):
        raise ValueError("candidate load differs from its immutable fixed cohort")
    if (not _same_hash(benchmark_plan.instrument_sha256(), manifest["source"]["instrument_sha256"])
            or not _same_hash(os.environ.get("GIGA_SOURCE_SHA256"), manifest["source"]["source_sha256"])):
        raise ValueError("candidate producer source authority differs from its immutable pin")


def submissions(root, pin):
    folder = Path(root) / "benchmarks" / "submissions" / pin["pin_id"]
    return {row["load_id"]: read_json(folder / (row["load_id"] + ".json"))
            for row in pin["manifest"]["loads"]}


def claim_submission(root, spec, run_id):
    """Atomically bind each candidate load once; failed attempts are not replaceable."""
    if not spec.get("benchmark_pin_id"):
        return
    validate_submission(root, spec)
    _store(root, "submissions/" + spec["benchmark_pin_id"], spec["scenario_id"],
           {"run_id": run_id, "load_id": spec["scenario_id"], "created_at": time.time(),
            "payload_sha256": variations.payload_sha256(spec)})


def decide(root, pin_id, manifest_sha256, candidate_run_ids):
    pin = load_pin(root, pin_id)
    manifest = pin["manifest"]
    safe_ids = [rid for rid in candidate_run_ids if isinstance(rid, str) and _RUN.fullmatch(rid)] if isinstance(candidate_run_ids, list) else []
    identifier = f"bd-{time.time_ns():020d}-{uuid.uuid4().hex[:8]}"
    pending = decision.evaluate(None, {}, {}, manifest_sha256=pin["manifest_sha256"])
    pending["reasons"].append({"code": "decision_incomplete", "detail": "committed decision attempt has not completed"})
    record = {"id": identifier, "created_at": time.time(), "pin_id": pin_id, "manifest_sha256": pin["manifest_sha256"],
              "supplied_manifest_sha256": manifest_sha256 if _hash(manifest_sha256) else None,
              "reference_run_ids": pin["reference_run_ids"], "candidate_run_ids": safe_ids,
              "candidate_requested_count": len(candidate_run_ids) if isinstance(candidate_run_ids, list) else None, "result": pending}
    _store(root, "decision-attempts", identifier, record)
    try:
        if not _same_hash(manifest_sha256, pin["manifest_sha256"]):
            raise ValueError("the independently obtained manifest SHA256 does not match")
        candidate, context = export_runs(root, candidate_run_ids, "candidate", manifest["feature_ids"])
        result = decision.evaluate(manifest, pin["reference"], candidate, manifest_sha256=manifest_sha256)
        created = context["created_at"]
        if len(created) != 8 or any(not isinstance(t, (int, float)) or isinstance(t, bool) or t < manifest["pinned_at"] for t in created):
            result["reasons"].append({"code": "candidate_precedes_pin", "detail": "every candidate run must be created after the immutable manifest was pinned"})
            result.update(status="FAIL" if result["status"] == "FAIL" else "INVALID", eligible=False, metric=None, ratios_by_load={})
        if len(context["submission_pins"]) != 8 or any(value != pin_id for value in context["submission_pins"]):
            result["reasons"].append({"code": "candidate_not_committed", "detail": "every candidate must be queued against this already-persisted immutable pin"})
            result.update(status="FAIL" if result["status"] == "FAIL" else "INVALID", eligible=False, metric=None, ratios_by_load={})
        committed_ids = [row.get("run_id") for row in submissions(root, pin).values() if isinstance(row, dict)]
        if len(committed_ids) != 8 or set(committed_ids) != set(context["run_ids"]):
            result["reasons"].append({"code": "candidate_cohort_not_committed", "detail": "candidate IDs must equal all eight immutable, one-attempt load submissions"})
            result.update(status="FAIL" if result["status"] == "FAIL" else "INVALID", eligible=False, metric=None, ratios_by_load={})
    except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError) as exc:
        failed = any(demonstrated_failure(read_json(Path(root) / rid / name))
                     for rid in safe_ids for name in ("summary.json", "dynamic-cases.json"))
        result = decision.evaluate(None, {"status": "fail" if demonstrated_failure(pin.get("reference")) else "error"},
                                   {"status": "fail" if failed else "error"}, manifest_sha256=pin["manifest_sha256"])
        result["reasons"].append({"code": "candidate_evidence_invalid",
                                  "detail": type(exc).__name__ + ": supplied commitment or native evidence could not be validated"})
    record["result"] = result
    _store(root, "decisions", identifier, record)
    return record


def latest_decision(root):
    base = Path(root) / "benchmarks"
    names = set()
    for kind in ("decisions", "decision-attempts"):
        folder = base / kind
        if folder.exists():
            names.update(path.name for path in folder.iterdir() if re.fullmatch(r"bd-[0-9]{20}-[0-9a-f]{8}\.json", path.name))
    if not names:
        return None
    name = max(names)
    final = base / "decisions" / name
    return read_json(final if final.exists() else base / "decision-attempts" / name)

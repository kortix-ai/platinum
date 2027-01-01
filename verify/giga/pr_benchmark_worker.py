#!/usr/bin/env python3
"""Restricted PR benchmark transport and one-attempt, finite CP coordinator.

Only trusted installed code executes. Requests select an existing exact-source lane;
this worker never builds, deploys, retries a POST, stops a run, or cleans a fixture.
Private job artifacts retain the native evidence; serve exports only safe reports.
"""
from __future__ import annotations

import argparse
import copy
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import urllib.request
import uuid

MAX_REQUEST_BYTES = 16384
MAX_WAIT_S = 24 * 3600
POLL_S = 60
SHA = re.compile(r"[0-9a-f]{40}")
HASH = re.compile(r"(?:sha256:)?[0-9a-f]{64}")
RUN = re.compile(r"ll-[A-Za-z0-9_-]{1,96}")
JOB = re.compile(r"pr-([1-9][0-9]{0,9})-([0-9a-f]{40})")
TERMINAL = {"done", "failed", "stopped"}
CONFIG_FIELDS = {"schema_version", "repository", "root", "loadlab_api", "loadlab_root",
                 "token_file", "targets_file", "source_root", "source_sha256", "reference_run_ids"}


class InvalidRequest(ValueError):
    pass


class Blocked(RuntimeError):
    """A fixed diagnostic code, never a remote error body."""


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise InvalidRequest("invalid_request")
        result[key] = value
    return result


def _invalid_constant(value):
    raise InvalidRequest("invalid_request")


def decode_request(data):
    if len(data) > MAX_REQUEST_BYTES:
        raise InvalidRequest("invalid_request")
    try:
        value = json.loads(data, object_pairs_hook=_object, parse_constant=_invalid_constant)
    except (ValueError, UnicodeError):
        raise InvalidRequest("invalid_request") from None
    if not isinstance(value, dict):
        raise InvalidRequest("invalid_request")
    return value


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None


def _observation_finalized(status):
    return (isinstance(status, dict) and status.get("state") in TERMINAL
            and isinstance(status.get("after_exit"), dict)
            and status["after_exit"].get("done") is True)


def _sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def save_json(path, value, *, immutable=False):
    """Durable replacement, or an atomic immutable link for first-attempt claims."""
    path = Path(path)
    temporary = path.parent / ("." + path.name + "." + uuid.uuid4().hex)
    try:
        with open(temporary, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as output:
            json.dump(value, output, sort_keys=True, separators=(",", ":"), allow_nan=False)
            output.flush()
            os.fsync(output.fileno())
        if immutable:
            os.link(temporary, path)
        else:
            os.replace(temporary, path)
        _sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


def load_config(path):
    config = read_json(path)
    if (not isinstance(config, dict) or set(config) != CONFIG_FIELDS
            or type(config.get("schema_version")) is not int or config["schema_version"] != 1
            or config.get("repository") != "kortix-ai/platinum"
            or not isinstance(config.get("source_sha256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", config["source_sha256"])):
        raise Blocked("configuration_invalid")
    api = config.get("loadlab_api")
    listener = re.fullmatch(r"http://127\.0\.0\.1:([0-9]{4,5})/v1", api) if isinstance(api, str) else None
    if listener is None or not 1024 <= int(listener[1]) <= 65535:
        raise Blocked("configuration_invalid")
    for key in ("root", "loadlab_root", "token_file", "targets_file", "source_root"):
        if not isinstance(config.get(key), str) or not Path(config[key]).is_absolute():
            raise Blocked("configuration_invalid")
    references = config["reference_run_ids"]
    if (not isinstance(references, list) or len(references) > 100
            or any(not isinstance(rid, str) or not RUN.fullmatch(rid) for rid in references)):
        raise Blocked("configuration_invalid")
    return config


def validate_request(request, config):
    if not isinstance(request, dict):
        raise InvalidRequest("invalid_request")
    operation = request.get("op")
    fields = {"op"}
    if operation in ("submit", "status"):
        fields |= {"pr_number", "candidate_sha"}
        if (type(request.get("pr_number")) is not int or not 1 <= request["pr_number"] <= 9999999999
                or not isinstance(request.get("candidate_sha"), str)
                or not SHA.fullmatch(request["candidate_sha"])):
            raise InvalidRequest("invalid_request")
    if operation == "submit":
        fields |= {"repository", "pr_head_sha", "mode", "run_url", "instrument_sha256"}
        if (request.get("repository") != config["repository"]
                or not isinstance(request.get("pr_head_sha"), str) or not SHA.fullmatch(request["pr_head_sha"])
                or request.get("mode") not in ("test-live", "benchmark")
                or not isinstance(request.get("instrument_sha256"), str)
                or not re.fullmatch(r"[0-9a-f]{64}", request["instrument_sha256"])
                or not isinstance(request.get("run_url"), str)
                or not re.fullmatch(r"https://github\.com/kortix-ai/platinum/actions/runs/[1-9][0-9]{0,19}", request["run_url"])):
            raise InvalidRequest("invalid_request")
    if operation not in ("submit", "status", "list") or set(request) != fields:
        raise InvalidRequest("invalid_request")
    return request


def job_id(request):
    return f"pr-{request['pr_number']}-{request['candidate_sha']}"


def job_path(config, identifier):
    if not isinstance(identifier, str) or not JOB.fullmatch(identifier):
        raise InvalidRequest("invalid_request")
    root = Path(config["root"]).resolve()
    path = root / identifier
    if path.is_symlink() or path.resolve().parent != root:
        raise InvalidRequest("invalid_request")
    return path


def unavailable(code):
    return {"status": "INVALID", "correctness": {"status": "INVALID"},
            "performance": {"status": "INVALID", "eligible": False, "metric": None,
                            "statistical_performance_win": False, "causal_performance_win": False},
            "blockers": [code], "timings": _safe_timings(None),
            "markdown": "## Platinum checks: INVALID\n\nGate blocker: `" + code + "`.\n"}


def _safe_timings(value, *, eligible=False):
    import pr_benchmark_report
    return pr_benchmark_report.safe_timings(value, comparison_eligible=eligible)


def block_report(report, codes):
    report = copy.deepcopy(report)
    if report.get("status") != "FAIL":
        report["status"] = "INVALID"
    if report.get("correctness", {}).get("status") == "PASS":
        report["correctness"]["status"] = "INVALID"
    report["performance"].update(eligible=False, metric=None)
    report["timings"] = _safe_timings(report.get("timings"))
    if report["performance"].get("status") != "FAIL":
        report["performance"]["status"] = "INVALID"
    report["blockers"] = list(dict.fromkeys([*report.get("blockers", []), *codes]))
    report["markdown"] = ("## Platinum checks: " + report["status"] + "\n\n"
                          "Live correctness: " + report.get("correctness", {}).get("status", "INVALID")
                          + "; performance unavailable.\n\n**Worker gate blockers:** "
                          + "; ".join("`" + code + "`" for code in report["blockers"]) + ".\n")
    return report


def unit_name(identifier):
    if not JOB.fullmatch(identifier):
        raise InvalidRequest("invalid_request")
    return "platinum-pr-bench-" + identifier


def unit_active(identifier):
    try:
        result = subprocess.run(["systemctl", "is-active", unit_name(identifier) + ".service"],
                                capture_output=True, timeout=10, text=True)
        return result.stdout.strip() in {"active", "activating", "deactivating", "reloading"}
    except (OSError, subprocess.SubprocessError):
        return None


def safe_summary(config, identifier, *, active=unit_active):
    path = job_path(config, identifier)
    match = JOB.fullmatch(identifier)
    saved = read_json(path / "request.json")
    request = saved.get("request") if isinstance(saved, dict) else None
    if request is not None:
        try:
            validate_request(request, config)
            if request["op"] != "submit" or job_id(request) != identifier:
                request = None
        except InvalidRequest:
            request = None
    status = read_json(path / "status.json")
    status = status if isinstance(status, dict) else {}
    report = read_json(path / "report.json")
    report = report if isinstance(report, dict) else unavailable("coordinator_unfinished")
    state = status.get("state") if status.get("state") in {"queued", "running", "finished"} else "queued"
    created = saved.get("created_at") if isinstance(saved, dict) else path.stat().st_mtime if path.exists() else None
    if request is None or not status:
        report = block_report(report, ["coordinator_unfinished" if path.exists() else "job_not_found"])
    elif state != "finished":
        report = block_report(report, ["coordinator_unfinished"])
        if (path / "launch-error.json").exists() and not (path / "execute-claim.json").exists():
            report = block_report(report, ["coordinator_launch_ambiguous"])
        if time.time() - (created or time.time()) > 60 and active(identifier) is False:
            state = "finished"
            report = block_report(report, ["coordinator_incomplete"])
    age = time.time() - created if type(created) in (int, float) and math.isfinite(created) else None
    if state != "finished" and (age is None or age >= MAX_WAIT_S):
        state = "finished"
        report = block_report(report, ["coordinator_deadline" if age is not None else "coordinator_identity_unavailable"])
    report["timings"] = _safe_timings(
        report.get("timings"), eligible=report.get("performance", {}).get("eligible") is True)
    manifest = read_json(path / "manifest.json") or {}
    run_ids = [entry["id"] for entry in manifest.get("jobs", [])
               if isinstance(entry.get("id"), str) and RUN.fullmatch(entry["id"])]
    evidence = {"source_sha256": saved["source_sha256"]} if isinstance(saved, dict) and HASH.fullmatch(str(saved.get("source_sha256", ""))) else {}
    observed_instrument = ((manifest.get("runtime_before") or {}).get("source") or {}).get("instrument_sha256")
    if isinstance(observed_instrument, str) and HASH.fullmatch(observed_instrument):
        evidence["instrument_sha256"] = observed_instrument.removeprefix("sha256:")
    for key, pattern in (("pin_id", r"[0-9a-f]{64}"), ("manifest_sha256", r"sha256:[0-9a-f]{64}"),
                         ("decision_id", r"bd-[0-9]{20}-[0-9a-f]{8}")):
        if isinstance(manifest.get(key), str) and re.fullmatch(pattern, manifest[key]):
            evidence[key] = manifest[key]
    return {"schema_version": 1, "job_id": identifier, "repository": config["repository"],
            "pr_number": int(match[1]), "candidate_sha": match[2],
            "pr_head_sha": request["pr_head_sha"] if request else None,
            "mode": request["mode"] if request else None, "state": state,
            "created_at": created, "updated_at": status.get("updated_at", created),
            "report": report, "run_ids": list(dict.fromkeys(run_ids)), "evidence": evidence}


def launch(config, identifier, config_path, frozen_root):
    worker = Path(frozen_root) / "verify/giga/pr_benchmark_worker.py"
    subprocess.run(["systemd-run", "--quiet", "--collect", "--no-block", "--unit=" + unit_name(identifier),
                    "--property=RuntimeMaxSec=86400", "--property=Restart=no", "--property=TimeoutStopSec=30",
                    "--property=KillMode=control-group", "--property=UMask=0077",
                    f"--property=ConditionPathExists=!{job_path(config, identifier) / 'execute-claim.json'}",
                    "--", "/usr/bin/python3", str(worker), "execute", "--job", identifier,
                    "--config", str(Path(config_path).resolve())],
                   check=True, capture_output=True, timeout=30)


def dispatch(request, config, config_path, *, launcher=launch, active=unit_active):
    validate_request(request, config)
    root = Path(config["root"])
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    claimed = False
    # Publish complete request metadata before another transport call observes it.
    # Never hold this lock across systemd, status probes or API work.
    descriptor = os.open(root / ".admission.lock", os.O_RDWR | os.O_CREAT, 0o600)
    with os.fdopen(descriptor, "a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if request["op"] == "list":
            paths = [path for path in root.iterdir() if JOB.fullmatch(path.name) and path.is_dir() and not path.is_symlink()]
            paths.sort(key=lambda path: (path.stat().st_mtime, path.name), reverse=True)
            identifiers = [path.name for path in paths[:100]]
        else:
            identifier = job_id(request)
            path = job_path(config, identifier)
            if request["op"] == "submit":
                try:
                    path.mkdir(mode=0o700)
                except FileExistsError:
                    pass
                else:
                    _sync_directory(root)
                    frozen_root = str(Path(config["source_root"]).resolve(strict=True))
                    now = time.time()
                    save_json(path / "request.json", {"schema_version": 1, "request": request, "created_at": now,
                                                      "source_root": frozen_root, "source_sha256": config["source_sha256"]}, immutable=True)
                    save_json(path / "status.json", {"state": "queued", "updated_at": now})
                    claimed = True
    if request["op"] == "list":
        return {"schema_version": 1, "jobs": [safe_summary(config, identifier, active=active) for identifier in identifiers]}
    if claimed:
        try:
            launcher(config, identifier, config_path, frozen_root)
        except Exception:
            save_json(path / "launch-error.json", {"code": "coordinator_launch_ambiguous"}, immutable=True)
    result = safe_summary(config, identifier, active=active)
    if request["op"] == "submit" and result["mode"] != request["mode"]:
        result["report"]["blockers"].append("mode_locked_to_first_attempt")
        result["report"]["markdown"] += "\nMode is locked to the immutable first attempt; no rerun or rescore occurred.\n"
    return result


class NativeBackend:
    """Thin reuse of the installed compiler, native identity, verdict and receipt API."""

    def __init__(self, config):
        self.config = config
        os.environ.update(GIGA_TARGETS=config["targets_file"], GIGA_LOADLAB_DIR=config["loadlab_root"],
                          GIGA_SOURCE_SHA256=config["source_sha256"])
        import benchmark_plan
        import loadlab_engine
        import loadlab_identity
        import pr_benchmark_report
        from deploy import loadlab_nightly
        self.planner, self.engine, self.identity = benchmark_plan, loadlab_engine, loadlab_identity
        self.adapter, self.nightly = pr_benchmark_report, loadlab_nightly
        self.last_write = None
        self.interval = None

    def call(self, method, suffix, body=None):
        token = Path(self.config["token_file"]).read_text().strip()
        request = urllib.request.Request(self.config["loadlab_api"] + suffix, method=method,
                                         data=json.dumps(body).encode() if body is not None else None,
                                         headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        # Deliberately no redirect handler and no retry, especially after ambiguous writes.
        opener = urllib.request.build_opener(_NoRedirect())
        if method == "POST":
            if self.last_write is not None:
                time.sleep(max(0, self.last_write + self.interval - time.monotonic()))
            self.last_write = time.monotonic()
        with opener.open(request, timeout=60) as response:
            return json.load(response)

    def prepare(self):
        compiled = self.planner.plan()
        remote = self.call("GET", "/benchmark/plan")
        if remote != compiled:
            raise Blocked("compiler_authority_mismatch")
        catalog = self.call("GET", "/catalog")
        catalog = catalog.get("catalog", catalog)
        local_catalog = {"checks": [{"id": cid, "category": check.category, "kind": check.kind,
                                     "cost": check.cost, "serial": check.serial}
                                    for cid, check in sorted(self.engine._load_all().items())
                                    if check.category not in ("load", "continuity")]}
        extra, selected = self.nightly.correctness_plan(local_catalog, "lane")
        if (extra, selected) != self.nightly.correctness_plan(catalog, "lane") or not selected["selected"]:
            raise Blocked("correctness_catalog_mismatch")
        payloads = compiled["native"]["payloads"]
        if len(payloads) != 8 or any(spec.get("dynamic_cases", {}).get("selection") != "all" for spec in payloads.values()):
            raise Blocked("native_selection_incomplete")
        return compiled, [{"preset": lid, "native": True, "spec": copy.deepcopy(spec)} for lid, spec in payloads.items()] + [
            {"preset": entry["id"], "native": False, "spec": entry["spec"]} for entry in extra], selected

    def observe(self):
        # The endpoint uses loadlab_identity.observe on the configured lane CP and hosts.
        return self.call("GET", "/benchmark/runtime?target=lane")

    def check_runtime(self, observed, compiled, expected_sha):
        snapshot = observed.get("runtime") or {}
        source = observed.get("source") or {}
        signature = self.identity.signature(snapshot)
        if not self.identity.names_source(snapshot.get("control_plane_version"), expected_sha):
            raise Blocked("candidate_source_mismatch")
        if not signature or observed.get("runtime_identity") != signature:
            raise Blocked("runtime_identity_unavailable")
        expected = {"source_sha256": self.config["source_sha256"],
                    "catalog_sha256": compiled["selection"]["catalog_sha256"],
                    "instrument_sha256": self.planner.instrument_sha256(),
                    "case_set_sha256": compiled["native"]["case_set"]["case_set_sha256"]}
        if (any(not isinstance(source.get(key), str) or not HASH.fullmatch(source[key])
                or source[key].removeprefix("sha256:") != value.removeprefix("sha256:") for key, value in expected.items())
                or source.get("case_set_id") != compiled["native"]["case_set"]["id"]):
            raise Blocked("producer_authority_mismatch")
        interval = (observed.get("admission") or {}).get("minimum_interval_s")
        if type(interval) not in (int, float) or not math.isfinite(interval) or not 0 < interval <= 600:
            raise Blocked("admission_policy_unavailable")
        self.interval = interval + .1
        return signature

    def qualify_pin(self, pin, runtime, feature_ids):
        import loadlab_decision
        manifest = pin.get("manifest") or {}
        digest = loadlab_decision.content_sha256(manifest)
        if (pin.get("reference_verdict") != "PASS" or pin.get("reference_evidence_status") != "pass"
                or pin.get("manifest_sha256") != digest or pin.get("pin_id") != digest.removeprefix("sha256:")
                or (manifest.get("arms", {}).get("candidate") or {}).get("product_identity") != runtime
                or manifest.get("feature_ids") != feature_ids
                or pin.get("reference_run_ids") != self.config["reference_run_ids"]):
            raise Blocked("reference_unqualified")

    def validate(self, spec):
        clean, warnings = self.engine.validate(spec)
        if warnings:
            raise Blocked("compiled_spec_changed")
        return clean

    def capture(self, path, entry):
        rid = entry["id"]
        response = self.call("GET", "/runs/" + rid)
        response = response.get("run", response)
        artifacts = {name: read_json(Path(self.config["loadlab_root"]) / rid / name)
                     for name in ("spec.json", "status.json", "summary.json", "dynamic-cases.json")}
        directory = path / "runs" / rid
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        captured = {"response": response, "artifacts": artifacts}
        digest = hashlib.sha256(json.dumps(captured, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        if entry.get("capture_sha256") != digest:
            destination = directory / (digest + ".json")
            if not destination.exists():
                save_json(destination, captured, immutable=True)
            entry["capture_sha256"] = digest
        return captured

    def outcome(self, entry, captured, expected_runtime, expected_sha):
        try:
            outcome = self._native_outcome(entry, captured, expected_runtime, expected_sha)
        except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError):
            artifacts = captured.get("artifacts") or {}
            response = captured.get("response") or {}
            artifacts = artifacts if isinstance(artifacts, dict) else {}
            response = response if isinstance(response, dict) else {}
            failure = any(self.adapter.benchmark_receipts.demonstrated_failure(value) for value in
                          (artifacts.get("summary.json"), artifacts.get("dynamic-cases.json"), response.get("summary")))
            status = artifacts.get("status.json")
            outcome = {"id": entry["id"], "preset": entry["preset"], "target": "lane",
                    "scenario_id": entry["spec"].get("scenario_id"), "requested_checks": entry["requested_checks"],
                    "state": status.get("state") if isinstance(status, dict) else None,
                    "verdict": "FAIL" if failure else "INVALID", "checks": {}, "ready": _observation_finalized(status),
                    "verdict_reasons": [{"outcome": "FAIL" if failure else "INVALID", "code": "native_evidence_incomplete",
                                         "scope": "run", "detail": "native artifacts could not be completely qualified"}]}
        # The producer persists positive oracle failures before the final bank.
        # This is failure-only evidence: it cannot qualify any case, load or pass.
        artifacts = captured.get("artifacts")
        status = artifacts.get("status.json") if isinstance(artifacts, dict) else None
        progress = status.get("dynamic_progress") if isinstance(status, dict) else None
        failed = progress.get("failed") if isinstance(progress, dict) else None
        if type(failed) is int and failed > 0:
            outcome["verdict"] = "FAIL"
            outcome["native_failure_observation"] = {
                "source": "status.json.dynamic_progress.failed", "failed": failed,
                "scope": "aggregate oracle failures; not qualified case/load counts"}
            outcome["verdict_reasons"].append({
                "outcome": "FAIL", "code": "native_progress_failure", "scope": "run",
                "detail": "positive persisted oracle failure progress; final bank qualification remains required"})
        # Independent diagnostic extraction: an incomplete bank must not discard
        # genuine source-bound timing, and timing can never affect the verdict.
        outcome["timings"] = self._capture_timings(entry, captured, expected_runtime, expected_sha)
        if (outcome["timings"]["operations"]
                or any(row["candidate"] is not None for row in outcome["timings"]["loads"])):
            digest = hashlib.sha256(json.dumps(captured, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            if entry.get("capture_sha256") == digest:
                summary = captured["response"].get("summary")
                if summary is None:
                    summary = captured["artifacts"].get("summary.json")
                outcome["timing_provenance"] = {
                    "run_ids": [entry["id"]], "load_id": entry["preset"],
                    "source": copy.deepcopy(summary["evidence"]["source"]),
                    "running_window": copy.deepcopy(summary["running_window"]),
                    "runtime_identity": expected_runtime, "capture_sha256": digest,
                    "spec_sha256": self.adapter.loadlab_decision.content_sha256(entry["spec"]),
                    "timings_sha256": self.adapter.loadlab_decision.content_sha256(outcome["timings"])}
        return outcome

    def _capture_timings(self, entry, captured, expected_runtime, expected_sha):
        empty = _safe_timings(None)
        try:
            artifacts, response = captured.get("artifacts"), captured.get("response")
            if not isinstance(artifacts, dict) or not isinstance(response, dict):
                return empty
            spec = artifacts.get("spec.json")
            if (not isinstance(spec, dict) or spec != entry["spec"]
                    or entry.get("preset") != spec.get("scenario_id")
                    or spec.get("expected_runtime_identity") != expected_runtime
                    or response.get("id", entry["id"]) != entry["id"]):
                return empty
            summary = response.get("summary")
            if summary is None:
                summary = artifacts.get("summary.json")
            if not isinstance(summary, dict):
                return empty
            source = (summary.get("evidence") or {}).get("source") or {}
            window = summary.get("running_window")
            if not isinstance(window, list) or len(window) != 2:
                return empty
            signature, reason = self.identity.bound_signature(source, *window)
            proof = source.get("product_observation") or {}
            if (signature != expected_runtime or reason
                    or any(not self.identity.names_source((proof.get(key) or {}).get("control_plane_version"), expected_sha)
                           for key in ("before", "after"))
                    or source.get("source_sha256", "").removeprefix("sha256:") != self.config["source_sha256"]
                    or any(not isinstance(source.get(key), str) or not HASH.fullmatch(source[key])
                           for key in ("catalog_sha256", "instrument_sha256"))):
                return empty
            profile = spec.get("benchmark_profile") or {}
            if (profile.get("catalog_sha256") is not None
                    and profile["catalog_sha256"].removeprefix("sha256:") != source["catalog_sha256"].removeprefix("sha256:")):
                return empty
            return self.adapter.captured_timings(summary, spec["scenario_id"])
        except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError):
            return empty

    def _native_outcome(self, entry, captured, expected_runtime, expected_sha):
        response, artifacts = captured["response"], captured["artifacts"]
        spec = artifacts.get("spec.json") or entry["spec"]
        status = artifacts.get("status.json") or {}
        bank = artifacts.get("dynamic-cases.json")
        summary = copy.deepcopy(response.get("summary") or {"partial": True})
        window = summary.get("running_window") or [None, None]
        if spec.get("benchmark_profile"):
            summary["dynamic_cases"] = self.engine.lm_metrics.dynamic_case_evidence(spec, bank, *window)
        summary = self.engine.apply_verdict(summary, spec, status.get("state"), status.get("error"))
        source = (summary.get("evidence") or {}).get("source") or {}
        window = summary.get("running_window") or [None, None]
        signature, reason = self.identity.bound_signature(source, *window)
        before = ((source.get("product_observation") or {}).get("before") or {})
        after = ((source.get("product_observation") or {}).get("after") or {})
        if (signature != expected_runtime or reason
                or not self.identity.names_source(before.get("control_plane_version"), expected_sha)
                or not self.identity.names_source(after.get("control_plane_version"), expected_sha) or spec != entry["spec"]
                or not isinstance(artifacts.get("spec.json"), dict)):
            summary["verdict_reasons"].append({"outcome": "INVALID", "code": "job_source_unbound",
                                               "scope": "run", "detail": "native source/runtime/spec association is unproven"})
            if summary["verdict"] != "FAIL":
                summary["verdict"] = "INVALID"
        if (self.adapter.benchmark_receipts.demonstrated_failure(bank)
                or self.adapter.benchmark_receipts.demonstrated_failure(artifacts.get("summary.json"))):
            summary["verdict"] = "FAIL"
        # Recovery is the final-artifact barrier. Missing or malformed artifacts
        # remain INVALID/FAIL, but cannot keep a dead run pending until timeout.
        ready = _observation_finalized(status)
        if not ready and summary["verdict"] != "FAIL":
            summary["verdict"] = "INVALID"
        return {"id": entry["id"], "preset": entry["preset"], "target": "lane",
                "scenario_id": spec.get("scenario_id"),
                "requested_checks": entry["requested_checks"], "state": status.get("state"),
                "verdict": summary["verdict"], "verdict_reasons": summary["verdict_reasons"],
                "checks": summary.get("checks"), "grades": summary.get("grades"),
                "cleanup": summary.get("cleanup"), "after_exit": summary.get("after_exit"),
                "dynamic_cases": summary.get("dynamic_cases"),
                "dynamic_case_coverage": bank.get("coverage") if isinstance(bank, dict) else None,
                "ready": ready}

    def report(self, request, manifest):
        runs = []
        for entry in manifest["jobs"]:
            if entry.get("id"):
                runs.append(entry.get("outcome") or {
                    "id": entry["id"], "preset": entry["preset"], "target": "lane",
                    "scenario_id": entry["spec"].get("scenario_id"),
                    "requested_checks": entry["requested_checks"], "state": "unobserved",
                    "verdict": "INVALID", "checks": {}, "ready": False,
                    "verdict_reasons": [{"outcome": "INVALID", "code": "run_unobserved",
                                         "scope": "run", "detail": "saved native outcome unavailable"}]})
        live = {"runs": runs,
                "correctness_battery": True, "selection": manifest.get("selection", {}),
                "native_plan": manifest.get("native_plan"),
                "submission_errors": [entry for entry in manifest["jobs"] if entry["state"] == "submission_error"],
                "unfinished": [entry.get("id", entry["preset"]) for entry in manifest["jobs"]
                               if not entry.get("outcome", {}).get("ready")]}
        self.nightly.report_verdict(live)
        proof = {"source": {"product_identity": "git:" + request["candidate_sha"],
                            "product_observation": {"before": manifest.get("runtime_before", {}).get("runtime"),
                                                    "after": manifest.get("runtime_after", {}).get("runtime")}},
                 "running_window": [manifest.get("window_start"), manifest.get("window_end")]}
        evidence = {"live": {**proof, "run_ids": [entry["id"] for entry in manifest["jobs"] if entry.get("id")]}}
        if manifest.get("decision"):
            evidence["benchmark"] = {**proof, "decision_id": manifest["decision"]["id"],
                                     "candidate_run_ids": manifest["decision"]["candidate_run_ids"]}
        # Raw snapshots stay private; arbitrary manifest strings are not exportable identities.
        public_evidence = copy.deepcopy(evidence)
        for section in public_evidence.values():
            for snapshot in section["source"]["product_observation"].values():
                if isinstance(snapshot, dict) and not re.fullmatch(
                        r"(?:git:[0-9a-f]{12,40}|sha256:[0-9a-f]{64})",
                        str(snapshot.get("control_plane_version", ""))):
                    snapshot["control_plane_version"] = None
        # Per-capture diagnostic authority is independent of the cohort's final
        # after snapshot. It never substitutes for live/benchmark gate evidence.
        before = manifest.get("runtime_before") or {}
        public_evidence["timings"] = {
            "source_sha256": self.config["source_sha256"],
            "catalog_sha256": (before.get("source") or {}).get("catalog_sha256"),
            "instrument_sha256": request["instrument_sha256"],
            "runtime_identity": self.identity.signature(before.get("runtime")),
            "runs": [{"run_id": entry["id"], "load_id": entry["preset"],
                      "capture_sha256": entry.get("capture_sha256"),
                      "spec_sha256": self.adapter.loadlab_decision.content_sha256(entry["spec"])}
                     for entry in manifest["jobs"] if entry.get("id")
                     and entry["spec"].get("scenario_id") == entry["preset"]]}
        evidence["timings"] = copy.deepcopy(public_evidence["timings"])
        result = self.adapter.build_report(repository=request["repository"], pr_number=request["pr_number"],
                                           expected_candidate_sha=request["candidate_sha"], live_report=live,
                                           runtime_evidence=public_evidence, benchmark_decision=manifest.get("decision"),
                                           require_benchmark=request["mode"] == "benchmark",
                                           evidence_links=[request["run_url"]])
        return live, evidence, result


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def execute(config, identifier, *, backend_factory=NativeBackend, clock=time.time, sleep=time.sleep):
    path = job_path(config, identifier)
    saved = read_json(path / "request.json")
    if not isinstance(saved, dict):
        return safe_summary(config, identifier)
    request = validate_request(saved.get("request"), config)
    if request["op"] != "submit" or job_id(request) != identifier:
        raise InvalidRequest("invalid_request")
    try:
        save_json(path / "execute-claim.json", {"started_at": clock()}, immutable=True)
    except FileExistsError:
        return safe_summary(config, identifier)
    manifest = {"schema_version": 1, "jobs": [], "blockers": [], "selection": {"selected": [], "excluded": []}}
    backend = None
    report = unavailable("coordinator_unfinished")

    def persist(state="running"):
        save_json(path / "manifest.json", manifest)
        save_json(path / "report.json", report)
        save_json(path / "status.json", {"state": state, "updated_at": clock()})

    def update_report():
        nonlocal report
        if backend is not None and manifest["jobs"]:
            live, evidence, report = backend.report(request, manifest)
            save_json(path / "live-report.json", live)
            save_json(path / "runtime-evidence.json", evidence)
        if manifest["blockers"]:
            report = block_report(report, manifest["blockers"])

    def observe_entry(entry):
        try:
            captured = backend.capture(path, entry)
            outcome = backend.outcome(entry, captured, runtime, request["candidate_sha"])
            previous = entry.get("outcome")
            # Recovery or a later partial response must never erase an observed failure.
            if previous and previous["verdict"] == "FAIL" and outcome["verdict"] != "FAIL":
                outcome["verdict"] = "FAIL"
                outcome["verdict_reasons"] = previous["verdict_reasons"] + outcome["verdict_reasons"]
                if previous.get("native_failure_observation"):
                    outcome["native_failure_observation"] = previous["native_failure_observation"]
            entry["outcome"] = outcome
        except Exception:
            entry["observation_error"] = "run_observation_unavailable"

    persist()
    try:
        if (saved.get("source_sha256") != config["source_sha256"]
                or saved.get("source_root") != str(Path(__file__).resolve().parents[2])
                or saved.get("source_root") != str(Path(config["source_root"]).resolve())):
            raise Blocked("worker_source_changed")
        deadline = min(saved["created_at"] + MAX_WAIT_S, clock() + MAX_WAIT_S)
        if clock() >= deadline:
            raise Blocked("coordinator_deadline")
        backend = backend_factory(config)
        compiled, jobs, selection = backend.prepare()
        before = backend.observe()
        manifest["runtime_before"] = before
        runtime = backend.check_runtime(before, compiled, request["candidate_sha"])
        if ((before.get("source") or {}).get("instrument_sha256") or "").removeprefix("sha256:") != request["instrument_sha256"]:
            raise Blocked("requested_instrument_mismatch")
        bank = compiled["native"]["case_set"]
        manifest.update(selection=selection, window_start=clock(),
                        native_plan={"load_ids": list(compiled["native"]["payloads"]),
                                     "case_set_id": bank["id"], "case_set_sha256": bank["case_set_sha256"],
                                     "case_count": bank["required_cases"]})
        for entry in jobs:
            spec = entry["spec"]
            spec["expected_runtime_identity"] = runtime
            entry.update(state="planned", requested_checks=list(spec.get("checks") or []))
        manifest["jobs"] = jobs
        persist()
        pin = None
        if request["mode"] == "benchmark":
            if len(config["reference_run_ids"]) == 8:
                manifest["pin_state"] = "submitting"
                persist()
                try:
                    pin = backend.call("POST", "/benchmark/pins", {"reference_run_ids": config["reference_run_ids"],
                                       "candidate_runtime_identity": runtime, "feature_ids": compiled["selection"]["feature_ids"]})
                    save_json(path / "pin.json", pin, immutable=True)
                    backend.qualify_pin(pin, runtime, compiled["selection"]["feature_ids"])
                    manifest.update(pin_state="qualified", pin_id=pin["pin_id"], manifest_sha256=pin["manifest_sha256"])
                except Exception:
                    pin = None
                    manifest.update(pin_state="submission_error", performance_blocker="reference_unqualified_or_ambiguous")
            else:
                manifest["performance_blocker"] = "reference_unavailable"
        for entry in jobs:
            entry["spec"]["coordinator_unit"] = unit_name(identifier) + ".service"
            if pin is not None and entry["native"]:
                entry["spec"]["benchmark_pin_id"] = pin["pin_id"]
            entry["spec"] = backend.validate(entry["spec"])
        persist()
        for index, entry in enumerate(jobs):
            if clock() >= deadline:
                manifest["blockers"].append("coordinator_deadline")
                break
            entry.update(state="submitting", submission_started_at=clock())
            persist()  # A crash from here on is an immutable ambiguous attempt, never replayed.
            try:
                response = backend.call("POST", "/runs", entry["spec"])
                save_json(path / ("submission-" + str(index) + ".json"), response, immutable=True)
                response = response.get("run", response)
                rid = response.get("id")
                if not isinstance(rid, str) or not RUN.fullmatch(rid):
                    raise Blocked("submission_response_invalid")
                entry.update(id=rid, state="submitted")
            except Exception:
                entry.update(state="submission_error", error_code="submission_ambiguous")
            # Submission pacing can outlast the first native bank. Observe only
            # the first unfinished native run, once per submission, not the whole
            # growing cohort; this adds at most one GET per POST and no retries.
            active_native = next((job for job in jobs if job["native"] and job.get("id")
                                  and not job.get("outcome", {}).get("ready")), None)
            if active_native is not None:
                observe_entry(active_native)
            update_report()
            persist()
        pending = [entry for entry in jobs if entry.get("id") and not entry.get("outcome", {}).get("ready")]
        while pending and clock() < deadline:
            for entry in list(pending):
                if clock() >= deadline:
                    break
                observe_entry(entry)
                if entry.get("outcome", {}).get("ready"):
                    pending.remove(entry)
                update_report()
                persist()
            if pending:
                sleep(min(POLL_S, max(0, deadline - clock())))
        if pending or any(entry["state"] != "submitted" for entry in jobs):
            manifest["blockers"].append("cohort_incomplete")
        manifest["window_end"] = clock()
        after = backend.observe()
        manifest["runtime_after"] = after
        if backend.check_runtime(after, compiled, request["candidate_sha"]) != runtime:
            manifest["blockers"].append("runtime_identity_changed")
        native_ids = [entry["id"] for entry in jobs if entry["native"] and entry.get("id")]
        if pin is not None and len(native_ids) == 8:
            manifest["decision_state"] = "submitting"
            persist()
            try:
                decision = backend.call("POST", "/benchmark/decisions", {"pin_id": pin["pin_id"],
                                        "manifest_sha256": pin["manifest_sha256"], "candidate_run_ids": native_ids})
                save_json(path / "decision.json", decision, immutable=True)
                manifest.update(decision_state="recorded", decision=decision, decision_id=decision["id"])
            except Exception:
                manifest.update(decision_state="submission_error", performance_blocker="decision_ambiguous")
        update_report()
        if manifest.get("performance_blocker"):
            code = manifest["performance_blocker"]
            report["blockers"] = list(dict.fromkeys([*report["blockers"], code]))
            report["markdown"] += "\nPerformance unavailable: `" + code + "`; correctness observations remain independent.\n"
    except (Exception, KeyboardInterrupt) as exc:
        manifest["blockers"].append(str(exc) if isinstance(exc, Blocked) else "coordinator_interrupted" if isinstance(exc, (KeyboardInterrupt, InterruptedError)) else "coordinator_error")
        try:
            update_report()
        except Exception:
            report = block_report(report, manifest["blockers"])
    persist("finished")
    return safe_summary(config, identifier)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("serve", "execute"))
    parser.add_argument("--config", required=True)
    parser.add_argument("--job")
    args = parser.parse_args(argv)
    os.umask(0o077)

    def interrupted(signum, frame):
        raise KeyboardInterrupt("coordinator_interrupted")

    signal.signal(signal.SIGTERM, interrupted)
    try:
        config = load_config(args.config)
        if args.command == "serve":
            signal.signal(signal.SIGALRM, interrupted)
            signal.alarm(30)
            request = decode_request(sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1))
            signal.alarm(0)
            result = dispatch(request, config, args.config)
        else:
            result = execute(config, args.job)
        print(json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False))
        return 0
    except BaseException as exc:
        code = "invalid_request" if isinstance(exc, InvalidRequest) else "configuration_invalid" if isinstance(exc, Blocked) else "worker_unavailable"
        print(json.dumps({"schema_version": 1, "error": {"code": code}}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

"""Reviewed safe scenarios and conservative comparisons of actual saved evidence.

A family is a resource hypothesis, not proof that a requested pressure was achieved.
This module is pure: it neither resolves credentials nor starts workloads.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math

import loadlab_identity as product_observer


SAFETY = {
    "targets": ["lane"], "template": "pt-base", "dangerous": False,
    "allowed_levels": ["small", "knee"],
    "excluded": ["Production", "host/agent/CP restarts", "network fault injection",
                 "disk-full", "host memory exhaustion", "deployment changes"],
    "requirements": ["isolated fixture and baseline root", "global target lock",
                     "tagged resource cleanup with verified sweep", "recovery observation enabled",
                     "no personal QA credentials"],
}

_FILE_CHECKS = ["wf.files.stop_start", "wf.files.fork_isolation",
                "wf.files.snapshot_clone", "wf.files.atomic_visibility"]
_COMMON_MEASUREMENTS = [
    "requests.by_operation: all/success/failed wall, last-attempt and client-wait latency; outcomes",
    "workflows: per-repetition outcomes, grades and step distributions against same-identity C0",
    "generators: configured versus recorded operations/rounds, errors and harness saturation",
    "recovery: separate post-load probes, first observed check success delay or explicit unavailable/unrecovered evidence",
    "file_verification: client-oracled checkpoints, logical bytes, reads, mismatches and state loss",
]
_COMMON_UNPROVEN = [
    "The family name and requested intensity do not certify achieved resource pressure.",
    "No Production, fleet fault tolerance, disk-full or deployment continuity coverage.",
    "HTTP success is not correctness goodput; sparse tails are not SLA/confidence evidence.",
    "Finite repetitions and selected victims do not certify all workflows or causal performance wins.",
    "Long idle/autowake and long-lived-agent journeys remain separate experiments, not squeezed into a short recovery phase.",
]


def _preset(sid, name, family, load, workflows, checks, hypothesis, pressure, positive, duration=360):
    return {
        "id": sid, "name": name, "family": family,
        "spec": {"scenario_id": sid, "target": "lane", "template": "pt-base", "label": name,
                 "duration_s": duration, "warmup_s": 30, "recovery_s": 120, "reps": 3,
                 "dangerous": False, "load": load, "workflows": workflows, "checks": checks},
        "resource_hypothesis": hypothesis,
        "measured_quantities": _COMMON_MEASUREMENTS + pressure,
        "positive_evidence_needed": [
            "Complete passing run, healthy same-identity baseline, sufficient victim repetitions, no hidden failures.",
            "Every configured generator starts and completes real operations without harness saturation.",
            "All requested client oracles pass, recovery is observed, and cleanup is verified.",
        ] + positive,
        "unproven_coverage": _COMMON_UNPROVEN,
        "safety": SAFETY,
    }


def _closed(gid, level):
    # Lane's native level is large: .6 selects knee and .2 selects small.
    return {"gen": gid, "intensity": .6 if level == "knee" else .2, "level": level}


_PRESETS = [
    _preset("api-read-pressure", "API read pressure", "api_reads", [_closed("C8", "knee")],
            ["W1", "W5", "W6", "W7"], ["exec.rtt", "wf.files.atomic_visibility"],
            "Dashboard/SDK GET fan-out competes for CP request and metadata service, not guest CPU saturation.",
            ["C8 knee: 4 boxes, nominal 100 scheduled reads/s in 60-second rounds; actual admission/completion required",
             "CP /health round-trip and GET outcomes/latency; victim interruption and recovery"],
            ["Recorded GET operations and non-saturated arrivals; nominal 100/s alone proves no achieved rate."], 300),
    _preset("file-io-pressure", "Client-verified file I/O pressure", "file_io", [_closed("C11", "small")],
            ["W1", "W5", "W7"], _FILE_CHECKS,
            "Concurrent files API transfers compete for edge/guest I/O; verified payloads distinguish throughput from corruption.",
            ["C11 small: 2 boxes, 64 MiB per client transfer round; raw transfer bytes are not tapped API request bytes",
             "host disk busy/iowait and recorded client verification bytes, paths and failure categories"],
            ["Completed SHA-checked transfer rounds plus real client-oracled victim checkpoints; absent byte counters stay unavailable."]),
    _preset("stop-snapshot-churn", "Stop/snapshot churn", "stop_snapshot", [_closed("C3", "knee")],
            ["W1", "W5", "W6", "W7"], _FILE_CHECKS,
            "Verified dirty RAM followed by concurrent stop/start contends for snapshot write/upload and restore paths.",
            ["C3 knee: 12 boxes; requested 512 MiB dirty RAM each, capped to a quarter of actual guest RAM",
             "dirty_memory_mb, stop/start outcomes, snapshot-related victim steps, disk/iowait and recovery"],
            ["Positive verified dirty_memory_mb, completed stop/start rounds and no lifecycle/fixture-invalid flags."]),
    _preset("create-burst", "Create bursts over ten seconds", "create_burst", [_closed("C1", "knee")],
            ["W1", "W5", "W6"], ["lifecycle.create_exec_delete", "wf.files.atomic_visibility"],
            "The existing C1 schedule spreads concurrent creates over ten seconds, stressing placement and first-exec admission.",
            ["C1 knee: 24 scheduled create/first-exec/delete jobs per round over 10 seconds; not a constant-rate ramp",
             "create admission/refusals, first-exec outcomes, victim lifecycle timings and recovery"],
            ["Completed create→verified first exec→delete rounds with recorded failures/refusals retained."]),
    _preset("resume-burst", "State-checked resume bursts", "resume_burst", [_closed("C2", "small")],
            ["W1", "W5", "W6", "W7"], ["wf.files.stop_start", "wf.files.atomic_visibility"],
            "Concurrent starts of stopped stateful guests contend for restore; local and published-then-evicted rounds differ.",
            ["C2 small: 4 boxes, 32 MiB armed state and a live process each; concurrent starts",
             "local/remote round evidence, state-probe errors, unpublished snapshots, resume steps and recovery"],
            ["Completed state-verified starts; remote restore is unproven unless a published-then-evicted round was recorded."]),
    _preset("cpu-contention", "CPU noisy-neighbour contention", "cpu_contention", [_closed("C14", "knee")],
            ["W1", "W5", "W6", "W7"], ["exec.rtt", "wf.files.atomic_visibility"],
            "Two 4-vCPU guests spin CPUs and fsync disk rewrites; this is coupled CPU/I/O contention, not a pure CPU experiment.",
            ["C14 knee: 2 guests × 4 vCPU/4096 MiB; each round spins all guest vCPUs and rewrites a 256 MiB file for 60 seconds",
             "host CPU, iowait and disk busy alongside victim exec/terminal/preview/log latency"],
            ["Completed noisy-neighbour rounds and observed CPU pressure; family label alone cannot establish CPU saturation."]),
    _preset("tenant-contention", "Cross-tenant write contention", "tenant_contention", [_closed("C6", "small")],
            ["W1", "W5", "W6", "W7"], ["exec.rtt", "wf.files.atomic_visibility"],
            "Other organizations exceed their write limit while victim-org requests probe fairness and isolation.",
            ["C6 small: 2 boxes, nominal 25 arrivals/s per represented org; every 40th arrival is create/delete churn",
             "aggressor 429/503 versus victim outcomes, harness drops, org-separated progress and recovery"],
            ["Distinct aggressor/victim organizations and real aggressor throttling with victim progress; aggregate 429s alone prove no fairness."]),
    _preset("mixed-arrivals-read-file", "Open arrivals with read and file pressure", "mixed_arrivals",
            [{"gen": "mix", "rate_x": 1.0}, _closed("C8", "small"), _closed("C11", "small")],
            ["W1", "W5", "W6", "W7"], _FILE_CHECKS,
            "Poisson production-operation arrivals overlap GET fan-out and verified file transfers to probe shared bottlenecks.",
            ["mix configured/offered/sent/admitted/completed cohorts and harness share; not a ramp or synthetic burst",
             "C8 small: 1 box, nominal 20 reads/s; C11 small: 2 boxes, 64 MiB per transfer client",
             "overlap of real generator activity, victim timing, verified file bytes and post-load recovery"],
            ["Observed open-arrival cohort without saturation and overlapping completed C8/C11 activity; configured concurrency alone is unproven."], 420),
]


def scenario_presets():
    """Return independent API-compatible presets; callers cannot mutate the reviewed matrix."""
    return copy.deepcopy(_PRESETS)


def get_scenario(scenario_id):
    return next((p for p in scenario_presets() if p["id"] == scenario_id), None)


def scenario_catalog():
    return {"version": 1, "scope": "bounded isolated-lane hypotheses, not achieved-pressure certification",
            "safety": copy.deepcopy(SAFETY), "scenarios": scenario_presets(),
            "comparison_policy": "actual configuration and complete compatible evidence only; never pooled percentiles or causal/statistical win claims"}


def _canonical(value):
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            raise ValueError("configuration numbers must be finite")
        return int(value) if value == int(value) else value
    if isinstance(value, list):
        return [_canonical(v) for v in value]
    if isinstance(value, dict):
        return {k: _canonical(v) for k, v in sorted(value.items())}
    raise ValueError("configuration must contain only JSON values")


def configuration(spec):
    """Canonicalize a normalized spec, not a label or mutable preset lookup.

    Victim/check/generator order and multiplicity are retained: startup order and
    sequential probes affect admission and finite-window coverage. Wait/label/id
    affect scheduling/display, not the experiment. Missing phases never acquire
    invented defaults; effective target/template identity is required separately.
    """
    keys = ("target", "duration_s", "warmup_s", "recovery_s", "reps", "load", "workflows", "checks")
    if not isinstance(spec, dict) or any(key not in spec for key in keys):
        raise ValueError("normalized configuration is incomplete")
    result = {key: copy.deepcopy(spec[key]) for key in keys}
    result.update(template=spec.get("template", ""), dangerous=bool(spec.get("dangerous", False)))
    for key in ("benchmark_profile", "journey_reps", "dynamic_cases", "case_sandbox_budget"):
        if key in spec:
            result[key] = copy.deepcopy(spec[key])
    if not isinstance(result["target"], str) or not result["target"]:
        raise ValueError("normalized target is missing")
    for key in ("duration_s", "warmup_s", "recovery_s", "reps"):
        value = result[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            raise ValueError(f"invalid normalized {key}")
    if not isinstance(result["load"], list) or any(not isinstance(e, dict) or not e.get("gen") for e in result["load"]):
        raise ValueError("invalid normalized generators")
    for key in ("workflows", "checks"):
        if not isinstance(result[key], list) or any(not isinstance(e, str) for e in result[key]):
            raise ValueError(f"invalid normalized {key}")
    return _canonical(result)


def configuration_signature(spec):
    raw = json.dumps(configuration(spec), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


def scenario_identity(spec):
    sid = spec.get("scenario_id")
    preset = get_scenario(sid)
    nominal = configuration_signature(preset["spec"]) if preset else None
    try:
        actual = configuration_signature(spec)
    except ValueError as exc:
        return {"scenario_id": sid, "configuration_signature": None,
                "nominal_configuration_signature": nominal, "customized": None,
                "configuration_unavailable_reason": str(exc)}
    return {"scenario_id": sid, "configuration_signature": actual,
            "nominal_configuration_signature": nominal,
            "customized": actual != nominal if nominal else None}


def _positive(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


def _interval_seconds(start, end):
    if not all(isinstance(value, (int, float)) and not isinstance(value, bool)
               and math.isfinite(value) and value >= 0 for value in (start, end)):
        return None
    return end - start if end > start else None


def _workflow_proven(wf, grades, required):
    outcomes = wf.get("outcomes") or {}
    repetitions = wf.get("repetitions") or []
    return (wf.get("observed_repetitions", 0) >= required and not wf.get("missing_repetitions", 1)
            and outcomes.get("pass", 0) >= required
            and not any(n for status, n in outcomes.items() if status != "pass")
            and len(repetitions) >= required
            and all(r.get("status") == "pass" and r.get("grade") in ("✓", "~") for r in repetitions)
            and len(grades) >= required and all(g in ("✓", "~") for g in grades))


def _file_proven(file_check):
    totals = file_check.get("totals") or {}
    outcomes = file_check.get("outcomes") or {}
    return (_positive(totals.get("verified_checkpoints")) and _positive(outcomes.get("pass"))
            and not any(totals.get(k) for k in ("verification_failures", "metadata_mismatches", "byte_mismatches",
                                              "missing_path_failures", "read_failures", "inventory_failures", "state_loss"))
            and not any(n for status, n in outcomes.items() if status != "pass"))


def _complete_reasons(run):
    """Fail closed even when a stale summary says PASS or contains one older pass."""
    problems = []
    spec, summary = run.get("spec") or {}, run.get("summary") or {}
    evidence = summary.get("evidence") or {}
    if run.get("state") != "done" or summary.get("verdict") != "PASS":
        problems.append("run is not done with a PASS verdict")
    if summary.get("partial") or summary.get("worker_errors") or summary.get("suspect") or summary.get("brake") or summary.get("stopped_by"):
        problems.append("partial, interrupted, confounded or incomplete run")
    if summary.get("verdict_reasons"):
        problems.append("recorded verdict reasons are not empty")
    running_s = summary.get("running_s")
    if not _positive(running_s) or running_s + .5 < spec.get("duration_s", 0):
        problems.append("requested running window is incomplete")
    if evidence.get("version") != 1:
        problems.append("missing or unsupported versioned evidence")
    window = evidence.get("window") or {}
    measured_s = _interval_seconds(window.get("start"), window.get("end"))
    declared_s = window.get("duration_s")
    if (measured_s is None or not _positive(declared_s)
            or measured_s + .5 < spec.get("duration_s", 0)
            or declared_s + .5 < spec.get("duration_s", 0)
            or abs(measured_s - declared_s) > .5):
        problems.append("missing or incomplete measured running window")
    cleanup = summary.get("after_exit") or summary.get("cleanup") or {}
    sweeps = [summary.get("cleanup") or {}, summary.get("after_exit") or {}]
    if (cleanup.get("leaked") != 0 or cleanup.get("error") or cleanup.get("unverified")
            or any(s.get("leaked") or s.get("error") or s.get("unverified") for s in sweeps)
            or summary.get("leaked") or summary.get("state_loss")):
        problems.append("cleanup or state preservation is failed/unverified")
    required = max(3, spec.get("reps", 3))
    for wid in spec.get("workflows", []):
        wf = (evidence.get("workflows") or {}).get(wid) or {}
        import loadlab_metrics
        stress_required = loadlab_metrics.workflow_repetitions(spec, wid)
        grades = (summary.get("rep_grades") or {}).get(wid) or []
        if (not _workflow_proven(wf, grades, stress_required)
                or (summary.get("grades") or {}).get(wid) not in ("✓", "~")
                or ((summary.get("baselines") or {}).get(wid) or {}).get("_reps", 0) < required):
            problems.append(f"workflow {wid} lacks complete passing repetitions/baseline")
    for cid in spec.get("checks", []):
        check = (summary.get("checks") or {}).get(cid) or {}
        observations = check.get("observations") or []
        if (not _positive(check.get("pass")) or not observations
                or any(check.get(k) for k in ("fail", "error", "skip"))
                or any(o.get("status") != "pass" for o in observations)):
            problems.append(f"check {cid} has missing/nonpassing observations")
        if cid.startswith("wf.files."):
            file_check = ((evidence.get("file_verification") or {}).get("by_check") or {}).get(cid) or {}
            if not _file_proven(file_check):
                problems.append(f"file check {cid} lacks passing client-oracled checkpoints")
    invalid = ("skipped", "error", "stop_error", "teardown_error", "still_running_after_join", "round_errors",
               "generator_invalid", "setup_short", "correctness_failures", "state_lost", "platform_errors")
    for entry in spec.get("load", []):
        gid = entry["gen"]
        gen = ((summary.get("load") or {}).get("generators") or {}).get(gid) or {}
        measured = ((evidence.get("generators") or {}).get("recorded") or {}).get(gid) or {}
        if (gen.get("status") != "started" or measured.get("availability") != "observed"
                or any(gen.get(k) for k in invalid)):
            problems.append(f"generator {gid} is missing/incomplete/nonpassing")
        if gid.startswith("C") and (not _positive(gen.get("ops")) or not _positive(gen.get("rounds"))):
            problems.append(f"generator {gid} has no completed operations/rounds")
        if gid == "mix":
            mix = gen.get("summary") or {}
            if not _positive(mix.get("sent_n")) or not _positive(mix.get("completed_n")) or mix.get("harness_share", 1) > .01:
                problems.append("open arrivals are missing or harness-saturated")
        if gid.startswith("scenario:") and (not gen.get("runs") or any(r.get("status") != "pass" for r in gen["runs"])):
            problems.append(f"generator {gid} has missing/nonpassing scenario rounds")
    if spec.get("load") and not _positive((evidence.get("requests") or {}).get("n")):
        problems.append("no independently recorded load requests")
    if spec.get("recovery_s", 0):
        recovery = evidence.get("recovery") or {}
        recorded_recovery = summary.get("recovery") or {}
        if (recorded_recovery.get("verdict") != "PASS" or recorded_recovery.get("verdict_reasons")
                or recorded_recovery.get("worker_errors") or not recorded_recovery.get("shutdown_verified")):
            problems.append("saved recovery outcome is missing/nonpassing despite any passing evidence snapshot")
        recovery_window = recovery.get("window") or []
        recovery_s = (_interval_seconds(*recovery_window)
                      if isinstance(recovery_window, (list, tuple)) and len(recovery_window) == 2 else None)
        if (recovery.get("requested_s") != spec["recovery_s"]
                or recovery.get("availability") != "observed" or recovery.get("verdict") != "PASS"
                or not recovery.get("shutdown_verified") or recovery.get("verdict_reasons")
                or recovery.get("worker_errors")
                or recovery_s is None or recovery_s + .5 < spec["recovery_s"]
                or measured_s is None or recovery_window[0] < window["end"]):
            problems.append("recovery evidence is missing/incomplete/nonpassing or generators did not stop")
        for cid in spec.get("checks", []):
            check = (recovery.get("checks") or {}).get(cid) or {}
            if (not _positive(check.get("pass")) or not check.get("observations")
                    or any(check.get(k) for k in ("fail", "skip", "error"))
                    or any(o.get("status") != "pass" for o in check.get("observations") or [])):
                problems.append(f"recovery check {cid} has missing/nonpassing observations")
            if cid.startswith("wf.files."):
                file_check = ((recovery.get("file_verification") or {}).get("by_check") or {}).get(cid) or {}
                if not _file_proven(file_check):
                    problems.append(f"recovery file check {cid} lacks passing client-oracled checkpoints")
        for wid in spec.get("workflows", []):
            grades = (recovery.get("rep_grades") or {}).get(wid) or []
            wf = (recovery.get("workflows") or {}).get(wid) or {}
            if (not _workflow_proven(wf, grades, required)
                    or (recovery.get("grades") or {}).get(wid) not in ("✓", "~")):
                problems.append(f"recovery workflow {wid} lacks complete passing repetitions")
    return problems


def comparison_eligibility(runs):
    """Gate regression interpretation without pooling or selecting the latest passing run.

    Every supplied run is retained. This is compatibility/completeness, not a statistical
    test, causal attribution, or evidence that a resource hypothesis was achieved.
    """
    runs = list(runs)
    reasons, identities = [], []
    if len(runs) < 2:
        reasons.append({"run_id": None, "code": "insufficient_runs", "detail": "at least two saved runs are required"})
    for run in runs:
        rid = run.get("id")
        spec = run.get("spec") or {}
        source = ((run.get("summary") or {}).get("evidence") or {}).get("source") or {}
        try:
            signature = configuration_signature(spec)
        except (ValueError, TypeError):
            signature = None
            reasons.append({"run_id": rid, "code": "missing_configuration", "detail": "actual normalized saved spec is missing/incomplete"})
        if not source.get("configuration_signature") or source.get("configuration_signature") != signature:
            reasons.append({"run_id": rid, "code": "configuration_unproven", "detail": "recorded instrument configuration identity is missing or does not match the saved spec"})
        identity = {"target": spec.get("target"), "configuration_signature": signature}
        for key in ("instrument_sha256", "baseline_identity", "product_identity"):
            identity[key] = source.get(key)
            if not identity[key]:
                reasons.append({"run_id": rid, "code": "missing_" + key, "detail": f"legacy/missing {key}; identity must not be inferred"})
        evidence = (run.get("summary") or {}).get("evidence") or {}
        window = evidence.get("window")
        window = window if isinstance(window, dict) else {}
        measured_end = window.get("end")
        recovery = evidence.get("recovery")
        recovery_window = recovery.get("window") if isinstance(recovery, dict) else []
        recovery_window = recovery_window if isinstance(recovery_window, (list, tuple)) else []
        if len(recovery_window) == 2 and isinstance(recovery_window[1], (int, float)) and not isinstance(recovery_window[1], bool):
            measured_end = max(measured_end, recovery_window[1]) if isinstance(measured_end, (int, float)) else recovery_window[1]
        runtime, problem = product_observer.bound_signature(source, window.get("start"), measured_end)
        identity["runtime_identity"] = runtime
        if problem:
            reasons.append({"run_id": rid, "code": problem,
                            "detail": "complete observed CP/host snapshots must match and enclose measurement; legacy or uncertain identity is not inferred"})
        identities.append(identity)
        try:
            problems = _complete_reasons(run)
        except (ValueError, TypeError, KeyError, AttributeError):
            problems = ["saved evidence has malformed/incomplete fields"]
        for problem in problems:
            reasons.append({"run_id": rid, "code": "incomplete_evidence", "detail": problem})
    if identities:
        for key in ("target", "configuration_signature", "instrument_sha256", "baseline_identity", "product_identity", "runtime_identity"):
            if any(i[key] != identities[0][key] for i in identities[1:]):
                reasons.append({"run_id": None, "code": "different_" + key, "detail": f"saved runs have different {key}; labels/families are not compatibility"})
    return {"eligible": not reasons, "reasons": reasons, "run_ids": [r.get("id") for r in runs],
            "identities": identities, "side_by_side": True, "pooled_percentiles": False,
            "statistical_performance_win": False, "causal_performance_win": False,
            "scope": "compatible complete receipts permit descriptive regression inspection only; pressure remains to be demonstrated"}

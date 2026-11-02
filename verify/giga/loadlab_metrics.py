"""Versioned evidence from recorded observations, never reconstructed legacy summaries."""
from __future__ import annotations

import hashlib
import json
import re
import math


FILE_COUNTERS = (
    "verified_checkpoints", "verified_logical_bytes", "verified_file_reads",
    "verified_path_comparisons", "verified_absence_comparisons", "verification_failures",
    "metadata_mismatches", "byte_mismatches", "missing_path_failures", "read_failures", "inventory_failures",
    "state_loss", "fixture_bytes",
    "atomic_read_attempts", "atomic_read_successes", "atomic_valid_reads",
    "atomic_write_attempts", "atomic_write_successes", "atomic_pattern_a_reads", "atomic_pattern_b_reads",
    "atomic_overlap_reads", "atomic_overlap_writes", "atomic_overlap_ms", "atomic_violations",
    "atomic_empty_reads", "atomic_partial_reads", "atomic_mixed_reads", "atomic_unexpected_reads",
    "atomic_stale_reads", "atomic_read_failures", "atomic_write_failures", "atomic_http_failures",
    "atomic_timeouts", "atomic_transport_failures", "atomic_response_failures",
    "atomic_concurrency_failures", "atomic_worker_failures", "atomic_worker_cancellations",
    "atomic_workers_joined", "atomic_final_checkpoints",
)


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def discrete_count(value):
    """Producer event/resource counts are integers, never booleans or measurements."""
    return type(value) is int and value >= 0


def dormant_window_encloses(observation, window):
    """Bracketed stop/resume timing, not continuous physical dormancy attestation."""
    if not isinstance(observation, dict):
        return False
    interval = observation.get("t")
    resume, completed = observation.get("resume_started_at"), observation.get("actual_completed_at")
    return (observation.get("observation_scope") == "dormant_window"
            and isinstance(window, (list, tuple)) and len(window) == 2
            and all(number(value) for value in window)
            and isinstance(interval, (list, tuple)) and len(interval) == 2
            and all(number(value) for value in interval) and number(resume) and number(completed)
            and interval[0] <= window[0] < window[1] <= resume <= completed
            and resume <= interval[1]
            and math.isclose(completed, interval[1], rel_tol=0, abs_tol=.01))


def qualified_journeys(spec, evidence, window, definition, scope):
    """Every declared homogeneous journey must be timed and enclosed, not merely graded."""
    wid = definition["journey_id"]
    rows = ((evidence.get("workflows") or {}).get(wid) or {}).get("repetitions")
    required = workflow_repetitions(spec, wid)
    if (not isinstance(rows, list) or len(rows) != required or not isinstance(window, (list, tuple))
            or len(window) != 2 or not all(number(t) for t in window) or window[0] >= window[1]):
        return False
    ids, intervals = set(), set()
    for row in rows:
        if not isinstance(row, dict):
            return False
        sid, interval, wall = row.get("sample_id"), row.get("t"), row.get("wall_ms")
        completed = row.get("actual_completed_at")
        if (not isinstance(sid, str) or not sid or sid in ids or row.get("status") != "pass"
                or row.get("grade") not in ("✓", "~") or row.get("executed") is not True
                or row.get("oracle_verified") is not True or row.get("timing_verified") is not True
                or row.get("scope") != scope or row.get("includes_retries_and_waits") is not True
                or any(row.get(key) != definition[key] for key in ("journey_id", "oracle_id", "definition_sha256"))
                or not number(wall) or wall <= 0 or not isinstance(interval, (list, tuple))
                or len(interval) != 2 or not all(number(t) for t in interval)
                or not window[0] <= interval[0] < interval[1] <= window[1]
                or not number(completed) or not interval[0] < completed <= window[1]
                or not math.isclose(completed, interval[1], rel_tol=0, abs_tol=.01)
                or tuple(interval) in intervals
                or not math.isclose((interval[1] - interval[0]) * 1000, wall, rel_tol=1e-6, abs_tol=.001)):
            return False
        ids.add(sid)
        intervals.add(tuple(interval))
    return True


def distribution(values):
    """Linear-interpolated sample quantiles; tail labels describe rank resolution, not confidence."""
    return _sorted_distribution(sorted(v for v in values if number(v)))


def _sorted_distribution(values):
    """Quantiles over an owned, sorted list of already validated observations."""
    n = len(values)

    def percentile(p):
        if not n:
            return None
        rank = (n - 1) * p / 100
        lo, hi = math.floor(rank), math.ceil(rank)
        return round(values[lo] + (values[hi] - values[lo]) * (rank - lo), 3)

    return {"n": n, "p50_ms": percentile(50), "p95_ms": percentile(95), "p99_ms": percentile(99),
            "max_ms": round(values[-1], 3) if n else None,
            "availability": "observed" if n else "unavailable",
            "tail_qualification": {"p95": "unavailable" if not n else "sparse" if n < 20 else "supported",
                                   "p99": "unavailable" if not n else "sparse" if n < 100 else "supported"}}


def outcome(code):
    if 200 <= code < 300:
        return "2xx"
    if code in (429, 503):
        return str(code)
    if 400 <= code < 500:
        return "other4xx"
    if 500 <= code < 600:
        return "other5xx"
    return "transport" if code == 0 else "other"


def counts(rows):
    result = dict.fromkeys(("2xx", "other4xx", "429", "503", "other5xx", "transport", "other"), 0)
    for row in rows:
        result[outcome(row[2])] += 1
    return result


def client_wait_ms(wall, attempt):
    """A residual needs compatible containing-call and last-attempt measurements."""
    return wall - attempt if number(wall) and number(attempt) and attempt <= wall else None


def request_latency(rows):
    result = {cohort: {} for cohort in ("all", "success", "failed")}
    for metric, index in (("wall_ms", 3), ("last_attempt_ms", 4), ("client_wait_ms", None)):
        samples = {cohort: [] for cohort in result}
        for row in rows:
            cohort = "success" if 200 <= row[2] < 300 else "failed"
            value = row[index] if index is not None else client_wait_ms(row[3], row[4])
            if number(value):
                samples["all"].append(value)
                samples[cohort].append(value)
        for cohort in samples:
            samples[cohort].sort()
            result[cohort][metric] = _sorted_distribution(samples[cohort])
    return result


def attempt_evidence(rows, attempts, waits, start, end, observer_coverage=None):
    """Attempt completions, retry decisions, and completed wait intervals are distinct cohorts."""
    valid = number(start) and number(end) and end > start
    observed_calls = sum(len(r) > 5 and r[5] is True for r in rows)
    missing_calls = len(rows) - observed_calls
    selected = [a for a in (attempts or []) if start <= a["end"] < end] if valid else []
    observer_contexts = observer_coverage.get("observer_contexts", 0) if observer_coverage is not None else None
    unobserved_contexts = observer_coverage.get("unobserved_contexts", 0) if observer_coverage is not None else None
    # Empty arrays alone do not establish that an attempt observer was ever installed.
    available = valid and attempts is not None and bool(observer_contexts or observed_calls or attempts or waits)
    partial = bool(missing_calls or unobserved_contexts)
    availability = ("unavailable" if not available else "partial" if partial
                    else "observed" if selected else "no_observations")
    attempt_rows = [(a["end"], a["op"], a["code"], a["elapsed_ms"]) for a in selected]
    by_op = {}
    for row in attempt_rows:
        by_op.setdefault(row[1], []).append(row)
    attempt_result = {
        "availability": availability,
        "scope": "within this Tap source only: Ctx.req urlopen attempts completing in [start,end), including intermediate refusals and transport failures; urllib-internal redirect hops are not separately traced; independent of final logical-call cohort; partial counts are observed lower bounds, not reconstructed totals",
        "n": len(selected) if available else None,
        "outcomes": counts(attempt_rows) if available else None,
        "completed_per_s": round(len(selected) / (end - start), 6) if available else None,
        "latency_ms": distribution(a["elapsed_ms"] for a in selected),
        "by_operation": {op: {"n": len(samples), "outcomes": counts(samples),
                              "latency_ms": distribution(r[3] for r in samples)}
                         for op, samples in sorted(by_op.items())},
        "coverage": {"logical_calls_with_observer_n": observed_calls,
                     "logical_calls_without_observer_n": missing_calls,
                     "contexts_with_observer_n": observer_contexts,
                     "contexts_without_observer_n": unobserved_contexts,
                     "availability": "unavailable" if not available else "partial" if partial else "observed",
                     "scope": "within this Tap source only; context counts are run-wide registrations, not continuous window coverage; logical coverage counts use final completions in [start,end), not the attempt cohort; partial counts are observed lower bounds; no all-traffic coverage or attempts/request ratio is inferred"}}
    decisions = [a for a in selected if a["retry"]]
    completed = [w for w in (waits or []) if start <= w["end"] < end] if valid else []
    overlap = [w for w in (waits or []) if w["start"] < end and w["end"] > start] if valid else []
    waits_available = available and waits is not None
    wait_availability = ("unavailable" if not waits_available else "partial" if partial
                         else "observed" if completed or overlap else "no_observations")
    retry_result = {
        "availability": availability,
        "scope": "within this Tap source only: retry decisions selected by the refused attempt's completion in [start,end); terminal or retry-disabled refusals are attempts, not retry decisions; zero decisions says nothing about untapped traffic",
        "decisions_n": len(decisions) if available else None,
        "by_status": {str(code): sum(a["code"] == code for a in decisions) for code in (429, 503)} if available else None,
        "waits": {
            "availability": wait_availability,
            "completed_n": len(completed) if waits_available else None,
            "requested_ms": distribution(w["requested_ms"] for w in completed),
            "actual_ms": distribution(w["elapsed_ms"] for w in completed),
            "overlap_n": len(overlap) if waits_available else None,
            "overlap_actual_ms": round(sum(max(0, min(w["end"], end) - max(w["start"], start)) * 1000
                                          for w in overlap), 3) if waits_available else None,
            "cross_boundary_n": sum(w["start"] < start or w["end"] >= end for w in overlap) if waits_available else None,
            "scope": "requested/actual distributions use waits completing in [start,end); actual is measured monotonic sleep elapsed, not wall-minus-last-attempt; overlap_actual_ms clips only completed measured wait intervals to [start,end), summed across calls (not wall utilization); unfinished sleeps are not yet observable and never credited"}}
    return attempt_result, retry_result


def request_evidence(rows, start, end, *, source="load", attempts=None, waits=None, observer_coverage=None):
    valid_window = number(start) and number(end) and end > start
    rows = [r for r in rows if start <= r[0] < end] if valid_window else []
    outcomes = counts(rows)
    duration = end - start if valid_window else None
    by_op = {}
    for row in rows:
        by_op.setdefault(row[1], []).append(row)
    attempt_result, retry_result = attempt_evidence(rows, attempts, waits, start, end, observer_coverage)
    return {"availability": "observed" if rows else "no_observations" if valid_window else "unavailable",
            "source": source,
            "scope": f"recorded tapped Ctx.req logical calls with source={source!r}; final response only; excludes raw file/edge/stream transfers, untapped workflow/check/telemetry requests and calls before wrapping; not all-traffic goodput",
            "window": {"start": start, "end": end, "duration_s": duration,
                       "selection": "logical and attempt completions in [start,end); retry decisions by refused-attempt completion; measured completed-wait overlap is clipped to [start,end)"},
            "n": len(rows), "outcomes": outcomes,
            "attempts": attempt_result, "retries": retry_result,
            "completed_per_s": round(len(rows) / duration, 6) if duration and rows else None,
            "response_2xx_per_s": round(outcomes["2xx"] / duration, 6) if duration and rows else None,
            "correctness_goodput_per_s": None,
            "correctness_goodput_unavailable_reason": "HTTP 2xx is response success, not an oracle-verified operation",
            "timing_scope": "one sample per completed logical call; wall includes all attempts/backoff; last_attempt is Ctx.req's returned duration; client_wait is wall minus last_attempt (earlier attempts, backoff and client overhead), not isolated backoff; missing/invalid duration or last_attempt greater than wall leaves client_wait unavailable, not zero",
            "latency": request_latency(rows),
            "by_operation": {op: {"n": len(samples), "outcomes": counts(samples), "latency": request_latency(samples)}
                             for op, samples in sorted(by_op.items())}}


def load_window_evidence(spec, points, start, end, generators):
    """Require independently observed progress, not lifetime setup/drain counters."""
    reasons, observed = [], {}
    valid = number(start) and number(end) and start < end
    snapshots = [p.get("generator_progress") for p in points
                 if isinstance(p, dict) and isinstance(p.get("generator_progress"), dict)
                 and valid and number(p["generator_progress"].get("observed_at"))
                 and start <= p["generator_progress"]["observed_at"] < end]
    snapshots.sort(key=lambda p: p["observed_at"])
    ids = [entry["gen"] for entry in spec.get("load", [])]
    if not valid or not ids:
        reasons.append("missing running window or configured independent load")
    if len(snapshots) < 2:
        reasons.append("at least two actual in-window progress observations are required")
    elif any(a["observed_at"] == b["observed_at"] for a, b in zip(snapshots, snapshots[1:])):
        reasons.append("generator progress observations must have distinct actual timestamps")
    elif (snapshots[0]["observed_at"] - start > 2.5 or end - snapshots[-1]["observed_at"] > 2.5
          or any(b["observed_at"] - a["observed_at"] > 2.5 for a, b in zip(snapshots, snapshots[1:]))):
        reasons.append("generator observation coverage has an unproven boundary or gap")
    for gid in ids:
        record = generators.get(gid) or {}
        ready = record.get("ready_at")
        rows = [(s["observed_at"], s["generators"].get(gid) if isinstance(s.get("generators"), dict) else None) for s in snapshots]
        complete = rows and all(isinstance(row, dict) for _, row in rows)
        if not number(ready) or not valid or ready > start or record.get("status") != "started":
            reasons.append(gid + ": setup was not proven complete before the running window")
        if not complete:
            reasons.append(gid + ": missing generator-specific progress")
            observed[gid] = {"availability": "unavailable", "counter_delta": None}
            continue
        primary = rows[0][1].get("primary_counter")
        expected_primary = ("verified_file_roundtrips" if gid == "C11" else "response_2xx" if gid == "mix"
                            else "completed" if gid.startswith("scenario:") else "ops" if gid.startswith("C") else None)
        values = [row["counters"].get(primary) if isinstance(row.get("counters"), dict) and isinstance(primary, str) else None for _, row in rows]
        counters_valid = (expected_primary is not None and primary == expected_primary
                          and all(row.get("primary_counter") == primary for _, row in rows)
                          and all(discrete_count(value) for value in values))
        delta = values[-1] - values[0] if counters_valid else None
        if not all(row.get("active") is True for _, row in rows):
            reasons.append(gid + ": load worker was not active throughout observed running checkpoints")
        if (not counters_valid or any(b < a for a, b in zip(values, values[1:]))
                or delta is None or delta <= 0):
            reasons.append(gid + ": no monotonic verified work increment between in-window checkpoints")
        observed[gid] = {"availability": "observed" if counters_valid else "unavailable",
                         "observations": len(rows), "primary_counter": primary,
                         "first": rows[0][0], "last": rows[-1][0], "counter_delta": delta}
    try:
        raw = json.dumps({"running_window": [start, end], "snapshots": snapshots,
                          "ready_at": {gid: (generators.get(gid) or {}).get("ready_at") for gid in ids}},
                         sort_keys=True, separators=(",", ":"), allow_nan=False)
        digest = "sha256:" + hashlib.sha256(raw.encode()).hexdigest()
    except (TypeError, ValueError):
        reasons.append("progress evidence is not finite canonical JSON")
        digest = None
    return {"executed": bool(snapshots), "verified": not reasons, "running_window": [start, end],
            "generators": observed, "reasons": reasons,
            "evidence_sha256": digest,
            "scope": "configured independent workers: ready before measurement, active at bounded <=2.5s checkpoints, positive primary-counter delta between actual in-window checkpoints; not setup/drain throughput or continuous physical attestation"}


def dynamic_case_evidence(spec, recorded, start, end):
    """Whole-bank accounting; smoke selection or clean final sweeps cannot erase case failures."""
    import dynamic_cases
    definitions = {row["case_id"]: row for row in dynamic_cases.catalog()}
    raw = recorded if isinstance(recorded, dict) else {}
    rows = raw.get("results")
    rows = rows if isinstance(rows, list) else []
    counts = dict.fromkeys(("pass", "fail", "skip", "error", "unknown"), 0)
    seen, duplicate, executed, passed, failed = set(), set(), set(), set(), set()
    invalid = 0
    valid_window = number(start) and number(end) and start < end
    observed_failures = 0
    for row in rows:
        if not isinstance(row, dict):
            invalid += 1
            continue
        status = row.get("status")
        counts[status if isinstance(status, str) and status in counts else "unknown"] += 1
        observed_failures += status == "fail" or row.get("oracle_outcome") == "fail"
        cid = row.get("case_id")
        if not isinstance(cid, str):
            invalid += 1
            continue
        definition = definitions.get(cid)
        if (status == "fail" or row.get("oracle_outcome") == "fail") and definition:
            failed.add(cid)
        if cid in seen:
            duplicate.add(cid)
        seen.add(cid)
        if not definition or any(row.get(key) != definition[key] for key in ("feature_id", "oracle_id", "definition_sha256")):
            invalid += 1
            continue
        if row.get("executed") is True:
            executed.add(cid)
        interval = row.get("t")
        inside = (valid_window and isinstance(interval, (list, tuple)) and len(interval) == 2
                  and all(number(value) for value in interval) and start <= interval[0] < interval[1] <= end)
        cleanup = row.get("cleanup")
        cleanup = cleanup if isinstance(cleanup, dict) else {}
        if (status == "pass" and row.get("executed") is True and row.get("oracle_verified") is True
                and row.get("oracle_outcome") == "pass"
                and type(row.get("rep")) is int and row["rep"] == 0 and inside
                and isinstance(row.get("evidence_sha256"), str) and re.fullmatch(r"sha256:[0-9a-f]{64}", row["evidence_sha256"])
                and cleanup.get("status") == "pass" and not cleanup.get("failure_categories")
                and not cleanup.get("pending_operations") and not cleanup.get("quarantined")):
            passed.add(cid)
    passed.difference_update(failed | duplicate)
    cleanup = raw.get("cleanup")
    cleanup = cleanup if isinstance(cleanup, dict) else {}
    cleanup_verified = (cleanup.get("status") == "pass"
                        and all(discrete_count(cleanup.get(key)) and cleanup[key] == 0
                                for key in ("remaining_sandboxes", "remaining_snapshots"))
                        and not cleanup.get("failure_categories")
                        and not cleanup.get("pending_operations") and not cleanup.get("quarantined"))
    policy = spec.get("dynamic_cases") or {}
    identity_matches = (raw.get("case_set_id") == dynamic_cases.CASE_SET_ID
                        and raw.get("case_set_sha256") == policy.get("case_set_sha256") == dynamic_cases.bank_sha256())
    complete = identity_matches and cleanup_verified and not invalid and not duplicate and len(passed) == len(definitions)
    return {"case_set_id": dynamic_cases.CASE_SET_ID, "case_set_sha256": dynamic_cases.bank_sha256(),
            "defined": len(definitions), "observed": len(seen & definitions.keys()), "executed": len(executed),
            "passed": len(passed), "failed": len(failed), "unproven": len(definitions) - len(passed | failed),
            "outcomes": counts, "observed_failures": observed_failures, "invalid_records": invalid,
            "duplicate_case_ids": sorted(duplicate), "identity_matches": identity_matches,
            "complete": complete, "cleanup_verified": cleanup_verified, "cleanup": cleanup,
            "recorded": bool(rows), "results_file": "dynamic-cases.json",
            "scope": "one rep of every pinned bank case, exact oracle definitions and fully enclosed execution; retained reusable family guests are not per-case leaks; final owned cleanup must be verified; no feature-wide certification inferred"}


def workflow_repetitions(spec, row):
    overrides = spec.get("journey_reps") or {}
    return overrides.get(row, spec.get("reps", 3)) if isinstance(overrides, dict) else spec.get("reps", 3)


def _workflow_timing_cohort(rep, start, end, kind):
    if kind == "window" and dormant_window_encloses(rep, [start, end]):
        return "brackets_window"
    interval = rep.get("t")
    if (not number(start) or not number(end) or start >= end
            or not isinstance(interval, (list, tuple)) or len(interval) != 2
            or not all(number(t) for t in interval) or interval[0] > interval[1]):
        return "unavailable"
    finish = interval[1]
    if "actual_completed_at" in rep:
        completed = rep["actual_completed_at"]
        if (not number(completed) or completed < interval[0]
                or not math.isclose(completed, finish, rel_tol=0, abs_tol=.01)):
            return "unavailable"
        finish = max(finish, completed)
    if finish <= start:
        return "before_window"
    if interval[0] >= end:
        return "after_window"
    if start <= interval[0] and finish <= end:
        return "in_window"
    return "crosses_window"


def _workflow_samples(reps, grades):
    statuses = dict.fromkeys(("pass", "fail", "skip", "error", "unknown"), 0)
    grade_counts, steps = {}, {}
    for rep in reps:
        status = rep.get("status")
        statuses[status if status in statuses else "unknown"] += 1
        for step, value in (rep.get("steps") or {}).items():
            if number(value):
                samples = steps.setdefault(step, {"all": [], "success": [], "failed": []})
                samples["all"].append(value)
                samples["success" if status == "pass" else "failed"].append(value)
    for grade in grades:
        grade_counts[grade] = grade_counts.get(grade, 0) + 1
    return {"observed_repetitions": len(reps), "outcomes": statuses, "grade_counts": grade_counts,
            "steps": {step: {cohort: distribution(values) for cohort, values in samples.items()}
                      for step, samples in sorted(steps.items())}}


def _continuity_evidence(cont):
    """Bounded numeric witnesses, never preview URLs, bodies or transport error text."""
    if not isinstance(cont, dict):
        return {}
    result = {key: cont[key] for key in ("duration_s", "max_gap_ms", "max_gap_at", "ws_max_gap_ms", "ws_max_gap_at")
              if number(cont.get(key))}
    result.update({key: cont[key] for key in ("n", "n_echo", "http_errors", "ws_closes")
                   if discrete_count(cont.get(key))})
    channel = cont.get("ws_max_gap_socket")
    if discrete_count(channel) and channel < 4:
        result["ws_max_gap_socket"] = channel
    for source, name in (("lat", "latency_ms"), ("ws_rtt", "websocket_rtt_ms")):
        values = cont.get(source)
        if isinstance(values, dict):
            result[name] = {key: values[key] for key in ("p50", "p90", "p99", "max")
                            if number(values.get(key))}
            if discrete_count(values.get("n")):
                result[name]["n"] = values["n"]
    channels = cont.get("ws_samples")
    if isinstance(channels, dict):
        result["ws_samples"] = {}
        for channel in range(4):
            value = channels.get(channel, channels.get(str(channel)))
            if discrete_count(value):
                result["ws_samples"][str(channel)] = value
    if isinstance(cont.get("codes"), list):
        result["failure_statuses"] = [code for code in cont["codes"]
                                     if discrete_count(code) and code <= 599][:5]
    return result


def workflow_evidence(spec, repetitions, rep_grades, kinds, start, end):
    result = {}
    for row in spec.get("workflows", []):
        kind = kinds.get(row, "unknown")
        reps = repetitions.get(row) or []
        grades = rep_grades.get(row) or []
        cohorts = {key: [] for key in ("before_window", "in_window", "crosses_window", "after_window", "brackets_window", "unavailable")}
        for index, rep in enumerate(reps):
            cohorts[_workflow_timing_cohort(rep, start, end, kind)].append(index)
        result[row] = {
            "kind": kind, "requested_repetitions": workflow_repetitions(spec, row),
            "required_repetitions": max(3, workflow_repetitions(spec, row)),
            "missing_repetitions": max(0, max(3, workflow_repetitions(spec, row)) - len(reps)),
            **_workflow_samples(reps, grades), "window": [start, end],
            "repetitions": [{"status": rep.get("status", "unknown"),
                             "grade": grades[i] if i < len(grades) else None, "t": rep.get("t"),
                             **({"continuity": _continuity_evidence(rep.get("cont"))}
                                if kind == "continuous" else {}),
                             **{key: rep[key] for key in ("wall_ms", "scheduled_at", "dispatch_lag_ms", "sample_id",
                                                         "oracle_id", "definition_sha256", "oracle_verified",
                                                         "includes_retries_and_waits", "executed", "journey_id", "scope",
                                                         "timing_verified", "actual_completed_at", "observation_scope",
                                                         "resume_started_at") if key in rep}}
                            for i, rep in enumerate(reps)],
            "timing_cohorts": {
                key: _workflow_samples([reps[i] for i in indexes], [grades[i] for i in indexes if i < len(grades)])
                for key, indexes in cohorts.items()},
            "timing_cohort_scope": "fully enclosed observations only in in_window; declared window workflows use actual bracketed stop/resume proof in brackets_window, not continuous attestation; before/after/crossing or missing/inconsistent timing remain separate; actual completion must agree within 10ms; timing cohorts are not correctness qualification",
            "step_scope": "one recorded step value per repetition (check timing medians where provided), not pooled underlying request timings; all observed reps including drain after running window; continuous rows are window slices, not completed transactions; success means rep status pass, not a proven grade; missing steps are not zero",
            "correctness_goodput_per_s": None,
            "correctness_goodput_unavailable_reason": "no explicit whole-workflow oracle count recorded; statuses, timing and continuous slices cannot establish transaction goodput"}
    return result


def file_evidence(checks):
    """Only explicitly emitted checkpoint counters are creditable, even on a failed check."""
    totals, by_check, starts, ends = {}, {}, [], []
    for cid, check in checks.items():
        records = [record for record in check.get("observations", [])
                   if any(key in (record.get("metrics") or {}) for key in FILE_COUNTERS if key != "state_loss")]
        if not records:
            continue
        subtotal, statuses, local_start, local_end = {}, {}, [], []
        for record in records:
            status = record.get("status", "unknown")
            statuses[status] = statuses.get(status, 0) + 1
            for key in FILE_COUNTERS:
                value = (record.get("metrics") or {}).get(key)
                if number(value):
                    subtotal[key] = subtotal.get(key, 0) + value
                    totals[key] = totals.get(key, 0) + value
            window = record.get("t")
            if isinstance(window, (list, tuple)) and len(window) == 2 and all(number(v) for v in window) and window[1] >= window[0]:
                local_start.append(window[0])
                local_end.append(window[1])
        starts.extend(local_start)
        ends.extend(local_end)
        by_check[cid] = {"observations": len(records), "outcomes": statuses, "totals": subtotal,
                         "window": [min(local_start), max(local_end)] if local_start else None}
    # Rate denominator must cover every counted observation, not only those with timestamps.
    timed = sum(len(check.get("observations", [])) for cid, check in checks.items() if cid in by_check)
    recorded = sum(check["observations"] for check in by_check.values())
    duration = max(ends) - min(starts) if starts and timed == recorded and len(starts) == recorded else None
    return {"availability": "observed" if by_check else "unavailable",
            "scope": "actual check result metrics only, including drain/cleanup outside running window; successful checkpoint counters are retained even if a later checkpoint fails; logical bytes count repeated comparisons, not unique data; fixture_bytes is fixture size, not verified coverage; absent counters unavailable",
            "totals": totals, "by_check": by_check,
            "window": [min(starts), max(ends)] if duration is not None else None,
            "verified_checkpoints_per_s": round(totals["verified_checkpoints"] / duration, 6)
            if duration and duration > 0 and "verified_checkpoints" in totals else None,
            "verified_logical_bytes_per_s": round(totals["verified_logical_bytes"] / duration, 6)
            if duration and duration > 0 and "verified_logical_bytes" in totals else None,
            "denominator_s": duration if duration and duration > 0 else None}


def generator_evidence(spec, generators):
    recorded = {}
    rate_fields = ("offered_per_s", "achieved_offered_per_s", "sent_per_s", "admitted_per_s",
                   "completed_per_s", "offered_n", "sent_n", "admitted_n", "completed_n",
                   "completed_in_window_n", "harness_n", "harness_share", "offered_span_s")
    for entry in spec.get("load", []):
        gid = entry["gen"]
        source = generators.get(gid) or {}
        mix = gid == "mix"
        scenario = gid.startswith("scenario:")
        summary = (source.get("summary") or {}) if mix else {}
        operations = source.get("ops") if not mix else sum(
            values["n"] for values in (summary.get("ops") or {}).values() if number(values.get("n")))
        if mix and not summary.get("ops"):
            operations = None
        rounds = len(source["runs"]) if scenario and isinstance(source.get("runs"), list) else source.get("rounds")
        recorded[gid] = {
            "kind": "open_loop" if mix else "scenario" if scenario else "closed_loop",
            "status": source.get("status", "not_started"),
            "availability": "observed" if number(operations) or number(rounds) else "unavailable",
            "rounds": rounds if number(rounds) else None,
            "operations": operations if number(operations) else None,
            "errors": source.get("errors") if number(source.get("errors")) else None,
            **{key: summary[key] if number(summary.get(key)) else None for key in rate_fields},
            "scope": ("mix's own scored intended-arrival cohort after its warmup; offered_span_s is its rate denominator, "
                      "not the engine running window; offered_per_s is configured nominal rate; "
                      "achieved_offered_per_s is observed arrivals; completed_n includes drained responses while "
                      "completed_per_s uses completed_in_window_n; harness_share is across all generated arrivals "
                      "including warmup, while harness_n is the scored cohort"
                      if mix else "generator's own completed rounds/operations including setup, warmup and drain; "
                      "closed-loop/scenario generators have no independently scheduled offered RPS")}
        transfer_fields = ("verified_file_roundtrips", "verified_upload_payload_bytes", "verified_download_payload_bytes")
        if any(number(source.get(key)) for key in transfer_fields):
            recorded[gid]["file_transfers"] = {
                **{key: source.get(key) if number(source.get(key)) else None for key in transfer_fields},
                "scope": "Only completed upload + guest SHA + independent client download/length/SHA verified roundtrips; "
                         "cumulative generator lifetime includes warmup and drain; logical payload bytes, not unique data or wire bytes; "
                         "failed/partial transfers are excluded and no running-window byte rate is inferred"}
    return {"configured": spec.get("load", []), "recorded": recorded}


def build_evidence(spec, request_scopes, repetitions, rep_grades, kinds, checks, start, end, generators=None):
    scoped = {}
    for source, records in (request_scopes or {}).items():
        scoped[source] = request_evidence(records["logical"], start, end, source=source,
                                          attempts=records["attempts"], waits=records["waits"],
                                          observer_coverage=records)
    return {"version": 1, "source": {"schema": "loadlab.evidence.v1", "instrument": "loadlab_engine.Tap + recorded workflow/check results"},
            "quantile_method": "linear interpolation over recorded samples; never average per-window percentiles",
            "tail_qualification_scope": "rank resolution only, not confidence or an SLA: p95 sparse below 20 samples; p99 sparse below 100",
            "window": {"start": start, "end": end,
                       "duration_s": end - start if number(start) and number(end) and end > start else None,
                       "selection": "completion in [start,end)"},
            "requests": scoped.get("load") or request_evidence([], start, end),
            "request_scopes": scoped if request_scopes is not None else None,
            "workflows": workflow_evidence(spec, repetitions, rep_grades, kinds, start, end),
            "generators": generator_evidence(spec, generators or {}),
            "file_verification": file_evidence(checks)}


def recovery_evidence(spec, recorded, baselines):
    """Grade the separate post-shutdown observations with the continuity oracle, never a health guess."""
    import checks_continuity as cc
    import core

    raw = recorded or {}
    requested = spec.get("recovery_s", 0)
    start, end = raw.get("window") or [None, None]
    deadline = raw.get("deadline")
    valid_window = number(start) and number(end) and end > start and number(deadline) and deadline > start
    reasons = []

    def add(outcome, code, scope, detail):
        reasons.append({"outcome": outcome, "code": code, "scope": scope, "detail": detail})

    def inside(observation):
        window = observation.get("t")
        return (valid_window and isinstance(window, (tuple, list)) and len(window) == 2
                and all(number(v) for v in window) and start <= window[0] <= window[1] <= end
                and window[1] <= deadline)

    if not raw.get("shutdown_verified"):
        add("INVALID", "recovery_shutdown_unverified", "recovery", "not every requested generator has verified shutdown")
    if not valid_window or end < deadline or deadline - start != requested:
        add("INVALID", "recovery_window_incomplete", "recovery", "requested recovery observation window was not completed")
    for detail in raw.get("worker_errors") or []:
        add("INVALID", "recovery_worker_incomplete", "recovery", detail)
    checks = raw.get("checks") or {}
    first_successes = []
    for cid in spec.get("checks", []):
        check = checks.get(cid) or {}
        observations = check.get("observations") or []
        failed = [o for o in observations if o.get("status") == "fail"]
        proven_failures = [o for o in failed if o.get("failure_category") != core.StateProbeIncomplete.category
                           or core.is_state_loss(o)]
        if proven_failures or check.get("fail", 0) > len(failed):
            add("FAIL", "recovery_check_failure", cid,
                next((o.get("detail") or "correctness check failed" for o in proven_failures),
                     check.get("last_fail") or "correctness check failed"))
        if any(core.is_state_loss(observation) for observation in observations):
            add("FAIL", "recovery_state_loss", cid, "recovery check recorded state loss")
        if any(o.get("failure_category") == core.StateProbeIncomplete.category for o in observations):
            add("INVALID", "recovery_check_incomplete", cid, "check could not establish state")
        if not observations:
            add("INVALID", "recovery_check_unproven", cid, "no recovery check observations")
        if any(not inside(observation) for observation in observations):
            add("INVALID", "recovery_check_late", cid, "check observation is missing timing or completed outside recovery deadline")
        if check.get("error") or check.get("skip") or any(o.get("status") not in ("pass", "fail") for o in observations):
            add("INVALID", "recovery_check_incomplete", cid, "check was skipped or its probe did not complete")
        successes = [o["t"][1] for o in observations if o.get("status") == "pass" and inside(o)]
        if not successes:
            add("INVALID", "recovery_check_unproven", cid, "no passing check completed within recovery window")
        else:
            first_successes.append(min(successes))
    repetitions = raw.get("repetitions") or {}
    rep_grades, grades, why = {}, {}, {}
    required = max(3, spec.get("reps", 3))
    for row in spec.get("workflows", []):
        reps = repetitions.get(row) or []
        graded, notes = [], []
        for rep in reps:
            grade_input = ({**rep, "status": "error"}
                           if rep.get("failure_category") == core.StateProbeIncomplete.category and not core.is_state_loss(rep)
                           else rep)
            grade, details, _severity = cc.grade_rep(row, grade_input, baselines.get(row) or {})
            if core.is_state_loss(rep):
                grade, details = "✗", [*details, "recovery workflow recorded state loss"]
            if not inside(rep):
                details = [*details, "repetition is missing timing or completed outside recovery deadline"]
                if grade != "✗":
                    grade = "?"
                add("INVALID", "recovery_workflow_late", row, "repetition did not complete inside recovery window")
            graded.append({"grade": grade})
            notes.extend(details)
        grade = cc.grade_cell(graded, required_reps=required)
        grades[row], rep_grades[row] = grade, [g["grade"] for g in graded]
        if notes:
            why[row] = sorted(set(notes))
        if grade == "✗":
            add("FAIL", "recovery_workflow_failure", row, "; ".join(why.get(row) or ["workflow correctness/interruption failure"]))
        elif grade not in ("✓", "~"):
            add("INVALID", "recovery_workflow_unproven", row, "; ".join(why.get(row) or ["missing workflow repetitions"]))
        if len(reps) < required:
            add("INVALID", "recovery_missing_repetitions", row, f"need {required} recovery repetitions")
        if (baselines.get(row) or {}).get("_reps", 0) < required:
            add("INVALID", "recovery_missing_baseline", row, "no healthy matching C0 with enough repetitions")
    if not spec.get("checks") and not spec.get("workflows"):
        add("INVALID", "recovery_no_probes", "recovery", "recovery requested without any correctness check or workflow")
    workflows = workflow_evidence({**spec, "journey_reps": {}}, repetitions, rep_grades,
                                  {row: cc.ROWS[row][0] for row in spec.get("workflows", [])}, start, end)
    for row, workflow in workflows.items():
        workflow["observations"] = repetitions.get(row) or []
        workflow["step_scope"] = "recovery-only measured workflow results and continuous slices; no stress observations"
    observed = valid_window and bool(any(check.get("observations") for check in checks.values()) or
                                     any(repetitions.values()))
    return {"requested_s": requested, "availability": "observed" if observed else "unavailable",
            "verdict": "FAIL" if any(r["outcome"] == "FAIL" for r in reasons) else "INVALID" if reasons else "PASS",
            "verdict_reasons": reasons, "window": [start, end], "deadline": deadline,
            "shutdown_verified": bool(raw.get("shutdown_verified")), "generators": raw.get("generators") or {},
            "checks": checks, "workflows": workflows, "grades": grades, "rep_grades": rep_grades, "why": why,
            "file_verification": file_evidence(checks), "worker_errors": raw.get("worker_errors") or [],
            "first_observed_full_check_success_delay_s":
                round(max(first_successes) - start, 6)
                if raw.get("shutdown_verified") and spec.get("checks") and len(first_successes) == len(spec["checks"]) else None,
            "full_check_success_scope": "first time every selected correctness check had an individually passing "
                                        "in-window observation after verified shutdown; not simultaneous health, "
                                        "workflow recovery, or full-system recovery time"}

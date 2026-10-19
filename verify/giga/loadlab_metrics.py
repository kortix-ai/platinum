"""Versioned evidence from recorded observations, never reconstructed legacy summaries."""
from __future__ import annotations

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
    "atomic_concurrency_failures", "atomic_worker_failures", "atomic_workers_joined", "atomic_final_checkpoints",
)


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def distribution(values):
    """Linear-interpolated sample quantiles; tail labels describe rank resolution, not confidence."""
    values = sorted(v for v in values if number(v))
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


def request_latency(rows):
    result = {}
    for cohort, samples in (("all", rows), ("success", [r for r in rows if 200 <= r[2] < 300]),
                            ("failed", [r for r in rows if not 200 <= r[2] < 300])):
        attempts = [r for r in samples if number(r[4])]
        result[cohort] = {"wall_ms": distribution(r[3] for r in samples),
                          "last_attempt_ms": distribution(r[4] for r in attempts),
                          "client_wait_ms": distribution(max(0, r[3] - r[4]) for r in attempts if number(r[3]))}
    return result


def attempt_evidence(rows, attempts, waits, start, end):
    """Attempt completions, retry decisions, and completed wait intervals are distinct cohorts."""
    valid = number(start) and number(end) and end > start
    observed_calls = sum(len(r) > 5 and r[5] is True for r in rows)
    missing_calls = len(rows) - observed_calls
    selected = [a for a in (attempts or []) if start <= a["end"] < end] if valid else []
    available = valid and attempts is not None and (not missing_calls or bool(attempts) or bool(waits) or bool(observed_calls))
    availability = ("unavailable" if not available else "partial" if missing_calls
                    else "observed" if selected else "no_observations")
    attempt_rows = [(a["end"], a["op"], a["code"], a["elapsed_ms"]) for a in selected]
    by_op = {}
    for row in attempt_rows:
        by_op.setdefault(row[1], []).append(row)
    attempt_result = {
        "availability": availability,
        "scope": "Ctx.req urlopen attempts completing in [start,end), including intermediate refusals and transport failures; urllib-internal redirect hops are not separately traced; independent of final logical-call cohort; partial counts are observed lower bounds, not reconstructed totals",
        "n": len(selected) if available else None,
        "outcomes": counts(attempt_rows) if available else None,
        "completed_per_s": round(len(selected) / (end - start), 6) if available else None,
        "latency_ms": distribution(a["elapsed_ms"] for a in selected),
        "by_operation": {op: {"n": len(samples), "outcomes": counts(samples),
                              "latency_ms": distribution(r[3] for r in samples)}
                         for op, samples in sorted(by_op.items())},
        "coverage": {"logical_calls_with_observer_n": observed_calls,
                     "logical_calls_without_observer_n": missing_calls,
                     "scope": "coverage counts use final logical completions in [start,end), not the attempt cohort; no attempts/request ratio is inferred"}}
    decisions = [a for a in selected if a["retry"]]
    completed = [w for w in (waits or []) if start <= w["end"] < end] if valid else []
    overlap = [w for w in (waits or []) if w["start"] < end and w["end"] > start] if valid else []
    waits_available = available and waits is not None
    wait_availability = ("unavailable" if not waits_available else "partial" if missing_calls
                         else "observed" if completed or overlap else "no_observations")
    retry_result = {
        "availability": availability,
        "scope": "retry decisions selected by the refused attempt's completion in [start,end); terminal or retry-disabled refusals are attempts, not retry decisions",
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


def request_evidence(rows, start, end, *, attempts=None, waits=None):
    valid_window = number(start) and number(end) and end > start
    rows = [r for r in rows if start <= r[0] < end] if valid_window else []
    outcomes = counts(rows)
    duration = end - start if valid_window else None
    by_op = {}
    for row in rows:
        by_op.setdefault(row[1], []).append(row)
    attempt_result, retry_result = attempt_evidence(rows, attempts, waits, start, end)
    return {"availability": "observed" if rows else "no_observations" if valid_window else "unavailable",
            "scope": "load-generator tapped Ctx.req logical calls; final response only; excludes raw file/edge transfers and untapped check requests",
            "n": len(rows), "outcomes": outcomes,
            "attempts": attempt_result, "retries": retry_result,
            "completed_per_s": round(len(rows) / duration, 6) if duration and rows else None,
            "response_2xx_per_s": round(outcomes["2xx"] / duration, 6) if duration and rows else None,
            "correctness_goodput_per_s": None,
            "correctness_goodput_unavailable_reason": "HTTP 2xx is response success, not an oracle-verified operation",
            "timing_scope": "one sample per completed logical call; wall includes all attempts/backoff; last_attempt is Ctx.req's returned duration; client_wait is wall minus last_attempt (earlier attempts, backoff and client overhead), not isolated backoff; missing attempt duration stays unavailable",
            "latency": request_latency(rows),
            "by_operation": {op: {"n": len(samples), "outcomes": counts(samples), "latency": request_latency(samples)}
                             for op, samples in sorted(by_op.items())}}


def workflow_evidence(spec, repetitions, rep_grades, kinds, start, end):
    result = {}
    for row in spec.get("workflows", []):
        reps = repetitions.get(row) or []
        grades = rep_grades.get(row) or []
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
        result[row] = {
            "kind": kinds.get(row, "unknown"), "requested_repetitions": spec.get("reps", 3),
            "required_repetitions": max(3, spec.get("reps", 3)), "observed_repetitions": len(reps),
            "missing_repetitions": max(0, max(3, spec.get("reps", 3)) - len(reps)),
            "outcomes": statuses, "grade_counts": grade_counts, "window": [start, end],
            "repetitions": [{"status": rep.get("status", "unknown"),
                             "grade": grades[i] if i < len(grades) else None, "t": rep.get("t")}
                            for i, rep in enumerate(reps)],
            "steps": {step: {cohort: distribution(values) for cohort, values in samples.items()}
                      for step, samples in sorted(steps.items())},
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


def build_evidence(spec, rows, repetitions, rep_grades, kinds, checks, start, end, generators=None, *, attempts=None, waits=None):
    return {"version": 1, "source": {"schema": "loadlab.evidence.v1", "instrument": "loadlab_engine.Tap + recorded workflow/check results"},
            "quantile_method": "linear interpolation over recorded samples; never average per-window percentiles",
            "tail_qualification_scope": "rank resolution only, not confidence or an SLA: p95 sparse below 20 samples; p99 sparse below 100",
            "window": {"start": start, "end": end,
                       "duration_s": end - start if number(start) and number(end) and end > start else None,
                       "selection": "completion in [start,end)"},
            "requests": request_evidence(rows, start, end, attempts=attempts, waits=waits),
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
    workflows = workflow_evidence(spec, repetitions, rep_grades,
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

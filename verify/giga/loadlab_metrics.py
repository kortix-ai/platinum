"""Versioned evidence from recorded observations, never reconstructed legacy summaries."""
from __future__ import annotations

import math


FILE_COUNTERS = (
    "verified_checkpoints", "verified_logical_bytes", "verified_file_reads",
    "verified_path_comparisons", "verified_absence_comparisons", "verification_failures",
    "metadata_mismatches", "byte_mismatches", "missing_path_failures", "read_failures", "inventory_failures",
    "state_loss", "fixture_bytes",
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


def request_evidence(rows, start, end):
    valid_window = number(start) and number(end) and end > start
    rows = [r for r in rows if start <= r[0] < end] if valid_window else []
    outcomes = counts(rows)
    duration = end - start if valid_window else None
    by_op = {}
    for row in rows:
        by_op.setdefault(row[1], []).append(row)
    return {"availability": "observed" if rows else "no_observations" if valid_window else "unavailable",
            "scope": "load-generator tapped Ctx.req logical calls; final response only; excludes raw file/edge transfers and untapped check requests",
            "n": len(rows), "outcomes": outcomes,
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
    return {"configured": spec.get("load", []), "recorded": recorded}


def build_evidence(spec, rows, repetitions, rep_grades, kinds, checks, start, end, generators=None):
    return {"version": 1, "source": {"schema": "loadlab.evidence.v1", "instrument": "loadlab_engine.Tap + recorded workflow/check results"},
            "quantile_method": "linear interpolation over recorded samples; never average per-window percentiles",
            "tail_qualification_scope": "rank resolution only, not confidence or an SLA: p95 sparse below 20 samples; p99 sparse below 100",
            "window": {"start": start, "end": end,
                       "duration_s": end - start if number(start) and number(end) and end > start else None,
                       "selection": "completion in [start,end)"},
            "requests": request_evidence(rows, start, end),
            "workflows": workflow_evidence(spec, repetitions, rep_grades, kinds, start, end),
            "generators": generator_evidence(spec, generators or {}),
            "file_verification": file_evidence(checks)}

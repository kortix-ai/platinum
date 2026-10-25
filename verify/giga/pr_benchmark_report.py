"""Read-only PR Markdown adapter over saved Giga and immutable decision reports.

No runs, retries, rescoring or statistical decisions happen here. ``runtime_evidence``
comes from the trusted executor, not PR metadata. Its ``live``/``benchmark`` sections
contain native ``source`` (product_identity/product_observation) and running_window,
plus run_id (Giga), run_ids (nightly), or decision_id/candidate_run_ids (benchmark).
Only loadlab_identity.bound_signature qualifies those native endpoint observations.
"""
from __future__ import annotations

import argparse
import copy
import html
import json
import math
from pathlib import Path
import re
from urllib.parse import urlsplit

import benchmark_receipts
import loadlab_decision
import loadlab_identity
from deploy import loadlab_nightly


def _object(value):
    return value if isinstance(value, dict) else {}


def _count(value):
    return value if type(value) is int and value >= 0 else None


def _number(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def _text(value):
    """Render identifiers, never diagnostic bodies or arbitrary serialized objects."""
    value = str(value) if isinstance(value, (str, int, float)) else "unavailable"
    value = " ".join(value.split())[:240]
    # Defense in depth for accidental credential-bearing identifiers.
    if re.search(r"(?i)(bearer\s|token[=:]|password[=:]|secret[=:]|(?:sk|pk)[_-](?:live|test)[_-])", value):
        return "[redacted]"
    value = html.escape(value, quote=True)
    return re.sub(r"([\\`*_{}\[\]()#+.!|~>-])", r"\\\1", value)


def _url(value):
    if not isinstance(value, str) or any(c.isspace() or ord(c) < 32 for c in value):
        return None
    try:
        parsed = urlsplit(value)
        # Query/fragment and userinfo may contain credentials. Never echo them.
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or parsed.query or parsed.fragment
                or any(c in value for c in '<>\\')):
            return None
        return value.replace("(", "%28").replace(")", "%29")
    except ValueError:
        return None


def _source_binding(evidence, expected_sha, *, run_ids=None, decision=None):
    evidence = _object(evidence)
    source = _object(evidence.get("source"))
    proof = _object(source.get("product_observation"))
    before = _object(proof.get("before")).get("control_plane_version")
    after = _object(proof.get("after")).get("control_plane_version")
    window = evidence.get("running_window")
    signature, reason = None, "missing_runtime_identity"
    if isinstance(window, list) and len(window) == 2:
        signature, reason = loadlab_identity.bound_signature(source, *window)
    bound_ids = evidence.get("run_ids")
    if bound_ids is None and evidence.get("run_id") is not None:
        bound_ids = [evidence["run_id"]]
    if decision is not None:
        bound_ids = evidence.get("candidate_run_ids")
        run_ids = decision.get("candidate_run_ids")
        if not decision.get("id") or evidence.get("decision_id") != decision.get("id"):
            reason = "decision_identity_unbound"
    if (not isinstance(run_ids, list) or not run_ids or not isinstance(bound_ids, list)
            or any(not isinstance(rid, str) or not rid for rid in run_ids + bound_ids)
            or len(set(run_ids)) != len(run_ids) or len(set(bound_ids)) != len(bound_ids)
            or set(bound_ids) != set(run_ids)):
        reason = "run_identity_unbound"
    expected_version = "git:" + expected_sha
    exact = signature is not None and reason is None and before == after == expected_version
    if not exact and reason is None:
        reason = "source_mismatch"
    return {"exact": exact, "before": before, "after": after, "runtime_identity": signature,
            "reason": reason, "run_ids": run_ids if isinstance(run_ids, list) else []}


def _dynamic_coverage(live):
    """Project saved native case/load counters, never shrink a partial bank."""
    plan = live.get("native_plan")
    if not isinstance(plan, dict):
        return None
    loads, case_count = plan.get("load_ids"), _count(plan.get("case_count"))
    digest = plan.get("case_set_sha256")
    valid = (isinstance(loads, list) and len(loads) == 8 and all(isinstance(lid, str) and lid for lid in loads)
             and len(set(loads)) == 8 and case_count is not None and case_count >= 500
             and isinstance(plan.get("case_set_id"), str) and bool(plan["case_set_id"])
             and isinstance(digest, str) and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", digest))
    if not valid:
        return {"required_loads": None, "complete_loads": None, "required_case_loads": None,
                "passed_case_loads": None, "failed_case_loads": None, "unproven_case_loads": None}
    passed, failed, complete = 0, 0, 0
    runs = live.get("runs") or []
    for lid in loads:
        matching = [run for run in runs if isinstance(run, dict) and run.get("preset") == lid]
        if len(matching) != 1:
            continue
        run = matching[0]
        bank = _object(run.get("dynamic_cases"))
        if (bank.get("case_set_id") != plan.get("case_set_id") or bank.get("case_set_sha256") != digest
                or _count(bank.get("defined")) != case_count):
            continue
        values = {name: _count(bank.get(name)) for name in ("observed", "executed", "passed", "failed", "unproven")}
        if (any(value is None or value > case_count for value in values.values())
                or values["passed"] + values["failed"] + values["unproven"] != case_count):
            continue
        passed += values["passed"]
        failed += values["failed"]
        complete += (bank.get("complete") is True and bank.get("identity_matches") is True
                     and bank.get("cleanup_verified") is True and run.get("state") == "done"
                     and run.get("verdict") == "PASS" and values["observed"] == values["executed"] == values["passed"] == case_count
                     and values["failed"] == values["unproven"] == 0)
    required = case_count * len(loads)
    return {"required_loads": len(loads), "complete_loads": complete, "required_case_loads": required,
            "passed_case_loads": passed, "failed_case_loads": failed,
            "unproven_case_loads": required - passed - failed}


def _live(live):
    """Project native counts; never turn an absent/empty cohort into a pass."""
    live = _object(live)
    blockers = []
    loads = {"required": None, "completed": None}
    regressions = []
    if isinstance(live.get("scorecard"), dict):
        card = live["scorecard"]
        counts = _object(card.get("counts"))
        required = _count(card.get("planned"))
        passed, failed, skipped, errors = (_count(counts.get(k)) for k in ("pass", "fail", "skip", "error"))
        observed = _count(card.get("n"))
        missing = max(0, required - observed) if required is not None and observed is not None else None
        valid_counts = (all(v is not None for v in (passed, failed, skipped, errors, observed, required))
                        and required > 0 and observed == sum((passed, failed, skipped, errors))
                        and observed <= required)
        failing = _count(counts.get("fail"))
        status = "FAIL" if failing or benchmark_receipts.demonstrated_failure(card) else "PASS"
        if not valid_counts or card.get("incomplete") or card.get("timed_out") or missing or skipped or errors:
            blockers.append("live_incomplete")
        diff = _object(live.get("diff"))
        for key in ("regression", "known", "new_failing", "flaky"):
            for row in diff.get(key) or []:
                if isinstance(row, dict):
                    regressions.append({"kind": key, "check": row.get("check")})
        if diff.get("regression"):
            status = "FAIL"
        if blockers and status != "FAIL":
            status = "INVALID"
        return {"status": status, "required": required, "passed": passed, "failed": failed,
                "skipped": skipped, "errors": errors, "missing": missing,
                "run_ids": [card["run"]] if card.get("run") else [], "loads": loads,
                "regressions": regressions, "blockers": blockers,
                "metadata_sha": card.get("sha")}
    if isinstance(live.get("runs"), list):
        native = loadlab_nightly.report_verdict(copy.deepcopy(live))
        coverage = native["coverage"]
        required = len(coverage["requested"])
        passed = len(coverage["passed_under_valid_load"])
        failed = len(coverage["failed"])
        failed_runs = sum(run.get("verdict") == "FAIL" for run in native["runs"])
        unproven_runs = sum(run.get("verdict") not in ("PASS", "FAIL") for run in native["runs"])
        missing = len(set(coverage["requested"]) - set(coverage["observed"]))
        runs = native["runs"]
        loads = {"required": len(runs) + len(native.get("submission_errors") or []),
                 "completed": sum(r.get("state") == "done" for r in runs)}
        counters = {
            name: [_count(_object(_object(run.get("checks")).get(cid)).get(name))
                   for run in runs for cid in run.get("requested_checks") or []]
            for name in ("skip", "error")
        }
        skipped, errors = (sum(values) if values and all(value is not None for value in values) else None
                           for values in counters.values())
        for run in runs:
            if run.get("regressions"):
                regressions.append({"kind": "regression", "check": run.get("preset")})
        status = native["verdict"]
        failure_observations = []
        for run in runs:
            observation = _object(run.get("native_failure_observation"))
            failed_oracles = _count(observation.get("failed"))
            if observation.get("source") == "status.json.dynamic_progress.failed" and failed_oracles:
                failure_observations.append({"run_id": run.get("id"), "failed": failed_oracles,
                                             "source": observation["source"]})
        if failure_observations:
            status = "FAIL"
        dynamic = _dynamic_coverage(native)
        if (dynamic is not None and dynamic.get("failed_case_loads")
                or any(_object(run.get("dynamic_cases")).get("observed_failures")
                       for run in runs if isinstance(run, dict))):
            status = "FAIL"
        if dynamic is not None and (
                dynamic["required_loads"] != 8 or dynamic["complete_loads"] != 8
                or not dynamic["required_case_loads"]
                or dynamic["passed_case_loads"] != dynamic["required_case_loads"]
                or dynamic["failed_case_loads"] or dynamic["unproven_case_loads"]):
            blockers.append("dynamic_cases_incomplete")
            if status != "FAIL":
                status = "INVALID"
        if (not required or passed != required or loads["completed"] != loads["required"]
                or native.get("unfinished") or skipped is None or errors is None or skipped or errors):
            blockers.append("live_incomplete")
            if status != "FAIL":
                status = "INVALID"
        return {"status": status, "required": required, "passed": passed, "failed": failed,
                "skipped": skipped, "errors": errors, "missing": missing,
                "count_scope": "unique registered check IDs", "failed_runs": failed_runs, "unproven_runs": unproven_runs,
                "excluded_checks": len(_object(native.get("selection")).get("excluded") or []),
                "run_ids": [r.get("id") for r in runs], "loads": loads,
                "native_failure_observations": failure_observations,
                "dynamic": dynamic, "regressions": regressions, "blockers": blockers, "metadata_sha": None}
    return {"status": "INVALID", "required": None, "passed": None, "failed": None,
            "skipped": None, "errors": None, "missing": None, "run_ids": [], "loads": loads,
            "regressions": [], "blockers": ["live_report_missing"], "metadata_sha": None}


def build_report(*, repository, pr_number, expected_candidate_sha, runtime_evidence=None,
                 live_report=None, benchmark_decision=None, evidence_links=(), require_benchmark=True):
    """Return consumer-visible structured verdicts and their concise Markdown report.

    Missing optional artifacts intentionally produce INVALID/unavailable, including
    when called before dispatch or after a blocked/unfinished execution. Saved
    benchmark decisions are consumed verbatim, not recomputed or replaced.
    """
    if not isinstance(expected_candidate_sha, str) or not re.fullmatch(r"[0-9a-f]{40}", expected_candidate_sha):
        raise ValueError("expected_candidate_sha must be a full 40-character Git SHA")
    live = _live(live_report)
    if benchmark_receipts.demonstrated_failure(live_report):
        live["status"] = "FAIL"
    record = _object(benchmark_decision)
    result = _object(record.get("result"))
    evidence = _object(runtime_evidence)
    bindings = {"live": _source_binding(evidence.get("live"), expected_candidate_sha, run_ids=live["run_ids"]),
                "benchmark": _source_binding(evidence.get("benchmark"), expected_candidate_sha, decision=record)}
    blockers = list(live["blockers"])
    for arm, binding in bindings.items():
        if (arm == "live" or require_benchmark) and not binding["exact"]:
            blockers.append(arm + ":" + binding["reason"])
    live["native_status"] = live["status"]
    if not bindings["live"]["exact"] and live["status"] != "FAIL":
        live["status"] = "INVALID"
    benchmark_status = result.get("status") if result.get("status") in ("PASS", "FAIL", "INVALID") else "INVALID"
    benchmark_blockers = []
    if not result:
        benchmark_blockers.append("benchmark_decision_missing")
    if result.get("decision_id") != loadlab_decision.DECISION_ID or result.get("schema_version") != 1:
        benchmark_blockers.append("benchmark_decision_identity")
    manifest_hash = record.get("manifest_sha256")
    if (not isinstance(manifest_hash, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", manifest_hash)
            or result.get("manifest_sha256") != manifest_hash
            or record.get("pin_id") != manifest_hash.removeprefix("sha256:")):
        benchmark_blockers.append("benchmark_manifest_unbound")
    reasons = result.get("reasons")
    if not isinstance(reasons, list) or reasons:
        benchmark_blockers.append("benchmark_gates")
    reasons = reasons if isinstance(reasons, list) else []
    if benchmark_status != "PASS" or result.get("eligible") is not True:
        benchmark_blockers.append("benchmark_ineligible")
    if not _number(result.get("metric")):
        benchmark_blockers.append("benchmark_metric_unavailable")
    coverage = _object(result.get("coverage"))
    planned = _count(coverage.get("planned_loads"))
    arms = _object(coverage.get("arms"))
    benchmark_loads = {}
    for arm in ("reference", "candidate"):
        observed = _object(arms.get(arm))
        benchmark_loads[arm] = {"required": planned, "observed": _count(observed.get("observed_loads")),
                                "required_cases": _count(observed.get("expected_cases")),
                                "passed_cases": _count(observed.get("valid_case_passes")),
                                "completed": planned if benchmark_status == "PASS" and result.get("eligible") is True else None}
        counts = benchmark_loads[arm]
        if (not planned or counts["observed"] != planned or not counts["required_cases"]
                or counts["passed_cases"] != counts["required_cases"]):
            benchmark_blockers.append(arm + ":benchmark_coverage_incomplete")
    tails = _object(result.get("p95_ms_by_arm"))
    reference, candidate = _object(tails.get("reference")), _object(tails.get("candidate"))
    ratios = _object(result.get("ratios_by_load"))
    if (not planned or len(reference) != planned or set(reference) != set(candidate)
            or set(reference) != set(ratios)
            or any(not _number(v) for values in (reference, candidate, ratios) for v in values.values())):
        benchmark_blockers.append("benchmark_measurements_incomplete")
    measurement_eligible = (require_benchmark and not benchmark_blockers and live["status"] == "PASS"
                            and not live["blockers"] and bindings["live"]["exact"] and bindings["benchmark"]["exact"])
    if require_benchmark:
        blockers.extend(benchmark_blockers)
        if not benchmark_blockers and _number(result.get("metric")) and result["metric"] > 1:
            blockers.append("benchmark_metric_regression")
            benchmark_status = "FAIL"
    failed = live["status"] == "FAIL" or benchmark_status == "FAIL"
    status = "FAIL" if failed else "INVALID" if blockers or live["status"] != "PASS" else "PASS"
    metric = result.get("metric") if measurement_eligible else None
    report = {"status": status, "correctness": live, "source": bindings,
              "performance": {"status": benchmark_status if require_benchmark else "NOT_REQUESTED", "metric": metric, "eligible": metric is not None,
                              "statistical_performance_win": False, "causal_performance_win": False,
                              "loads": benchmark_loads,
                              "tails": [{"load_id": lid, "reference_ms": reference[lid],
                                         "candidate_ms": candidate[lid], "ratio": ratios[lid]}
                                        for lid in sorted(reference) if measurement_eligible]},
              "blockers": list(dict.fromkeys(blockers))}
    lines = ["<!-- platinum-pr-benchmark-report -->", f"## Benchmaxxer · {status}",
             f"PR {_text(repository)}#{_text(pr_number)} · requested source `{expected_candidate_sha}`", "",
             "| Check | Result |", "| --- | --- |"]
    counts = "; ".join(f"{name} {_display(live[name])}" for name in ("required", "passed", "failed", "skipped", "errors", "missing"))
    lines.append(f"| Registered check IDs: {live['status']} | {counts} |")
    lines.append(f"| Required runs | {_display(live['loads']['completed'])}/{_display(live['loads']['required'])} completed |")
    if "failed_runs" in live:
        lines.append(f"| Native run gates | {_display(live['failed_runs'])} failed; {_display(live['unproven_runs'])} unproven |")
    dynamic = live.get("dynamic")
    if dynamic is not None:
        lines.append(f"| Dynamic case/load observations | {_display(dynamic['passed_case_loads'])}/{_display(dynamic['required_case_loads'])} oracle passes; "
                     f"{_display(dynamic['failed_case_loads'])} failed; {_display(dynamic['unproven_case_loads'])} unproven; "
                     f"{_display(dynamic['complete_loads'])}/{_display(dynamic['required_loads'])} loads fully qualified |")
    observations = live.get("native_failure_observations") or []
    if observations:
        lines.append(f"| Native failure progress · status.json | {sum(item['failed'] for item in observations)} failed oracle observations "
                     f"across {len(observations)} runs; aggregate only, not qualified case/load counts |")
    if require_benchmark:
        for arm, coverage_counts in benchmark_loads.items():
            lines.append(f"| {arm} benchmark | {_display(coverage_counts['passed_cases'])}/{_display(coverage_counts['required_cases'])} verified case/load pairs; "
                         f"{_display(coverage_counts['completed'])}/{_display(coverage_counts['required'])} loads qualified |")
        lines.append(f"| Worst-load p95 ratio | {_display(metric)} · lower is better · nonregression gate ≤1 |")
        if reference or candidate:
            lines += ["", "| Load | Reference p95, ms | Candidate p95, ms |", "| --- | ---: | ---: |"]
            for load_id in sorted(set(reference) | set(candidate)):
                lines.append(f"| {_text(load_id)} | {_display(reference.get(load_id))} | {_display(candidate.get(load_id))} |")
    if live["regressions"]:
        lines += ["", "**Observed correctness regressions:** " + "; ".join(
            _text(item["check"]) for item in live["regressions"]) + "."]
    reason_codes = sorted({r["code"] for r in reasons or [] if isinstance(r, dict) and isinstance(r.get("code"), str)})
    all_blockers = report["blockers"] + reason_codes
    if all_blockers:
        lines += ["", "**Gate blockers:** " + "; ".join(_text(code) for code in all_blockers) + "."]
    lines += ["", "<details><summary>Source and runtime proof</summary>", ""]
    for arm, binding in bindings.items():
        if arm == "benchmark" and not require_benchmark:
            continue
        association = "exact requested source" if binding["exact"] else "NOT exact-source evidence"
        lines.append(f"- {_text(arm)}: {association}; before `{_text(binding['before'])}`; after `{_text(binding['after'])}`; "
                     f"runtime `{_text(binding['runtime_identity'])}`.")
    lines += ["", "</details>"]
    urls = sorted({url for link in evidence_links if (url := _url(link))})
    if urls:
        lines += ["", "**Evidence:** " + " · ".join(f"[artifact {i}]({url})" for i, url in enumerate(urls, 1))]
    lines += ["", "Observed endpoint/host snapshots, not continuous or fleet-wide attestation. No statistical or causal win claimed."]
    report["markdown"] = "\n".join(lines) + "\n"
    return report


def _display(value):
    return f"{value:g}" if type(value) in (int, float) and math.isfinite(value) and value >= 0 else "unavailable"


def render_report(**kwargs):
    return build_report(**kwargs)["markdown"]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--pr-number", type=int, required=True)
    parser.add_argument("--expected-candidate-sha", required=True)
    for name in ("runtime-evidence", "live-report", "benchmark-decision"):
        parser.add_argument("--" + name, type=Path)
    parser.add_argument("--evidence-link", action="append", default=[])
    parser.add_argument("--output", type=Path)
    args = parser.parse_args(argv)
    kwargs = {"repository": args.repository, "pr_number": args.pr_number,
              "expected_candidate_sha": args.expected_candidate_sha, "evidence_links": args.evidence_link}
    for key in ("runtime_evidence", "live_report", "benchmark_decision"):
        path = getattr(args, key)
        if path is not None:
            try:
                kwargs[key] = json.loads(path.read_text())
            except (OSError, ValueError):
                kwargs[key] = None
    result = build_report(**kwargs)
    if args.output:
        args.output.write_text(result["markdown"])
    else:
        print(result["markdown"], end="")
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())

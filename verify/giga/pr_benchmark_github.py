#!/usr/bin/env python3
"""Trusted GitHub controller for immutable, exact-source PR benchmark jobs.

CLI: pr_benchmark_github.py event [--output-dir DIRECTORY]. The event and token
come from GITHUB_EVENT_PATH and GITHUB_TOKEN; no PR-controlled code is executed.

CLI: pr_benchmark_github.py pending. GitHub API only (no benchmark host access):
writes work=true|false to GITHUB_OUTPUT, so the scheduled refresh starts a
runner only when some labelled PR still has feedback outstanding.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
from decimal import Decimal
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import urllib.error
import urllib.request

import benchmark_catalog
from loadlab_engine import instrument_fingerprint
from loadlab_identity import names_source
from pr_benchmark_worker import MAX_WAIT_S, block_report

SHA = re.compile(r"[0-9a-f]{40}\Z")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\Z")
MODES = ("test-live", "benchmark")
CONTEXTS = {"test-live": "Benchmaxxer / live", "benchmark": "Benchmaxxer / benchmark"}
# A running job already publishes "failure" once a failure is known, and the
# submit path publishes "error" when the host was unreachable. Either can still
# change (final report, resubmission) until the worker's own deadline passes.
SETTLE_S = MAX_WAIT_S + 3600
MAX_REPLY = 2 * 1024 * 1024


class ControllerError(Exception):
    """A fixed, credential-free diagnostic code (never a remote response body)."""


def obj(value):
    return value if isinstance(value, dict) else {}


def decode_json(value):
    def reject_constant(_):
        raise ValueError("nonfinite JSON")
    return json.loads(value, parse_constant=reject_constant)


class GitHub:
    def __init__(self, repository, token, api_url="https://api.github.com"):
        if not REPOSITORY.fullmatch(repository) or not token:
            raise ControllerError("github_configuration_missing")
        # Credentials are never sent to an event-provided URL or pagination link.
        if api_url != "https://api.github.com":
            raise ControllerError("github_api_not_trusted")
        self.repository, self.token, self.api_url = repository, token, api_url

    def request(self, method, path, payload=None):
        data = None if payload is None else json.dumps(payload, allow_nan=False).encode()
        request = urllib.request.Request(
            self.api_url + "/repos/" + self.repository + path, data=data, method=method,
            headers={"Authorization": "Bearer " + self.token,
                     "Accept": "application/vnd.github+json",
                     "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                content = response.read(MAX_REPLY + 1)
            if len(content) > MAX_REPLY:
                raise ControllerError("github_response_too_large")
            return decode_json(content) if content else None
        except (urllib.error.URLError, ValueError, OSError):
            raise ControllerError("github_api_error") from None

    def pages(self, path):
        separator = "&" if "?" in path else "?"
        for page in range(1, 101):
            rows = self.request("GET", f"{path}{separator}per_page=100&page={page}")
            if not isinstance(rows, list):
                raise ControllerError("github_response_invalid")
            yield from rows
            if len(rows) < 100:
                return
        raise ControllerError("github_pagination_limit")

    def pull(self, number):
        return self.request("GET", f"/pulls/{number}")

    def can_dispatch(self, actor):
        if not re.fullmatch(r"[A-Za-z0-9-]{1,100}", actor):
            return False
        permission = obj(self.request("GET", f"/collaborators/{actor}/permission")).get("permission")
        return permission in ("admin", "maintain", "write")

    def upsert_comment(self, number, marker, body):
        for comment in self.pages(f"/issues/{number}/comments"):
            user = obj(comment.get("user"))
            if (user.get("type") == "Bot" and user.get("login") == "github-actions[bot]"
                    and str(comment.get("body", "")).startswith(marker + "\n")):
                if comment["body"] != body:
                    self.request("PATCH", f"/issues/comments/{int(comment['id'])}", {"body": body})
                return
        self.request("POST", f"/issues/{number}/comments", {"body": body})

    def status(self, sha, context, state, run_url):
        current = self.request("GET", f"/commits/{sha}/status?per_page=100")
        statuses = obj(current).get("statuses")
        if not isinstance(statuses, list):
            raise ControllerError("github_response_invalid")
        if any(obj(row).get("context") == context and obj(row).get("state") == state for row in statuses):
            return
        self.request("POST", f"/statuses/{sha}", {
            "state": state, "context": context, "target_url": run_url,
            "description": {"pending": "Exact-source checks queued or running",
                            "success": "Required exact-source gates satisfied; no statistical win claimed",
                            "failure": "Required correctness failed or observed performance regressed",
                            "error": "INVALID: exact-source evidence or prerequisites unavailable"}[state]})


class SSHTransport:
    """One fixed command, verified host, temporary private key, JSON on stdin."""
    def __init__(self, environ):
        self.environ = environ

    def call(self, request):
        env = self.environ
        host, hosts, key = (env.get(k, "") for k in
                            ("PR_BENCH_SSH_HOST", "PR_BENCH_KNOWN_HOSTS", "PR_BENCH_SSH_KEY"))
        root = env.get("RUNNER_TEMP", "")
        if not all((host, hosts, key, root)):
            raise ControllerError("benchmark_transport_missing")
        if (not re.fullmatch(r"(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*", host)
                or not Path(root).is_dir()):
            raise ControllerError("benchmark_transport_configuration_invalid")
        try:
            with tempfile.TemporaryDirectory(prefix="pr-benchmark-", dir=root) as temporary:
                key_path, hosts_path = Path(temporary) / "identity", Path(temporary) / "known_hosts"
                for path, content in ((key_path, key), (hosts_path, hosts)):
                    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    with os.fdopen(fd, "w") as stream:
                        stream.write(content.rstrip("\n") + "\n")
                command = ["ssh", "-F", "/dev/null", "-i", str(key_path),
                           "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
                           "-o", "StrictHostKeyChecking=yes",
                           "-o", "UserKnownHostsFile=" + str(hosts_path),
                           "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ConnectTimeout=20",
                           "-o", "ClearAllForwardings=yes", "--", host, "pr-benchmark-json-v1"]
                completed = subprocess.run(command, input=json.dumps(request, allow_nan=False).encode(),
                                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                           timeout=90, check=False)
                if completed.returncode or len(completed.stdout) > MAX_REPLY:
                    raise ControllerError("benchmark_transport_error")
                result = decode_json(completed.stdout)
                if not isinstance(result, dict) or result.get("schema_version") != 1:
                    raise ControllerError("benchmark_protocol_invalid")
                return result
        except (OSError, ValueError, subprocess.SubprocessError):
            raise ControllerError("benchmark_transport_error") from None


def admission(pr, repository):
    """Resolve source only from a fresh trusted API PR, never from event text."""
    if (not isinstance(pr, dict) or pr.get("draft") is not False
            or obj(obj(pr.get("base")).get("repo")).get("full_name") != repository
            or obj(obj(pr.get("head")).get("repo")).get("full_name") != repository):
        return None
    labels = {row.get("name") for row in pr.get("labels", []) if isinstance(row, dict)}
    mode = "benchmark" if "benchmark" in labels else "test-live" if "test-live" in labels else None
    if not mode or not (pr.get("state") == "open" or pr.get("merged") is True):
        return None
    head = obj(pr.get("head")).get("sha")
    candidate = pr.get("merge_commit_sha") if pr.get("merged") is True else head
    if not isinstance(head, str) or not SHA.fullmatch(head):
        raise ControllerError("pr_head_sha_unavailable")
    if not isinstance(candidate, str) or not SHA.fullmatch(candidate):
        raise ControllerError("pr_candidate_sha_unavailable")
    number = pr.get("number")
    if type(number) is not int or number < 1:
        raise ControllerError("pr_number_invalid")
    return {"repository": repository, "pr_number": number, "candidate_sha": candidate,
            "pr_head_sha": head, "mode": mode}


# Export only the worker's documented safe report fields. Never persist arbitrary
# transport output, exception bodies, requests, local paths or remote logs.
REPORT_KEYS = {
    "status", "correctness", "performance", "source", "live", "benchmark", "blockers", "markdown",
    "required", "passed", "failed", "skipped", "errors", "missing", "native_status", "run_ids",
    "loads", "completed", "regressions", "kind", "check", "metadata_sha", "metric", "eligible",
    "statistical_performance_win", "causal_performance_win", "reference", "candidate", "observed",
    "required_cases", "passed_cases", "exact", "before", "after", "runtime_identity", "reason",
    "dynamic", "required_loads", "complete_loads", "required_case_loads", "passed_case_loads",
    "failed_case_loads", "unproven_case_loads", "count_scope", "failed_runs", "unproven_runs",
    "tails", "load_id", "reference_ms", "candidate_ms", "ratio", "excluded_checks",
    "timings", "unit", "journey_id", "comparison_eligible", "operations", "operation",
    "n", "p50_ms", "p95_ms", "qualified",
    "native_failure_observations", "run_id",
}


def project_report(value, depth=0):
    if depth > 8:
        return None
    if isinstance(value, dict):
        return {key: project_report(item, depth + 1) for key, item in value.items() if key in REPORT_KEYS}
    if isinstance(value, list):
        return [project_report(item, depth + 1) for item in value]
    if value is None or type(value) in (bool, int):
        return value
    if type(value) is float:
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return value
    return None


def safe_evidence(value, depth=0):
    if depth > 4:
        return None
    if isinstance(value, dict):
        return {key: safe_evidence(item, depth + 1) for key, item in value.items()
                if re.fullmatch(r"[a-z][a-z0-9_]{0,63}", key)
                and (key.endswith(("_id", "_ids", "_sha256", "_url", "_urls"))
                     or key in ("sha256", "links"))}
    if isinstance(value, list):
        return [safe_evidence(item, depth + 1) for item in value[:1000]]
    if isinstance(value, str):
        if re.fullmatch(r"[A-Za-z0-9_.:/-]{1,500}", value):
            return value
    return None


def safe_job(response, expected):
    job = obj(response.get("job")) if "job" in response else response
    for key in ("repository", "pr_number", "candidate_sha", "pr_head_sha"):
        if job.get(key) != expected[key]:
            raise ControllerError("benchmark_source_association_invalid")
    if job.get("mode") not in MODES or job.get("state") not in ("queued", "running", "finished"):
        raise ControllerError("benchmark_job_invalid")
    if not isinstance(job.get("run_ids", []), list):
        raise ControllerError("benchmark_job_invalid")
    if not isinstance(obj(job.get("report")).get("markdown", ""), str):
        raise ControllerError("benchmark_report_invalid")
    result = {key: job[key] for key in ("repository", "pr_number", "candidate_sha", "pr_head_sha", "mode", "state")}
    result.update(schema_version=1, report=project_report(obj(job.get("report"))),
                  evidence=safe_evidence(obj(job.get("evidence"))))
    for key in ("job_id", "created_at", "updated_at"):
        value = job.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:+/-]{1,240}", value):
            result[key] = value
    result["run_ids"] = [value for value in job.get("run_ids", [])
                         if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,240}", value)][:1000]
    return result


def invalid_job(expected, code):
    return {"schema_version": 1, **expected, "state": "finished", "run_ids": [], "evidence": {},
            "report": {"status": "INVALID", "correctness": {"status": "INVALID"},
                       "performance": {"status": "INVALID", "eligible": False, "metric": None},
                       "blockers": [code], "markdown": "**INVALID:** " + code + ". No result was inferred.\n"}}


def exact_binding(report, arm, sha):
    binding = obj(obj(report.get("source")).get(arm))
    return (binding.get("exact") is True and binding.get("before") == binding.get("after")
            and names_source(binding.get("before"), sha))


def status_states(job, requested_mode):
    report = obj(job.get("report"))
    correctness, performance = obj(report.get("correctness")), obj(report.get("performance"))
    dynamic = obj(correctness.get("dynamic"))
    failed_count = correctness.get("failed")
    known_failure = (correctness.get("status") == "FAIL" or correctness.get("native_status") == "FAIL"
                     or (type(failed_count) is int and failed_count > 0) or bool(correctness.get("regressions"))
                     or (type(dynamic.get("failed_case_loads")) is int and dynamic["failed_case_loads"] > 0))
    if job.get("state") in ("queued", "running"):
        states = {mode: "failure" if known_failure else "pending"
                  for mode in MODES if mode == "test-live" or requested_mode == "benchmark"}
        if requested_mode == "benchmark" and performance.get("status") == "FAIL":
            states["benchmark"] = "failure"
        return states
    required = correctness.get("required")
    loads = obj(correctness.get("loads"))
    dynamic_counts = ("required_loads", "complete_loads", "required_case_loads",
                      "passed_case_loads", "failed_case_loads", "unproven_case_loads")
    full_dynamic = (all(type(dynamic.get(key)) is int for key in dynamic_counts)
                    and dynamic["required_loads"] == dynamic["complete_loads"] == 8
                    and dynamic["required_case_loads"] >= 8 * 500 and dynamic["required_case_loads"] % 8 == 0
                    and dynamic["required_case_loads"] == dynamic["passed_case_loads"]
                    and dynamic["failed_case_loads"] == dynamic["unproven_case_loads"] == 0)
    correct = (correctness.get("status") == "PASS" and type(required) is int and required > 0
               and type(correctness.get("passed")) is int and correctness["passed"] == required
               and all(type(correctness.get(key)) is int and correctness[key] == 0 for key in ("failed", "skipped", "errors", "missing"))
               and type(loads.get("required")) is int and loads["required"] > 0
               and type(loads.get("completed")) is int and loads["completed"] == loads["required"]
               and full_dynamic
               and exact_binding(report, "live", job["candidate_sha"]))
    live = "failure" if known_failure else "success" if correct else "error"
    states = {"test-live": live}
    if requested_mode == "benchmark":
        metric = performance.get("metric")
        numeric = type(metric) in (int, float) and math.isfinite(metric) and metric > 0
        failed = (live == "failure" or performance.get("status") == "FAIL" or report.get("status") == "FAIL"
                  or (performance.get("eligible") is True and numeric and metric > 1))
        eligible = (job.get("mode") == "benchmark" and report.get("status") == "PASS"
                    and performance.get("status") == "PASS" and performance.get("eligible") is True
                    and numeric and metric <= 1 and exact_binding(report, "benchmark", job["candidate_sha"]))
        states["benchmark"] = "failure" if failed else "success" if correct and eligible else "error"
    return states


def marker_for(job):
    return f"<!-- platinum-pr-benchmark:{job['repository']}:{job['pr_number']}:{job['candidate_sha']} -->"


def _number_cell(value):
    if type(value) is int and value >= 0:
        return str(value)
    return f"{value:g}" if type(value) is float and math.isfinite(value) and value >= 0 else "—"


def _timing_number(value):
    return (type(value) is int and value >= 0
            or type(value) is float and math.isfinite(value) and value >= 0)


def _timing_sample(value):
    value = obj(value)
    if (type(value.get("n")) is not int or value["n"] <= 0
            or not _timing_number(value.get("p95_ms"))
            or value.get("p50_ms") is not None and (
                not _timing_number(value["p50_ms"]) or value["p50_ms"] > value["p95_ms"])):
        return None
    return value


def _chart_number(value):
    # Mermaid's numeric grammar expects decimal literals, not Python exponents.
    return format(Decimal(str(value)), "f")


def mermaid_xy_chart(title, labels, series, *, bars=False):
    """Return a pure, unfenced Mermaid XY diagram; no HTML or remote assets.

    Series are (role, values) pairs with roles reference, candidate or response.
    Missing values must be omitted by selecting observed categories beforehand.
    """
    safe_label = re.compile(r"[A-Za-z0-9 .:/_-]{1,80}\Z")
    colors = {"reference": "#af8de8", "candidate": "#f4a261", "response": "#f4a261"}
    if (not isinstance(title, str) or not safe_label.fullmatch(title)
            or not labels or any(not isinstance(label, str) or not safe_label.fullmatch(label) for label in labels)
            or not series or any(role not in colors or len(values) != len(labels)
                                 or any(not _timing_number(value) for value in values)
                                 for role, values in series)):
        raise ValueError("invalid timing chart")
    upper = max(Decimal(str(value)) for _, values in series for value in values)
    upper = max(Decimal(1), upper * Decimal("1.1"))
    config = {"theme": "base", "themeVariables": {
        "background": "#080808", "primaryTextColor": "#e8e8e8",
        "fontFamily": "monospace", "fontSize": "13px",
        "xyChart": {"backgroundColor": "#080808", "titleColor": "#e8e8e8",
                    "xAxisLabelColor": "#cccccc", "xAxisTitleColor": "#cccccc",
                    "xAxisTickColor": "#707070", "xAxisLineColor": "#707070",
                    "yAxisLabelColor": "#cccccc", "yAxisTitleColor": "#cccccc",
                    "yAxisTickColor": "#707070", "yAxisLineColor": "#707070",
                    "plotColorPalette": ",".join(colors[role] for role, _ in series)}},
        "xyChart": {"width": 640, "height": 280, "showTitle": True}}
    lines = ["%%{init: " + json.dumps(config, separators=(",", ":")) + "}%%", "xychart-beta",
             '  title "' + title + '"',
             "  x-axis [" + ", ".join('"' + label + '"' for label in labels) + "]",
             '  y-axis "p95 ms" 0 --> ' + format(upper, "f")]
    # A single-point line has no visible segment; a bar preserves a real zero too.
    kind = "bar" if bars or len(labels) == 1 else "line"
    lines += ["  " + kind + " [" + ", ".join(_chart_number(value) for value in values) + "]"
              for _, values in series]
    return "\n".join(lines)


def timing_charts(job, *, same_source=True):
    """Return primary metric plot, collapsed diagnostics, and qualified ratio."""
    report = obj(job.get("report"))
    timings = obj(report.get("timings"))
    if timings.get("unit") != "ms" or timings.get("journey_id") != "W1":
        return "**Timing unavailable:** no recorded W1/client E2E p95 in ms.", "", None
    policy = benchmark_catalog.describe()["decision"]
    load_ids = policy["required_load_ids"]
    short_labels = ("API", "File", "Stop", "Create", "Resume", "CPU", "Tenant", "Mixed")
    labels = dict(zip(load_ids, short_labels))
    rows = timings.get("loads")
    rows = rows if isinstance(rows, list) else []
    # Duplicate observations are ambiguous, not an invitation to pick a winner.
    by_load, duplicates = {}, set()
    for row in rows:
        if isinstance(row, dict) and isinstance(row.get("load_id"), str) and row["load_id"] in labels:
            lid = row["load_id"]
            if lid in by_load:
                duplicates.add(lid)
            by_load[lid] = {arm: _timing_sample(row.get(arm)) for arm in ("reference", "candidate")}
    by_load = {lid: row for lid, row in by_load.items() if lid not in duplicates}
    observed = [(lid, by_load[lid]) for lid in load_ids if lid in by_load
                and any(by_load[lid].values())]
    states = status_states(job, job["mode"])
    performance = obj(report.get("performance"))
    metric = performance.get("metric")
    qualified = (same_source and job["state"] == "finished" and job["mode"] == "benchmark"
                 and timings.get("comparison_eligible") is True
                 and states.get("test-live") == "success"
                 and performance.get("status") in ("PASS", "FAIL")
                 and performance.get("eligible") is True
                 and _timing_number(metric) and metric > 0
                 and exact_binding(report, "benchmark", job["candidate_sha"])
                 and len(observed) == len(load_ids)
                 and all(row[arm] and row[arm].get("qualified") is True
                         and row[arm]["n"] >= policy["minimum_samples_per_load"]
                         and row[arm]["p95_ms"] > 0
                         for _, row in observed for arm in ("reference", "candidate")))
    if qualified:
        measured = max(Decimal(str(row["candidate"]["p95_ms"])) / Decimal(str(row["reference"]["p95_ms"]))
                       for _, row in observed)
        # Never endorse a score that disagrees with the actual plotted tails.
        recorded = Decimal(str(metric))
        qualified = (abs(recorded - measured) <= measured * Decimal("1e-9")
                     and (recorded > 1) == (measured > 1))

    def plot(points, arms, title):
        diagram = mermaid_xy_chart(
            title, [labels[lid] for lid, _ in points],
            [(arm, [row[arm]["p95_ms"] for _, row in points]) for arm in arms], bars=len(arms) == 1)
        samples = []
        for arm in arms:
            counts = {row[arm]["n"] for _, row in points}
            if len(points) > 1 and len(counts) == 1:
                samples.append(arm.capitalize() + " n=" + str(next(iter(counts))) + "/load")
            else:
                samples.append(arm.capitalize() + " n: " + ", ".join(
                    labels[lid] + "=" + str(row[arm]["n"]) for lid, row in points))
        return ["```mermaid", diagram, "```", " · ".join(samples) + "."]

    candidate = [(lid, row) for lid, row in observed if row["candidate"]]
    primary = []
    if qualified:
        primary = plot(observed, ("reference", "candidate"), "W1 client E2E p95 by load - paired")
        primary.append("Purple: reference · orange: candidate.")
    elif candidate:
        primary = plot(candidate, ("candidate",), "W1 client E2E p95 by load - candidate")
        primary.append("Diagnostic only; not a qualified comparison.")
    else:
        primary.append("**Timing unavailable:** no recorded candidate W1/client E2E p95 in ms.")
    details = ["<details><summary>Exact timings, samples and operation diagnostics</summary>", ""]
    if observed:
        details += ["W1 client end-to-end p95, including waits/retries. "
                    + ("Paired reference → candidate." if qualified else "Unpaired observations; no before/after performance credit."),
                    "", "| Load | Reference p95 ms | n | Candidate p95 ms | n |",
                    "|:--|--:|--:|--:|--:|"]
        for lid, row in observed:
            cells = [_number_cell(row[arm].get(key)) if row[arm] else "—"
                     for arm in ("reference", "candidate") for key in ("p95_ms", "n")]
            details.append("| " + labels[lid] + " | " + " | ".join(cells) + " |")
        details.append("")
    reference = [(lid, row) for lid, row in observed if row["reference"]]
    if reference and not qualified:
        details += ["Reference observations below are not paired with the candidate.", ""]
        details += plot(reference, ("reference",), "W1 client E2E p95 - reference diagnostic") + [""]
    operations = timings.get("operations")
    operations = operations if isinstance(operations, list) else []
    grouped, duplicate_operations = {}, set()
    for row in operations:
        if not isinstance(row, dict):
            continue
        lid, source, operation = (row.get(key) for key in ("load_id", "source", "operation"))
        sample = _timing_sample(row)
        if (not isinstance(lid, str) or lid not in labels or not sample
                or source not in ("load", "victim", "case")
                or not isinstance(operation, str) or operation not in (
                    "create", "list", "get", "delete", "update", "start", "stop", "exec",
                    "expose", "fork", "process", "files", "read", "template", "other")):
            continue
        key = (lid, source, operation)
        if key in grouped:
            duplicate_operations.add(key)
        grouped[key] = sample
    grouped = {key: sample for key, sample in grouped.items() if key not in duplicate_operations}
    if grouped:
        details += ["Per-operation client wall p95, all outcomes, including waits/retries; not W1 or a score. "
                    "Load, continuity victim and case observations are not pooled.",
                    "", "| Load | Source | Operation | p95 ms | n |",
                    "|:--|:--|:--|--:|--:|"]
        for (lid, source, operation), sample in sorted(grouped.items()):
            details.append("| " + labels[lid] + " | " + source + " | " + operation + " | "
                           + str(sample["p95_ms"]) + " | " + str(sample["n"]) + " |")
    details += ["", "; ".join(short + ": `" + lid + "`" for lid, short in labels.items()) + ".",
                "Counts are actual samples; absent or duplicate observations are unavailable, never zero.",
                "", "</details>"]
    return "\n".join(primary), "\n".join(details), metric if qualified else None


def comment_body(job, current, run_url):
    same_source = (current is not None and current["candidate_sha"] == job["candidate_sha"]
                   and current["pr_head_sha"] == job["pr_head_sha"])
    states = status_states(job, current["mode"] if current else job["mode"])
    status = ("FAIL" if "failure" in states.values() else "INVALID" if "error" in states.values()
              else "RUNNING" if "pending" in states.values() else "PASS")
    report = obj(job.get("report"))
    checks = obj(report.get("correctness"))
    dynamic = obj(checks.get("dynamic"))
    required, passed, failed = (checks.get(key) for key in ("required", "passed", "failed"))
    unproven_checks = (required - passed - failed
                       if all(type(value) is int and value >= 0 for value in (required, passed, failed))
                       and passed + failed <= required else None)
    primary, diagnostics, metric = timing_charts(job, same_source=same_source)
    live = states.get("test-live")
    correctness_status = {"failure": "FAIL", "error": "INVALID", "pending": "RUNNING", "success": "PASS"}[live]
    if not same_source:
        correctness_status = "STALE (" + correctness_status + " for recorded source)"
    regression = ("**" + ("REGRESSION" if metric > 1 else "no observed regression") + "**"
                  + " · worst-load " + str(metric) + "× candidate/reference"
                  if metric is not None else "**UNKNOWN** · qualified paired comparison unavailable")
    lines = [marker_for(job), f"## Benchmaxxer · `{job['candidate_sha'][:12]}` · {job['mode']}", ""]
    if not same_source:
        lines += ["**STALE:** this result does not qualify the current PR source.", ""]
    lines += ["**" + status + "** · Live correctness: **" + correctness_status + "**",
              "Regression: " + regression + ".", "",
              "| Correctness scope | Passed | Failed | Unproven | Required |",
              "|:--|--:|--:|--:|--:|",
              "| Registered checks | " + " | ".join(_number_cell(value) for value in
                  (passed, failed, unproven_checks, required)) + " |",
              "| Native case/load pairs | " + " | ".join(_number_cell(dynamic.get(key)) for key in
                  ("passed_case_loads", "failed_case_loads", "unproven_case_loads", "required_case_loads")) + " |",
              "",
              "Qualified loads: **" + _number_cell(dynamic.get("complete_loads")) + "/"
              + _number_cell(dynamic.get("required_loads")) + "**. Every required case must pass under every load."]
    if checks.get("failed_runs") or checks.get("unproven_runs"):
        runs = obj(checks.get("loads"))
        lines.append("Runs " + _number_cell(runs.get("completed")) + "/" + _number_cell(runs.get("required"))
                     + " finished · " + _number_cell(checks.get("failed_runs")) + " failed · "
                     + _number_cell(checks.get("unproven_runs")) + " unproven.")
    failures = checks.get("native_failure_observations")
    failures = failures if isinstance(failures, list) else []
    failed_oracles = sum(row["failed"] for row in failures if isinstance(row, dict)
                         and row.get("source") == "status.json.dynamic_progress.failed"
                         and type(row.get("failed")) is int and row["failed"] > 0)
    if failed_oracles and (type(dynamic.get("failed_case_loads")) is not int
                           or dynamic["failed_case_loads"] < failed_oracles):
        lines.append("Native oracle failure observations: " + str(failed_oracles) + " (status.json).")
    if current and current["mode"] == "benchmark" and job["mode"] != "benchmark":
        lines += ["", "Benchmark unavailable: the immutable live-only attempt cannot be upgraded, rerun or rescored."]
    lines += ["", primary]
    binding = obj(obj(report.get("source")).get("live"))
    observed = binding.get("after") or binding.get("before")
    observed = observed if isinstance(observed, str) and re.fullmatch(r"(?:git:[0-9a-f]{12,40}|sha256:[0-9a-f]{64})", observed) else "unavailable"
    blockers = [code for code in report.get("blockers") or []
                if isinstance(code, str) and re.fullmatch(r"[a-zA-Z0-9_:-]{1,120}", code)]
    lines += ["", diagnostics, "", "<details><summary>Source, blockers and raw evidence</summary>", "",
              f"Requested `{job['candidate_sha']}`; observed `{observed}`.",
              f"Original PR head `{job['pr_head_sha']}`.",
              "Check diagnostics: skipped " + _number_cell(checks.get("skipped")) + ", errors "
              + _number_cell(checks.get("errors")) + ", never observed " + _number_cell(checks.get("missing")) + ".",
              "Scope: native bank across eight loads plus fixture-safe registered checks; excluded checks "
              + _number_cell(checks.get("excluded_checks")) + ". Operator/destructive/account-wide work is not certified.",
              "Blockers: " + (", ".join("`" + code + "`" for code in blockers[:8]) if blockers else "none reported")
              + (f"; {len(blockers) - 8} more in the artifact" if len(blockers) > 8 else "") + ".",
              f"[Raw report, provenance and run evidence]({run_url}#artifacts).",
              "Observed comparison only; no statistical/causal WIN or deployment approval.",
              "", "</details>"]
    return "\n".join(lines) + "\n"


class Controller:
    def __init__(self, github, transport, repository, run_url):
        self.github, self.transport = github, transport
        self.repository, self.run_url = repository, run_url
        self.exports = []
        self.instrument_sha256 = instrument_fingerprint()
        if not isinstance(self.instrument_sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", self.instrument_sha256):
            raise ControllerError("controller_instrument_unavailable")

    def publish(self, job):
        # Resolve again AFTER transport work: synchronize/merge/label changes may
        # have occurred while admission or the durable run was in flight.
        current = admission(self.github.pull(job["pr_number"]), self.repository)
        if current is None:
            return
        observed_instrument = obj(job.get("evidence")).get("instrument_sha256")
        if (job.get("state") == "finished" or observed_instrument is not None) and observed_instrument != self.instrument_sha256:
            job = {**job, "report": block_report(job["report"], ["instrument_policy_mismatch"])}
        self.github.upsert_comment(job["pr_number"], marker_for(job), comment_body(job, current, self.run_url))
        self.exports.append(job)
        if current["candidate_sha"] != job["candidate_sha"] or current["pr_head_sha"] != job["pr_head_sha"]:
            return
        for mode, state in status_states(job, current["mode"]).items():
            self.github.status(job["candidate_sha"], CONTEXTS[mode], state, self.run_url)

    def submit(self, number):
        expected = admission(self.github.pull(number), self.repository)
        if expected is None:
            return
        try:
            response = self.transport.call({"op": "submit", **expected, "run_url": self.run_url,
                                            "instrument_sha256": self.instrument_sha256})
            job = safe_job(response, expected)
        except ControllerError as error:
            job = invalid_job(expected, str(error))
        self.publish(job)

    def refresh(self):
        try:
            response = self.transport.call({"op": "list"})
            jobs = response.get("jobs")
            if not isinstance(jobs, list) or len(jobs) > 100:
                raise ControllerError("benchmark_protocol_invalid")
        except ControllerError as error:
            # A broken scheduler/transport must not disappear as an empty green
            # run. Surface it on currently admitted open PRs without submitting.
            for pr in self.github.pages("/pulls?state=open"):
                expected = admission(pr, self.repository)
                if expected:
                    self.publish(invalid_job(expected, str(error)))
            raise
        errors = False
        # A global Actions concurrency group retains only one pending run.
        # Reconcile durable label intent so replacing an event cannot lose it.
        seen = {(row.get("pr_number"), row.get("candidate_sha")) for row in jobs if isinstance(row, dict)}
        for number in labelled_pulls(self.github):
            expected = admission(self.github.pull(number), self.repository)
            if expected is not None and (number, expected["candidate_sha"]) not in seen:
                self.submit(number)
        for summary in jobs:
            if not isinstance(summary, dict) or summary.get("repository") != self.repository:
                continue
            number, sha = summary.get("pr_number"), summary.get("candidate_sha")
            if type(number) is not int or number < 1 or not isinstance(sha, str) or not SHA.fullmatch(sha):
                errors = True
                continue
            current = admission(self.github.pull(number), self.repository)
            if current is None:
                continue
            # Keep an old attempt's exact identity, even after a merge or push.
            head = summary.get("pr_head_sha")
            if not isinstance(head, str) or not SHA.fullmatch(head):
                errors = True
                continue
            expected = {**current, "candidate_sha": sha, "pr_head_sha": head}
            try:
                job = safe_job(self.transport.call({"op": "status", "pr_number": number, "candidate_sha": sha}), expected)
            except ControllerError as error:
                errors = True
                job = invalid_job(expected, str(error))
            self.publish(job)
        if errors:
            raise ControllerError("benchmark_refresh_incomplete")

    def event(self, name, event, actor):
        if name == "schedule":
            self.refresh()
        elif name == "workflow_dispatch":
            if not self.github.can_dispatch(actor):
                raise ControllerError("maintainer_permission_required")
            raw = obj(event.get("inputs")).get("pr_number", "")
            if not isinstance(raw, str) or not re.fullmatch(r"[1-9][0-9]{0,8}", raw):
                raise ControllerError("pr_number_invalid")
            self.submit(int(raw))
        elif name == "pull_request_target":
            action = event.get("action")
            if action not in ("labeled", "synchronize", "ready_for_review", "reopened"):
                return
            if action == "labeled" and obj(event.get("label")).get("name") not in MODES:
                return
            number = event.get("number")
            if type(number) is not int or number < 1:
                raise ControllerError("pr_number_invalid")
            self.submit(number)
        else:
            raise ControllerError("github_event_not_supported")


def labelled_pulls(github):
    numbers = set()
    for mode in MODES:
        for issue in github.pages("/issues?state=all&labels=" + mode):
            number = issue.get("number")
            if isinstance(issue.get("pull_request"), dict) and type(number) is int:
                numbers.add(number)
    return sorted(numbers)


def refresh_due(github, repository, now):
    """Why a scheduled refresh has work, or None when every admitted PR is settled.

    Settled means the PR's current candidate carries a terminal status for every
    context its mode requires: success, or failure/error older than SETTLE_S.
    Missing or pending covers a replaced (lost) label event, a merge commit not
    yet submitted, and a job still queued or running on the benchmark host.
    """
    for number in labelled_pulls(github):
        expected = admission(github.pull(number), repository)
        if expected is None:
            continue
        sha = expected["candidate_sha"]
        statuses = obj(github.request("GET", f"/commits/{sha}/status?per_page=100")).get("statuses")
        if not isinstance(statuses, list):
            raise ControllerError("github_response_invalid")
        latest = {}
        for row in statuses:
            row = obj(row)
            latest.setdefault(row.get("context"), row)
        for mode in MODES:
            if mode == "benchmark" and expected["mode"] != "benchmark":
                continue
            row = latest.get(CONTEXTS[mode])
            state = None if row is None else row.get("state")
            if state in ("failure", "error"):
                try:
                    updated = datetime.fromisoformat(str(row.get("updated_at")).replace("Z", "+00:00"))
                    age = (now - updated).total_seconds()
                except (TypeError, ValueError):
                    age = 0
                if age >= SETTLE_S:
                    continue
            elif state == "success":
                continue
            return f"PR #{number} {mode} is {state or 'missing'} on {sha[:12]}"
    return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("event", "pending"))
    parser.add_argument("--output-dir", default=os.environ.get("PR_BENCH_ARTIFACT_DIR", "pr-benchmark-artifacts"))
    args = parser.parse_args(argv)
    if args.command == "pending":
        return pending_main()
    exports, error = [], None
    try:
        repository = os.environ.get("GITHUB_REPOSITORY", "")
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        if not REPOSITORY.fullmatch(repository) or not re.fullmatch(r"[0-9]+", run_id):
            raise ControllerError("github_run_identity_missing")
        github = GitHub(repository, os.environ.get("GITHUB_TOKEN", ""),
                        os.environ.get("GITHUB_API_URL", "https://api.github.com"))
        run_url = f"https://github.com/{repository}/actions/runs/{run_id}"
        controller = Controller(github, SSHTransport(os.environ), repository, run_url)
        exports = controller.exports
        event_path = os.environ.get("GITHUB_EVENT_PATH", "")
        with open(event_path, "rb") as stream:
            data = stream.read(MAX_REPLY + 1)
        if len(data) > MAX_REPLY:
            raise ControllerError("github_event_too_large")
        event = decode_json(data)
        if not isinstance(event, dict):
            raise ControllerError("github_event_invalid")
        controller.event(os.environ.get("GITHUB_EVENT_NAME", ""), event, os.environ.get("GITHUB_ACTOR", ""))
    except ControllerError as failure:
        error = str(failure)
    except (OSError, ValueError, TypeError, KeyError):
        error = "benchmark_controller_error"
    directory = Path(args.output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    artifact = {"schema_version": 1, "jobs": exports, "error": error}
    (directory / "results.json").write_text(json.dumps(artifact, indent=2, allow_nan=False) + "\n")
    if error:
        print("::error::" + error)
        return 1
    print(f"Benchmark controller exported {len(exports)} source-bound result(s).")
    return 0


def pending_main():
    # Read-only: a failure here fails the gate, and the workflow then runs the
    # full refresh anyway (fail open), so an API hiccup cannot drop feedback.
    try:
        repository = os.environ.get("GITHUB_REPOSITORY", "")
        if not REPOSITORY.fullmatch(repository):
            raise ControllerError("github_run_identity_missing")
        github = GitHub(repository, os.environ.get("GITHUB_TOKEN", ""),
                        os.environ.get("GITHUB_API_URL", "https://api.github.com"))
        reason = refresh_due(github, repository, datetime.now(timezone.utc))
    except ControllerError as failure:
        print("::error::" + str(failure))
        return 1
    print(("Refresh needed: " + reason) if reason else "Every labelled PR is settled; no refresh.")
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a") as stream:
            stream.write(f"work={'true' if reason else 'false'}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

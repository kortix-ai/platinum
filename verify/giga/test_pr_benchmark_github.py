"""Offline controller semantics; synthetic jobs are not live benchmark evidence."""
import copy
import json
import os
import re
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import pr_benchmark_github as client

import pr_benchmark_worker as worker
REPO = "kortix-ai/platinum"
SHA = "a" * 40
NEW_SHA = "b" * 40
MERGE_SHA = "c" * 40
RUN_URL = "https://github.com/kortix-ai/platinum/actions/runs/123"


def pull(*, sha=SHA, labels=("benchmark",), draft=False, fork=False, merged=False):
    return {"number": 7, "state": "closed" if merged else "open", "merged": merged,
            "draft": draft, "labels": [{"name": name} for name in labels],
            "head": {"sha": sha, "repo": {"full_name": "outsider/platinum" if fork else REPO}},
            "base": {"repo": {"full_name": REPO}}, "merge_commit_sha": MERGE_SHA if merged else NEW_SHA}


def job(pr=None, *, state="finished", metric=0.9):
    expected = client.admission(pr or pull(), REPO)
    binding = {"exact": True, "before": "git:" + expected["candidate_sha"],
               "after": "git:" + expected["candidate_sha"], "run_ids": ["ll-fixture"]}
    return {"schema_version": 1, **expected, "job_id": "pr-fixture", "state": state,
            "run_ids": ["ll-fixture"], "evidence": {"decision_id": "bd-fixture", "instrument_sha256": client.instrument_fingerprint()},
            "report": {"status": "PASS", "source": {"live": copy.deepcopy(binding), "benchmark": binding},
                       "correctness": {"status": "PASS", "required": 2, "passed": 2, "failed": 0,
                                       "skipped": 0, "errors": 0, "missing": 0,
                                       "loads": {"required": 8, "completed": 8},
                                       "dynamic": {"required_loads": 8, "complete_loads": 8,
                                                   "required_case_loads": 4000, "passed_case_loads": 4000,
                                                   "failed_case_loads": 0, "unproven_case_loads": 0}},
                       "performance": {"status": "PASS", "eligible": True, "metric": metric},
                       "markdown": "Exact stored report; no statistical win.\n", "blockers": []}}


def timed_job(*, metric=0.9):
    value = job(metric=metric)
    policy = client.benchmark_catalog.describe()["decision"]
    value["report"]["timings"] = {
        "journey_id": "W1", "unit": "ms", "comparison_eligible": True,
        "loads": [{"load_id": lid,
                   "reference": {"n": policy["minimum_samples_per_load"], "p50_ms": None,
                                 "p95_ms": 100, "qualified": True},
                   "candidate": {"n": policy["minimum_samples_per_load"] + index, "p50_ms": None,
                                 "p95_ms": 100 * metric, "qualified": True}}
                  for index, lid in enumerate(policy["required_load_ids"])],
        "operations": [],
    }
    return value


def chart_values(markdown):
    return [[float(value.strip()) for value in values.split(",")]
            for values in re.findall(r"^  (?:line|bar) \[([^\]]+)\]$", markdown, re.MULTILINE)]


class FakeGitHub(client.GitHub):
    def __init__(self, prs=None):
        super().__init__(REPO, "test-token-never-export")
        self.prs = [copy.deepcopy(pr) for pr in (prs or [pull()])]
        self.requests = []
        self.comments = []
        self.statuses = []
        self.permission = "write"
        self.open_pulls = [copy.deepcopy(self.prs[-1])]

    def pull(self, number):
        if len(self.prs) > 1:
            return self.prs.pop(0)
        return copy.deepcopy(self.prs[0])

    def request(self, method, path, payload=None):
        self.requests.append((method, path, copy.deepcopy(payload)))
        if "/collaborators/" in path:
            return {"permission": self.permission}
        if method == "GET" and path.startswith("/pulls?"):
            return copy.deepcopy(self.open_pulls)
        if method == "GET" and path.startswith("/issues?"):
            mode = path.split("labels=", 1)[1].split("&", 1)[0]
            return [{"number": pr["number"], "pull_request": {}} for pr in self.open_pulls
                    if any(label["name"] == mode for label in pr["labels"])]
        if method == "GET" and path.startswith("/commits/"):
            sha = path.split("/")[2]
            latest = {}
            for target, status in reversed(self.statuses):
                if target == sha and status["context"] not in latest:
                    latest[status["context"]] = status
            return {"statuses": list(latest.values())}
        if method == "GET" and "/comments?" in path:
            return copy.deepcopy(self.comments)
        if method == "POST" and path == "/issues/7/comments":
            self.comments.append({"id": len(self.comments) + 1, "body": payload["body"],
                                  "user": {"login": "github-actions[bot]", "type": "Bot"}})
        elif method == "PATCH" and path.startswith("/issues/comments/"):
            number = int(path.rsplit("/", 1)[-1])
            next(row for row in self.comments if row["id"] == number)["body"] = payload["body"]
        elif method == "POST" and path.startswith("/statuses/"):
            self.statuses.append((path.rsplit("/", 1)[-1], copy.deepcopy(payload)))
        return {}


class FakeTransport:
    def __init__(self, response=None, summaries=None, error=None):
        self.response = copy.deepcopy(response if response is not None else job())
        self.summaries = summaries
        self.error = error
        self.calls = []

    def call(self, request):
        self.calls.append(copy.deepcopy(request))
        if self.error:
            raise client.ControllerError(self.error)
        if request["op"] == "list":
            return {"schema_version": 1, "jobs": copy.deepcopy(self.summaries if self.summaries is not None else [self.response])}
        return copy.deepcopy(self.response)


def controller(github=None, transport=None):
    return client.Controller(github or FakeGitHub(), transport or FakeTransport(), REPO, RUN_URL)


class AdmissionTests(unittest.TestCase):
    def test_same_repo_nondraft_real_api_source_and_mode_precedence(self):
        current = pull(labels=("ready-for-test", "test-live", "benchmark"))
        expected = client.admission(current, REPO)
        self.assertEqual(expected["mode"], "benchmark")
        self.assertEqual(expected["candidate_sha"], SHA)
        self.assertNotEqual(expected["candidate_sha"], current["merge_commit_sha"])
        self.assertEqual(client.admission(pull(labels=("test-live",)), REPO)["mode"], "test-live")

    def test_forks_drafts_unrelated_labels_and_closed_unmerged_are_ignored(self):
        closed = pull()
        closed["state"] = "closed"
        for pr in (pull(fork=True), pull(draft=True), pull(labels=("ready-for-test",)), closed):
            with self.subTest(pr=pr):
                self.assertIsNone(client.admission(pr, REPO))
                transport = FakeTransport()
                control = controller(FakeGitHub([pr]), transport)
                control.submit(7)
                self.assertEqual(transport.calls, [])
                self.assertEqual(control.github.comments, [])
                self.assertEqual(control.github.statuses, [])

    def test_target_event_never_trusts_event_pr_head(self):
        control = controller()
        control.event("pull_request_target", {"action": "labeled", "number": 7,
                      "label": {"name": "benchmark"}, "pull_request": pull(sha=NEW_SHA)}, "outsider")
        self.assertEqual(control.transport.calls[0]["candidate_sha"], SHA)
        self.assertEqual(control.transport.calls[0]["run_url"], RUN_URL)

    def test_unrelated_label_event_cannot_submit_even_with_benchmark_label(self):
        control = controller()
        control.event("pull_request_target", {"action": "labeled", "number": 7,
                      "label": {"name": "documentation"}}, "outsider")
        self.assertEqual(control.transport.calls, [])
        self.assertEqual(control.github.requests, [])

    def test_dispatch_requires_maintainer_and_resolves_actual_pr(self):
        control = controller()
        control.github.permission = "read"
        with self.assertRaisesRegex(client.ControllerError, "maintainer"):
            control.event("workflow_dispatch", {"inputs": {"pr_number": "7"}}, "reader")
        self.assertEqual(control.transport.calls, [])
        control.github.permission = "maintain"
        control.event("workflow_dispatch", {"inputs": {"pr_number": "7"}}, "maintainer")
        self.assertEqual(control.transport.calls[0]["candidate_sha"], SHA)

    def test_merged_pr_uses_merge_commit_for_request_status_and_tested_source(self):
        pr = pull(merged=True)
        control = controller(FakeGitHub([pr]), FakeTransport(job(pr)))
        control.submit(7)
        self.assertEqual(control.transport.calls[0]["candidate_sha"], MERGE_SHA)
        self.assertEqual(control.transport.calls[0]["pr_head_sha"], SHA)
        self.assertEqual({sha for sha, _ in control.github.statuses}, {MERGE_SHA})
        self.assertEqual({row["state"] for _, row in control.github.statuses}, {"success"})

    def test_merged_pr_old_head_evidence_cannot_succeed(self):
        pr = pull(merged=True)
        response = job(pr)
        response["report"]["source"]["live"]["after"] = "git:" + SHA
        control = controller(FakeGitHub([pr]), FakeTransport(response))
        control.submit(7)
        self.assertEqual({row["state"] for _, row in control.github.statuses}, {"error"})
        self.assertEqual({sha for sha, _ in control.github.statuses}, {MERGE_SHA})


class StatusTests(unittest.TestCase):
    def states(self, value):
        return client.status_states(value, "benchmark")

    def test_only_eligible_exact_nonregressing_metric_succeeds(self):
        self.assertEqual(self.states(job(metric=1)), {"test-live": "success", "benchmark": "success"})
        self.assertEqual(self.states(job(metric=1.01))["benchmark"], "failure")
        for metric in (None, 0, -1, float("nan"), float("inf"), True):
            with self.subTest(metric=metric):
                self.assertEqual(self.states(job(metric=metric))["benchmark"], "error")
        value = job()
        value["report"]["performance"]["eligible"] = False
        self.assertEqual(self.states(value)["benchmark"], "error")

    def test_missing_skipped_failed_or_unfinished_correctness_never_passes(self):
        changes = ({"required": 0, "passed": 0}, {"passed": 1}, {"skipped": 1},
                   {"errors": 1}, {"missing": 1}, {"failed": 1}, {"loads": {}},
                   {"loads": {"required": 8, "completed": 7}})
        for change in changes:
            value = job()
            value["report"]["correctness"].update(change)
            with self.subTest(change=change):
                self.assertNotIn("success", self.states(value).values())
        value = job()
        value["report"].pop("correctness")
        self.assertNotIn("success", self.states(value).values())

    def test_full_eight_load_native_dynamic_coverage_is_required_for_both_modes(self):
        changes = (None, {}, {"required_loads": 1, "complete_loads": 1},
                   {"complete_loads": 7}, {"required_case_loads": 0, "passed_case_loads": 0},
                   {"passed_case_loads": 319}, {"unproven_case_loads": 1},
                   {"failed_case_loads": 1}, {"complete_loads": True},
                   {"failed_case_loads": None})
        for change in changes:
            value = job()
            if change is None or change == {}:
                value["report"]["correctness"]["dynamic"] = change
            else:
                value["report"]["correctness"]["dynamic"].update(change)
            with self.subTest(change=change):
                self.assertNotIn("success", self.states(value).values())
                self.assertNotIn("success", client.status_states(value, "test-live").values())

    def test_native_dynamic_failure_precedes_invalid_missing_evidence(self):
        value = job()
        value["report"]["status"] = "INVALID"
        value["report"]["source"] = {}
        value["report"]["correctness"]["status"] = "INVALID"
        value["report"]["correctness"]["dynamic"]["failed_case_loads"] = 1
        self.assertEqual(self.states(value), {"test-live": "failure", "benchmark": "failure"})

    def test_known_failure_precedes_missing_source_or_invalid_performance(self):
        value = job()
        value["report"]["correctness"].update(status="FAIL", failed=1)
        value["report"]["source"] = {}
        value["report"]["status"] = "INVALID"
        value["report"]["performance"] = {"status": "INVALID", "eligible": False}
        self.assertEqual(self.states(value), {"test-live": "failure", "benchmark": "failure"})
        value = job()
        value["report"]["performance"] = {"status": "FAIL", "eligible": False}
        value["report"]["status"] = "INVALID"
        self.assertEqual(self.states(value)["benchmark"], "failure")

    def test_live_only_ignores_unavailable_optimization_and_publishes_only_live(self):
        pr = pull(labels=("test-live",))
        value = job(pr)
        value["report"]["performance"] = {"status": "NOT_REQUESTED", "eligible": False, "metric": None}
        control = controller(FakeGitHub([pr]), FakeTransport(value))
        control.submit(7)
        self.assertEqual([(p["context"], p["state"]) for _, p in control.github.statuses],
                         [("Benchmaxxer / live", "success")])

    def test_running_is_pending_not_empty_pass(self):
        for state in ("queued", "running"):
            value = job(state=state)
            value["report"] = {}
            self.assertEqual(self.states(value), {"test-live": "pending", "benchmark": "pending"})

    def test_running_known_failures_are_published_before_other_work_finishes(self):
        changes = ({"status": "FAIL"}, {"failed": 1}, {"native_status": "FAIL"})
        for change in changes:
            value = job(state="running")
            value["report"]["correctness"].update(change)
            with self.subTest(change=change):
                self.assertEqual(self.states(value), {"test-live": "failure", "benchmark": "failure"})
        value = job(state="running")
        value["report"]["correctness"]["status"] = "INVALID"
        value["report"]["correctness"]["dynamic"]["failed_case_loads"] = 1
        self.assertEqual(self.states(value), {"test-live": "failure", "benchmark": "failure"})

    def test_running_performance_failure_does_not_certify_unfinished_live_work(self):
        value = job(state="running")
        value["report"]["performance"]["status"] = "FAIL"
        self.assertEqual(self.states(value), {"test-live": "pending", "benchmark": "failure"})

    def test_live_attempt_cannot_be_upgraded_or_rescored(self):
        old = job(pull(labels=("test-live",)))
        control = controller(transport=FakeTransport(old))
        control.submit(7)
        self.assertEqual({p["context"]: p["state"] for _, p in control.github.statuses},
                         {"Benchmaxxer / live": "success", "Benchmaxxer / benchmark": "error"})


class PublicationTests(unittest.TestCase):
    def test_changed_head_preserves_old_comment_but_refuses_all_statuses(self):
        control = controller(FakeGitHub([pull(), pull(sha=NEW_SHA)]))
        control.submit(7)
        self.assertEqual(control.github.statuses, [])
        body = control.github.comments[0]["body"]
        self.assertIn(SHA, body)

    def test_labels_removed_during_submission_refuses_publication(self):
        control = controller(FakeGitHub([pull(), pull(labels=())]))
        control.submit(7)
        self.assertEqual(control.github.comments, [])
        self.assertEqual(control.github.statuses, [])

    def test_old_instrument_cannot_bless_current_default_policy(self):
        response = job()
        response["evidence"]["instrument_sha256"] = "e" * 64
        control = controller(transport=FakeTransport(response))
        control.submit(7)
        self.assertEqual({status["state"] for _, status in control.github.statuses}, {"error"})
        self.assertFalse(control.exports[0]["report"]["performance"]["eligible"])
        self.assertIsNone(control.exports[0]["report"]["performance"]["metric"])
        self.assertIn("instrument_policy_mismatch", control.exports[0]["report"]["blockers"])

    def test_running_to_finished_updates_one_comment_without_status_spam(self):
        github = FakeGitHub()
        control = controller(github, FakeTransport(job(state="running")))
        control.submit(7)
        self.assertEqual({row["state"] for _, row in github.statuses}, {"pending"})
        finished = controller(github, FakeTransport(job()))
        finished.submit(7)
        self.assertEqual(len(github.comments), 1)
        self.assertEqual([row["state"] for _, row in github.statuses], ["pending", "pending", "success", "success"])
        old_count = len(github.statuses)
        finished.submit(7)
        self.assertEqual(len(github.comments), 1)
        self.assertEqual(len(github.statuses), old_count)

    def test_source_mismatched_response_becomes_visible_invalid_not_success(self):
        response = job()
        response["candidate_sha"] = NEW_SHA
        control = controller(transport=FakeTransport(response))
        control.submit(7)
        self.assertEqual({row["state"] for _, row in control.github.statuses}, {"error"})
        self.assertIn("benchmark_source_association_invalid", control.github.comments[0]["body"])

    def test_missing_transport_or_fixture_is_visible_invalid(self):
        for code in ("benchmark_transport_missing", "fixture_unavailable"):
            with self.subTest(code=code):
                control = controller(transport=FakeTransport(error=code))
                control.submit(7)
                self.assertEqual({row["state"] for _, row in control.github.statuses}, {"error"})
                self.assertIn(code, control.github.comments[0]["body"])


    def test_new_source_gets_distinct_comment_without_overwriting_old_evidence(self):
        github = FakeGitHub()
        controller(github).submit(7)
        old_body = github.comments[0]["body"]
        github.prs = [pull(sha=NEW_SHA)]
        controller(github, FakeTransport(job(pull(sha=NEW_SHA)))).submit(7)
        self.assertEqual(len(github.comments), 2)
        self.assertEqual(github.comments[0]["body"], old_body)
        self.assertIn(NEW_SHA, github.comments[1]["body"])


    def test_malformed_safe_summary_is_invalid_without_losing_publication(self):
        for changes in ({"run_ids": None}, {"report": {"markdown": 123}}):
            response = job()
            response.update(changes)
            control = controller(transport=FakeTransport(response))
            control.submit(7)
            self.assertEqual({row["state"] for _, row in control.github.statuses}, {"error"})

    def test_user_spoofed_marker_is_not_modified(self):
        github = FakeGitHub()
        github.comments = [{"id": 90, "body": client.marker_for(job()) + "\nspoof",
                            "user": {"type": "User", "login": "outsider"}}]
        controller(github).submit(7)
        self.assertEqual(len(github.comments), 2)
        self.assertTrue(github.comments[0]["body"].endswith("spoof"))

    def test_schedule_recovers_replaced_open_and_merged_label_events_once(self):
        for merged in (False, True):
            with self.subTest(merged=merged), tempfile.TemporaryDirectory() as root:
                base = Path(root)
                config = {"schema_version": 1, "repository": REPO, "root": str(base / "jobs"),
                          "loadlab_api": "http://127.0.0.1:8094/v1", "loadlab_root": str(base / "loadlab"),
                          "token_file": str(base / "token"), "targets_file": str(base / "targets.json"),
                          "source_root": str(Path(worker.__file__).resolve().parents[2]),
                          "source_sha256": "d" * 64, "reference_run_ids": []}
                launches = []

                class LocalTransport:
                    def call(self, request):
                        return worker.dispatch(request, config, base / "config.json",
                                               launcher=lambda *args: launches.append(args), active=lambda _: True)

                github = FakeGitHub([pull(merged=merged)])
                control = controller(github, LocalTransport())
                control.event("schedule", {}, "github-actions[bot]")
                candidate = MERGE_SHA if merged else SHA
                directory = Path(config["root"]) / ("pr-7-" + candidate)
                first = (directory / "request.json").read_bytes()
                control.event("schedule", {}, "github-actions[bot]")
                self.assertEqual(len(launches), 1)
                self.assertEqual((directory / "request.json").read_bytes(), first)
                self.assertEqual(len(github.comments), 1)
                self.assertEqual({target for target, _ in github.statuses}, {candidate})
                self.assertEqual({status["state"] for _, status in github.statuses}, {"pending"})


    def test_schedule_ignores_forks_and_unlabelled_jobs(self):
        for pr in (pull(fork=True), pull(labels=())):
            control = controller(FakeGitHub([pr]))
            control.refresh()
            self.assertEqual([row["op"] for row in control.transport.calls], ["list"])
            self.assertEqual(control.github.comments, [])

    def test_schedule_transport_failure_comments_invalid_without_submitting(self):
        control = controller(transport=FakeTransport(error="benchmark_transport_missing"))
        with self.assertRaises(client.ControllerError):
            control.refresh()
        self.assertEqual([row["op"] for row in control.transport.calls], ["list"])
        self.assertEqual({row["state"] for _, row in control.github.statuses}, {"error"})

    def test_safe_export_preserves_exact_report_and_evidence_not_raw_payloads(self):
        response = job()
        response.update(token="secret-not-for-artifacts", stderr="secret-diagnostic")
        response["evidence"].update(token="secret-not-for-artifacts", raw_log="secret-diagnostic",
                                    artifact_url="https://github.com/kortix-ai/platinum/actions/runs/123",
                                    bad_url="https://user:password@example.com/log?token=secret")
        exported = client.safe_job(response, client.admission(pull(), REPO))
        self.assertEqual(exported["report"], response["report"])
        self.assertEqual(exported["evidence"]["decision_id"], "bd-fixture")
        serialized = json.dumps(exported)
        self.assertNotIn("secret", serialized)
        self.assertNotIn("password", serialized)
        self.assertIn(RUN_URL, serialized)


class TimingChartContractTests(unittest.TestCase):
    def test_chart_api_rejects_unsafe_titles_and_category_labels(self):
        for unsafe in ('W1"\nbar [999]', "```mermaid", "<img src=x>", "API\nCandidate"):
            with self.subTest(unsafe=unsafe):
                with self.assertRaises(ValueError):
                    client.mermaid_xy_chart(unsafe, ["API"], [("candidate", [1])])
                with self.assertRaises(ValueError):
                    client.mermaid_xy_chart("W1", [unsafe], [("candidate", [1])])

    def test_chart_api_rejects_nonfinite_coordinates(self):
        for value in (float("nan"), float("inf"), float("-inf")):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    client.mermaid_xy_chart("W1", ["API"], [("candidate", [value])])

    def test_chart_api_rejects_mismatched_coordinate_counts(self):
        for values in ([], [1, 2]):
            with self.subTest(values=values):
                with self.assertRaises(ValueError):
                    client.mermaid_xy_chart("W1", ["API"], [("candidate", values)])

    def test_observed_zero_is_visible_but_numeric_booleans_are_not_timings(self):
        chart = client.mermaid_xy_chart("W1", ["API"], [("candidate", [0])])
        self.assertEqual(chart_values(chart), [[0]])
        for value in (True, False, -1, "0"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                client.mermaid_xy_chart("W1", ["API"], [("candidate", [value])])

    def test_qualified_pair_is_chart_first_and_uses_actual_tails_samples_and_ratio(self):
        for metric, verdict in ((0.9, "no observed regression"), (1.2, "REGRESSION")):
            with self.subTest(metric=metric):
                value = timed_job(metric=metric)
                primary, diagnostics, observed_metric = client.timing_charts(value)
                self.assertEqual(observed_metric, metric)
                self.assertEqual(chart_values(primary), [[100] * 8, [100 * metric] * 8])
                self.assertEqual(chart_values(diagnostics), [])
                for row in value["report"]["timings"]["loads"]:
                    self.assertIn("=" + str(row["candidate"]["n"]), primary)
                body = client.comment_body(value, client.admission(pull(), REPO), RUN_URL)
                self.assertLess(body.index("```mermaid"), body.index("All-tests/correctness:"))
                self.assertLess(body.index("Regression:"), body.index("<details>"))
                self.assertIn("Regression: **" + verdict + "**", body)
                self.assertIn(str(metric) + "×", body)
                self.assertIn('y-axis "p95 ms"', body)
                self.assertIn(RUN_URL + "#artifacts", body)
        value = timed_job()
        value["report"]["timings"]["loads"][0]["candidate"]["p95_ms"] = 10
        self.assertEqual(client.timing_charts(value)[2], 0.9)
        value["report"]["performance"]["metric"] = 0.8
        self.assertIsNone(client.timing_charts(value)[2])

    def test_comparison_tolerance_cannot_cross_or_round_away_the_regression_boundary(self):
        for slower_plot in (True, False):
            value = timed_job(metric=1.0)
            if slower_plot:
                value["report"]["timings"]["loads"][0]["candidate"]["p95_ms"] = 100.00000001
            else:
                value["report"]["performance"]["metric"] = 1.0000000001
            with self.subTest(slower_plot=slower_plot):
                self.assertIsNone(client.timing_charts(value)[2])
        value = timed_job(metric=1.0000000001)
        self.assertGreater(client.timing_charts(value)[2], 1)
        body = client.comment_body(value, client.admission(pull(), REPO), RUN_URL)
        displayed = re.search(r"([0-9.e+-]+)×", body)
        self.assertIsNotNone(displayed)
        self.assertGreater(float(displayed[1]), 1)

    def test_unqualified_or_inconsistent_pairs_never_claim_measured_nonregression(self):
        def mutate(value, reason):
            report, timing = value["report"], value["report"]["timings"]
            if reason == "duplicate":
                timing["loads"].append(copy.deepcopy(timing["loads"][0]))
            elif reason == "missing":
                timing["loads"][0]["reference"] = None
            elif reason == "no-reference":
                for row in timing["loads"]:
                    row["reference"] = None
            elif reason == "insufficient":
                timing["loads"][0]["candidate"]["n"] = 1
            elif reason == "unqualified":
                timing["loads"][0]["candidate"]["qualified"] = False
            elif reason == "zero-reference":
                timing["loads"][0]["reference"]["p95_ms"] = 0
            elif reason == "nonfinite":
                timing["loads"][0]["candidate"]["p95_ms"] = float("nan")
            elif reason == "boolean-samples":
                timing["loads"][0]["candidate"]["n"] = True
            elif reason == "reversed-percentiles":
                timing["loads"][0]["candidate"]["p50_ms"] = 999
            elif reason == "wrong-score":
                report["performance"]["metric"] = 0.1
            elif reason == "ineligible":
                timing["comparison_eligible"] = False
            elif reason == "source":
                report["source"]["benchmark"]["exact"] = False
            elif reason == "failed":
                report["correctness"].update(status="FAIL", failed=1)
            elif reason == "native-failed":
                report["correctness"]["dynamic"]["failed_case_loads"] = 1
            elif reason == "running":
                value["state"] = "running"
        for reason in ("duplicate", "missing", "no-reference", "insufficient", "unqualified", "zero-reference", "nonfinite",
                       "boolean-samples", "reversed-percentiles", "wrong-score", "ineligible", "source",
                       "failed", "native-failed", "running"):
            with self.subTest(reason=reason):
                value = timed_job()
                mutate(value, reason)
                primary, _, metric = client.timing_charts(value)
                self.assertIsNone(metric)
                self.assertEqual(len(chart_values(primary)), 1)
                body = client.comment_body(value, client.admission(pull(), REPO), RUN_URL)
                self.assertIn("Regression: **UNKNOWN**", body)
                self.assertNotIn("no observed regression", body)
                states = client.status_states(value, "benchmark")
                expected = ("FAIL" if "failure" in states.values() else "INVALID" if "error" in states.values()
                            else "RUNNING" if "pending" in states.values() else "PASS")
                self.assertIn("**" + expected + "** · All-tests/correctness:", body)
        value = timed_job()
        self.assertIsNone(client.timing_charts(value, same_source=False)[2])
        body = client.comment_body(value, client.admission(pull(sha=NEW_SHA), REPO), RUN_URL)
        self.assertIn("STALE", body)
        self.assertIn("Regression: **UNKNOWN**", body)

    def test_sparse_duplicate_loads_omit_ambiguous_points_without_inventing_zeroes_or_pairs(self):
        value = timed_job()
        loads = value["report"]["timings"]["loads"]
        value["report"]["timings"]["loads"] = [
            loads[0], copy.deepcopy(loads[0]),
            {"load_id": loads[1]["load_id"], "candidate": {"n": 3, "p95_ms": 0}},
            {"load_id": loads[2]["load_id"], "reference": {"n": 4, "p95_ms": 7}},
            {"load_id": loads[3]["load_id"], "candidate": {"n": 5, "p95_ms": float("inf")}},
        ]
        primary, diagnostics, metric = client.timing_charts(value)
        self.assertIsNone(metric)
        self.assertEqual(chart_values(primary), [[0]])
        self.assertEqual(chart_values(diagnostics), [[7]])
        self.assertIn('x-axis ["File"]', primary)
        self.assertIn("File=3", primary)
        self.assertIn("Stop=4", diagnostics)
        self.assertNotIn('x-axis ["API"', primary)
        value["report"]["timings"]["loads"] = []
        self.assertEqual(chart_values(client.timing_charts(value)[0]), [])

    def test_operation_walls_stay_collapsed_and_separate_by_load_source_and_operation(self):
        value = timed_job()
        timing = value["report"]["timings"]
        lid = timing["loads"][0]["load_id"]
        timing["operations"] = [
            {"load_id": lid, "source": source, "operation": "create", "n": 3, "p95_ms": wall}
            for source, wall in (("case", 11), ("victim", 22), ("load", 33))]
        duplicate = {"load_id": lid, "source": "case", "operation": "get", "n": 4, "p95_ms": 44}
        timing["operations"] += [duplicate, copy.deepcopy(duplicate),
                                 {"load_id": lid, "source": "private/error", "operation": "create", "n": 2, "p95_ms": 55}]
        primary, diagnostics, metric = client.timing_charts(value)
        self.assertEqual(metric, 0.9)
        self.assertEqual(chart_values(primary), [[100] * 8, [90] * 8])
        self.assertEqual(chart_values(diagnostics), [[11], [33], [22]])
        body = client.comment_body(value, client.admission(pull(), REPO), RUN_URL)
        self.assertLess(body.index("<details>"), body.index("  bar [11]"))
        self.assertNotIn("private/error", body)

    def test_missing_reference_failing_cohort_preserves_failure_and_dynamic_counts(self):
        value = timed_job()
        checks = value["report"]["correctness"]
        checks.update(status="FAIL", required=520, passed=0, failed=7, failed_runs=3, unproven_runs=1)
        checks["dynamic"].update(required_case_loads=4160, passed_case_loads=320,
                                 failed_case_loads=5, unproven_case_loads=3835, complete_loads=0)
        checks["native_failure_observations"] = [
            {"run_id": "ll-failed", "failed": 2, "source": "status.json.dynamic_progress.failed"}]
        for row in value["report"]["timings"]["loads"]:
            row["reference"] = None
        safe = client.safe_job(value, client.admission(pull(), REPO))
        self.assertEqual(safe["report"]["correctness"]["native_failure_observations"],
                         checks["native_failure_observations"])
        body = client.comment_body(safe, client.admission(pull(), REPO), RUN_URL)
        self.assertIn("**FAIL**", body)
        self.assertIn("Regression: **UNKNOWN**", body)
        for count in ("0/520", "320/4160", "3835", "0/8"):
            self.assertIn(count, body)
        self.assertNotIn("no observed regression", body)
        self.assertNotIn("**PASS**", body)

    def test_comment_does_not_publish_private_source_or_remote_error_bodies(self):
        value = timed_job()
        value["report"]["source"]["live"]["after"] = "/private/worktree/error"
        value["report"]["blockers"] = ["safe_code", "<script>remote-error</script>", "/private/token"]
        value["report"]["markdown"] = "remote-error-body"
        body = client.comment_body(value, client.admission(pull(), REPO), RUN_URL)
        self.assertIn("safe_code", body)
        for private in ("/private", "remote-error", "<script>"):
            self.assertNotIn(private, body)


class TransportTests(unittest.TestCase):
    def test_private_transport_key_stays_off_argv_and_is_removed(self):
        with tempfile.TemporaryDirectory() as root:
            env = {"RUNNER_TEMP": root, "PR_BENCH_SSH_HOST": "bench-user@bench.example.com",
                   "PR_BENCH_SSH_KEY": "private-key-fixture", "PR_BENCH_KNOWN_HOSTS": "known-host-fixture"}
            request = {"op": "submit", "repository": REPO, "pr_number": 7,
                       "candidate_sha": SHA, "pr_head_sha": SHA, "mode": "benchmark", "run_url": RUN_URL}

            def run(command, **kwargs):
                self.assertNotIn(env["PR_BENCH_SSH_KEY"], " ".join(command))
                self.assertNotIn(SHA, " ".join(command))
                key_path = Path(command[command.index("-i") + 1])
                self.assertEqual(stat.S_IMODE(key_path.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(key_path.parent.stat().st_mode), 0o700)
                self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
                return subprocess.CompletedProcess(command, 0, json.dumps(job()).encode())

            with patch.object(client.subprocess, "run", side_effect=run):
                client.SSHTransport(env).call(request)
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_missing_transport_and_untrusted_host_never_launch_ssh(self):
        with patch.object(client.subprocess, "run") as run:
            with self.assertRaises(client.ControllerError):
                client.SSHTransport({}).call({"op": "list"})
            with tempfile.TemporaryDirectory() as root:
                env = {"RUNNER_TEMP": root, "PR_BENCH_SSH_HOST": "-oProxyCommand=evil",
                       "PR_BENCH_SSH_KEY": "key", "PR_BENCH_KNOWN_HOSTS": "host"}
                with self.assertRaises(client.ControllerError):
                    client.SSHTransport(env).call({"op": "list"})
            run.assert_not_called()


class CLITests(unittest.TestCase):
    def test_event_reads_runtime_event_and_token_and_writes_only_safe_results(self):
        with tempfile.TemporaryDirectory() as root:
            event_path = Path(root) / "event.json"
            event_path.write_text(json.dumps({"action": "labeled", "number": 7,
                                             "label": {"name": "benchmark"}}))
            env = {"GITHUB_EVENT_PATH": str(event_path), "GITHUB_EVENT_NAME": "pull_request_target",
                   "GITHUB_TOKEN": "runtime-secret-token", "GITHUB_REPOSITORY": REPO,
                   "GITHUB_RUN_ID": "123", "GITHUB_ACTOR": "maintainer"}
            github = FakeGitHub()
            with patch.dict(os.environ, env, clear=True), patch.object(client, "GitHub", return_value=github) as factory:
                with patch.object(client.SSHTransport, "call", return_value=job()):
                    self.assertEqual(client.main(["event", "--output-dir", root]), 0)
                factory.assert_called_once_with(REPO, "runtime-secret-token", "https://api.github.com")
            artifact = json.loads((Path(root) / "results.json").read_text())
            self.assertIsNone(artifact["error"])
            self.assertEqual(artifact["jobs"][0]["candidate_sha"], SHA)
            self.assertNotIn("runtime-secret-token", json.dumps(artifact))


if __name__ == "__main__":
    unittest.main()

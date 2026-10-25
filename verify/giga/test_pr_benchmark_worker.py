"""Offline coordinator semantics; synthetic receipts never certify the live lane."""
import concurrent.futures
import copy
import json
import os
from pathlib import Path
import tempfile
import time
import threading
import types
import unittest
from unittest.mock import patch

import loadlab_decision
import loadlab_identity
import pr_benchmark_github as github
import pr_benchmark_worker as worker
from test_loadlab_identity import product_fixture


CANDIDATE = "b" * 40
SOURCE = "a" * 64
CASE_COUNT = 503


class Clock:
    def __init__(self):
        self.value = time.time()

    def __call__(self):
        self.value += .01
        return self.value

    def sleep(self, seconds):
        self.value += seconds


class OfflineBackend(worker.NativeBackend):
    """Inject a synthetic queue/receipt source, retaining native identity/report gates."""

    def __init__(self, config, clock):
        super().__init__(config)
        self.clock = clock
        self.posts = []
        self.observations = 0
        self.source_version = "git:" + CANDIDATE
        self.changed_after = False
        self.submission_error_at = None
        self.interrupt_at = None
        self.failed_at = None
        self.partial_at = None
        self.unqualified_reference = False
        self.planner = types.SimpleNamespace(instrument_sha256=lambda: "d" * 64)

    def prepare(self):
        compiled = {"selection": {"feature_ids": [], "catalog_sha256": "e" * 64},
                    "native": {"case_set": {"id": "fixture-bank", "case_set_sha256": "c" * 64, "required_cases": CASE_COUNT},
                               "payloads": {"load-" + str(i): {} for i in range(8)}}}
        jobs = [{"preset": "load-" + str(i), "native": True,
                 "spec": {"target": "lane", "scenario_id": "load-" + str(i), "checks": ["fixture.native"], "workflows": [], "load": [],
                          "dynamic_cases": {"selection": "all"}}} for i in range(8)]
        jobs += [{"preset": "correctness-" + str(i), "native": False,
                  "spec": {"target": "lane", "checks": ["fixture.stable-" + str(i)], "workflows": [], "load": []}}
                 for i in range(2)]
        return compiled, jobs, {"selected": ["fixture.stable-0", "fixture.stable-1"],
                                "excluded": [{"id": "fixture.destructive", "reason": "destructive or unreviewed cost tier"}]}

    def observe(self):
        self.observations += 1
        version = "git:" + "f" * 40 if self.changed_after and self.observations > 1 else self.source_version
        at = self.clock()
        snapshot = product_fixture(version, at=at)
        snapshot["completed_at"] = at
        return {"runtime": snapshot, "runtime_identity": loadlab_identity.signature(snapshot),
                "source": {"source_sha256": SOURCE, "catalog_sha256": "e" * 64,
                           "instrument_sha256": "d" * 64, "case_set_id": "fixture-bank",
                           "case_set_sha256": "c" * 64}, "admission": {"minimum_interval_s": .01}}

    def call(self, method, suffix, body=None):
        if method != "POST":
            raise AssertionError("unexpected synthetic read")
        self.posts.append((suffix, copy.deepcopy(body)))
        if suffix == "/benchmark/pins":
            manifest = {"feature_ids": [], "arms": {"candidate": {"product_identity": body["candidate_runtime_identity"]}}}
            digest = loadlab_decision.content_sha256(manifest)
            return {"pin_id": digest.removeprefix("sha256:"), "manifest_sha256": digest,
                    "manifest": manifest, "reference_verdict": "FAIL" if self.unqualified_reference else "PASS",
                    "reference_evidence_status": "pass", "reference_run_ids": body["reference_run_ids"]}
        if suffix != "/runs":
            raise AssertionError("decision is intentionally unavailable in this synthetic cohort")
        index = sum(route == "/runs" for route, _ in self.posts) - 1
        if index == self.interrupt_at:
            raise KeyboardInterrupt()
        if index == self.submission_error_at:
            raise OSError("secret=must-never-escape raw HTTP diagnostic")
        return {"id": "ll-offline-" + str(index), "state": "queued"}

    def validate(self, spec):
        return copy.deepcopy(spec)

    def capture(self, path, entry):
        return {"synthetic_index": int(entry["id"].rsplit("-", 1)[1])}

    def outcome(self, entry, captured, expected_runtime, expected_sha):
        index = captured["synthetic_index"]
        failed = index == self.failed_at
        partial = index == self.partial_at
        return {"id": entry["id"], "preset": entry["preset"], "target": "lane",
                "scenario_id": entry["spec"].get("scenario_id"),
                "requested_checks": entry["requested_checks"], "state": "running" if partial else "done",
                "verdict": "FAIL" if failed else "INVALID" if partial else "PASS",
                "verdict_reasons": [{"outcome": "FAIL", "code": "check_failure"}] if failed else [],
                "checks": {cid: {"pass": 0 if failed else 1, "fail": int(failed), "skip": 0, "error": 0}
                           for cid in entry["requested_checks"]},
                "dynamic_cases": {"case_set_id": "fixture-bank", "case_set_sha256": "c" * 64,
                                  "defined": CASE_COUNT, "observed": CASE_COUNT, "passed": 0 if failed else CASE_COUNT,
                                  "failed": CASE_COUNT if failed else 0, "unproven": 0,
                                  "executed": CASE_COUNT, "complete": not failed, "identity_matches": True,
                                  "cleanup_verified": True, "observed_failures": CASE_COUNT if failed else 0,
                                  "invalid_records": 0, "duplicate_case_ids": [],
                                  "outcomes": {"pass": 0 if failed else CASE_COUNT, "fail": CASE_COUNT if failed else 0,
                                               "skip": 0, "error": 0, "unknown": 0}},
                "grades": {}, "ready": not partial,
                "cleanup": {"leaked": 0, "unverified": []}, "after_exit": {"done": not partial, "leaked": 0}}


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.environment = patch.dict(os.environ)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        root = Path(self.temporary.name)
        self.config = {"schema_version": 1, "repository": "kortix-ai/platinum", "root": str(root / "jobs"),
                       "loadlab_api": "http://127.0.0.1:8094/v1", "loadlab_root": str(root / "loadlab"),
                       "token_file": str(root / "token"), "targets_file": str(root / "targets.json"),
                       "source_root": str(Path(worker.__file__).resolve().parents[2]), "source_sha256": SOURCE,
                       "reference_run_ids": []}
        self.request = {"op": "submit", "repository": "kortix-ai/platinum", "pr_number": 17,
                        "candidate_sha": CANDIDATE, "pr_head_sha": "c" * 40, "mode": "benchmark",
                        "run_url": "https://github.com/kortix-ai/platinum/actions/runs/123", "instrument_sha256": "d" * 64}
        self.config_path = root / "config.json"
        self.config_path.write_text(json.dumps(self.config))
        self.launches = []
        self.clock = Clock()
        self.backend = OfflineBackend(self.config, self.clock)

    def submit(self, request=None):
        return worker.dispatch(request or self.request, self.config, self.config_path,
                               launcher=lambda *args: self.launches.append(args), active=lambda _: True)

    def execute(self):
        return worker.execute(self.config, worker.job_id(self.request), backend_factory=lambda _: self.backend,
                              clock=self.clock, sleep=self.clock.sleep)

    def manifest(self):
        return worker.read_json(worker.job_path(self.config, worker.job_id(self.request)) / "manifest.json")

    def test_concurrent_submit_claims_one_attempt_and_never_upgrades_mode(self):
        self.request["mode"] = "test-live"
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: self.submit(), range(16)))
        self.assertEqual(len(self.launches), 1)
        self.assertEqual({result["job_id"] for result in results}, {worker.job_id(self.request)})
        self.assertEqual({result["pr_head_sha"] for result in results}, {self.request["pr_head_sha"]})
        self.assertEqual({result["mode"] for result in results}, {"test-live"})
        path = worker.job_path(self.config, worker.job_id(self.request)) / "request.json"
        first = path.read_bytes()
        upgrade = self.submit({**self.request, "mode": "benchmark", "run_url": self.request["run_url"] + "9"})
        self.assertEqual(upgrade["mode"], "test-live")
        self.assertIn("mode_locked_to_first_attempt", upgrade["report"]["blockers"])
        self.assertEqual(path.read_bytes(), first)
        self.assertEqual(len(self.launches), 1)

    def test_concurrent_execute_cannot_submit_a_second_cohort(self):
        self.submit()
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.execute(), range(2)))
        self.assertEqual(len(self.backend.posts), 10)
        self.assertTrue(any(result["state"] == "finished" for result in results))
        self.assertEqual(len(self.manifest()["jobs"]), 10)

    def test_ambiguous_systemd_launch_is_never_reissued(self):
        calls = []

        def ambiguous(*args):
            calls.append(args)
            raise OSError("secret=private launch diagnostic")

        first = worker.dispatch(self.request, self.config, self.config_path, launcher=ambiguous, active=lambda _: True)
        second = worker.dispatch(self.request, self.config, self.config_path, launcher=ambiguous, active=lambda _: True)
        self.assertEqual(len(calls), 1)
        self.assertEqual(first["state"], "queued")
        self.assertIn("coordinator_launch_ambiguous", second["report"]["blockers"])
        self.assertNotIn("private launch diagnostic", json.dumps(second))

    def test_malformed_requests_are_rejected_before_claim_or_post(self):
        for mutation in ({"candidate_sha": "../escape"}, {"candidate_sha": "a" * 12},
                         {"pr_number": True}, {"pr_head_sha": "a" * 12},
                         {"repository": "fork/platinum"}, {"mode": "deploy"},
                         {"job": "/etc/shadow"}, {"run_url": "https://github.com/kortix-ai/platinum/actions/runs/123?token=secret"}):
            with self.subTest(mutation=mutation), self.assertRaises(worker.InvalidRequest):
                self.submit({**self.request, **mutation})
        for data in (b"[]", b'{"op":"list","op":"submit"}', b'{"op":NaN}', b"{" + b" " * worker.MAX_REQUEST_BYTES):
            with self.subTest(data=data[:30]), self.assertRaises(worker.InvalidRequest):
                worker.decode_request(data)
        self.assertEqual(self.launches, [])
        self.assertEqual(self.backend.posts, [])
        self.assertFalse(Path(self.config["root"]).exists())

    def test_wrong_short_and_missing_actual_source_are_terminal_before_any_post(self):
        for index, source in enumerate(("git:" + "a" * 40, "git:" + CANDIDATE[:12], None)):
            self.request["pr_number"] = 17 + index
            self.backend.source_version = source
            self.submit()
            result = self.execute()
            self.assertEqual(result["state"], "finished")
            self.assertEqual(result["report"]["status"], "INVALID")
            self.assertIn("candidate_source_mismatch", result["report"]["blockers"])
            self.assertEqual(self.backend.posts, [])

    def test_configuration_refuses_bridge_token_egress_and_non_api_urls(self):
        for endpoint in ("https://outside.example/v1", "http://127.0.0.1.evil:8094/v1",
                         "http://user@127.0.0.1:8094/v1", "http://127.0.0.1:80/v1",
                         "http://127.0.0.1:65536/v1", "http://127.0.0.1:8094/admin",
                         "http://127.0.0.1:8094/v1?token=private", True, None):
            self.config["loadlab_api"] = endpoint
            self.config_path.write_text(json.dumps(self.config))
            with self.subTest(endpoint=endpoint), self.assertRaises(worker.Blocked):
                worker.load_config(self.config_path)

    def test_stale_requested_instrument_is_rejected_before_any_workload(self):
        self.request["instrument_sha256"] = "e" * 64
        self.submit()
        result = self.execute()
        self.assertEqual(result["state"], "finished")
        self.assertEqual(result["report"]["status"], "INVALID")
        self.assertIn("requested_instrument_mismatch", result["report"]["blockers"])
        self.assertEqual(self.backend.posts, [])

    def test_frozen_worker_authority_change_rejects_before_backend(self):
        self.submit()
        self.config["source_sha256"] = "f" * 64
        result = self.execute()
        self.assertIn("worker_source_changed", result["report"]["blockers"])
        self.assertEqual(self.backend.posts, [])

    def test_missing_reference_runs_full_selection_but_never_exports_metric(self):
        self.submit()
        result = self.execute()
        self.assertEqual(len(self.backend.posts), 10)
        self.assertTrue(all(route == "/runs" for route, _ in self.backend.posts))
        self.assertEqual(sum("expected_runtime_identity" in body for _, body in self.backend.posts), 8)
        self.assertTrue(all("benchmark_pin_id" not in body for _, body in self.backend.posts))
        self.assertEqual(result["report"]["correctness"]["status"], "PASS")
        self.assertEqual(result["report"]["status"], "INVALID")
        self.assertIsNone(result["report"]["performance"]["metric"])
        self.assertFalse(result["report"]["performance"]["eligible"])
        self.assertIn("reference_unavailable", result["report"]["blockers"])
        self.assertEqual(len(result["run_ids"]), 10)
        self.assertTrue(result["report"]["source"]["live"]["exact"])
        self.assertEqual(self.manifest()["selection"]["excluded"][0]["id"], "fixture.destructive")

    def test_test_live_can_pass_correctness_without_benchmark_credit(self):
        self.request["mode"] = "test-live"
        self.submit()
        result = self.execute()
        self.assertEqual(result["report"]["status"], "PASS", result["report"]["blockers"])
        self.assertEqual(result["report"]["correctness"]["status"], "PASS")
        self.assertEqual(result["report"]["performance"]["status"], "NOT_REQUESTED")
        self.assertIsNone(result["report"]["performance"]["metric"])
        self.assertFalse(result["report"]["performance"]["eligible"])
        self.assertEqual(len(self.backend.posts), 10)

    def test_failed_reference_pin_precedes_work_and_observations_stay_unpinned(self):
        self.config["reference_run_ids"] = ["ll-reference-" + str(i) for i in range(8)]
        self.backend.unqualified_reference = True
        self.submit()
        result = self.execute()
        self.assertEqual(self.backend.posts[0][0], "/benchmark/pins")
        self.assertEqual(len(self.backend.posts), 11)
        self.assertTrue(all("benchmark_pin_id" not in body for route, body in self.backend.posts if route == "/runs"))
        self.assertIsNone(result["report"]["performance"]["metric"])
        self.assertIn("reference_unqualified_or_ambiguous", result["report"]["blockers"])

    def test_ambiguous_submission_and_observed_failure_survive_duplicate_requests(self):
        self.backend.submission_error_at = 1
        self.backend.failed_at = 0
        self.submit()
        result = self.execute()
        self.assertEqual(result["report"]["status"], "FAIL")
        self.assertEqual(result["report"]["correctness"]["status"], "FAIL")
        self.assertEqual(self.manifest()["jobs"][1]["state"], "submission_error")
        self.assertEqual(len(result["run_ids"]), 9)
        self.assertNotIn("must-never-escape", json.dumps(result))
        before = copy.deepcopy(self.backend.posts)
        repeated = self.execute()
        duplicate = self.submit()
        self.assertEqual(repeated["report"]["status"], "FAIL")
        self.assertEqual(duplicate["report"]["status"], "FAIL")
        self.assertEqual(self.backend.posts, before)
        self.assertEqual(len(self.launches), 1)

    def test_interruption_retains_submitting_and_unexecuted_jobs_without_replay(self):
        self.backend.interrupt_at = 1
        self.submit()
        result = self.execute()
        manifest = self.manifest()
        self.assertEqual(manifest["jobs"][0]["state"], "submitted")
        self.assertEqual(manifest["jobs"][1]["state"], "submitting")
        self.assertTrue(all(entry["state"] == "planned" for entry in manifest["jobs"][2:]))
        self.assertEqual(result["state"], "finished")
        self.assertEqual(result["report"]["status"], "INVALID")
        self.execute()
        self.assertEqual(len(self.backend.posts), 2)

    def test_deadline_preserves_failed_partial_run_and_all_required_jobs(self):
        self.backend.partial_at = 0
        self.backend.failed_at = 0
        self.submit()
        with patch.object(worker, "MAX_WAIT_S", 2):
            result = self.execute()
        self.assertEqual(result["report"]["status"], "FAIL")
        self.assertEqual(len(self.manifest()["jobs"]), 10)
        self.assertFalse(self.manifest()["jobs"][0]["outcome"]["ready"])
        self.assertIn("cohort_incomplete", result["report"]["blockers"])

    def test_source_change_after_observations_blocks_live_success(self):
        self.request["mode"] = "test-live"
        self.backend.changed_after = True
        self.submit()
        result = self.execute()
        self.assertEqual(result["report"]["status"], "INVALID")
        self.assertEqual(result["report"]["correctness"]["status"], "INVALID")
        self.assertIn("candidate_source_mismatch", result["report"]["blockers"])
        self.assertFalse(result["report"]["source"]["live"]["exact"])

    def test_no_status_file_or_dead_coordinator_is_never_green(self):
        self.request["mode"] = "test-live"
        self.submit()
        self.execute()
        path = worker.job_path(self.config, worker.job_id(self.request))
        (path / "status.json").unlink()
        missing = worker.safe_summary(self.config, path.name, active=lambda _: False)
        self.assertNotEqual(missing["report"]["status"], "PASS")
        saved = worker.read_json(path / "request.json")
        saved["created_at"] -= 120
        worker.save_json(path / "request.json", saved)
        worker.save_json(path / "status.json", {"state": "running"})
        dead = worker.safe_summary(self.config, path.name, active=lambda _: False)
        self.assertEqual(dead["state"], "finished")
        self.assertIn("coordinator_incomplete", dead["report"]["blockers"])
        self.assertIsNone(dead["report"]["performance"]["metric"])

    def test_unknown_unit_activity_cannot_remain_pending_after_absolute_deadline(self):
        self.submit()
        path = worker.job_path(self.config, worker.job_id(self.request))
        saved = worker.read_json(path / "request.json")
        saved["created_at"] -= worker.MAX_WAIT_S + 1
        worker.save_json(path / "request.json", saved)
        result = worker.safe_summary(self.config, path.name, active=lambda _: None)
        self.assertEqual(result["state"], "finished")
        self.assertEqual(result["report"]["status"], "INVALID")
        self.assertIn("coordinator_deadline", result["report"]["blockers"])
        self.assertIsNone(result["report"]["performance"]["metric"])

    def test_concurrent_admission_never_observes_half_published_request(self):
        paused, contender, release = threading.Event(), threading.Event(), threading.Event()
        original_save, original_flock = worker.save_json, worker.fcntl.flock
        calls = []

        def pause_publication(path, value, **kwargs):
            if path.name == "request.json":
                paused.set()
                if not release.wait(5):
                    raise AssertionError("publication barrier was not released")
            return original_save(path, value, **kwargs)

        def observe_lock(fd, operation):
            calls.append(fd)
            if len(calls) == 2:
                contender.set()
            return original_flock(fd, operation)

        with patch.object(worker, "save_json", side_effect=pause_publication), patch.object(
                worker.fcntl, "flock", side_effect=observe_lock), concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.submit)
            self.assertTrue(paused.wait(5), "writer did not reach the publication barrier")
            second = pool.submit(self.submit)
            try:
                self.assertTrue(contender.wait(5), "second caller did not reach the admission lock")
            finally:
                release.set()
            results = [first.result(timeout=5), second.result(timeout=5)]
        self.assertEqual(len(self.launches), 1)
        self.assertTrue(all(row["pr_head_sha"] == self.request["pr_head_sha"] and row["mode"] == self.request["mode"]
                            for row in results))

    def test_list_and_status_export_only_saved_safe_summary(self):
        self.submit()
        finished = self.execute()
        listed = worker.dispatch({"op": "list"}, self.config, self.config_path, active=lambda _: False)
        status = worker.dispatch({"op": "status", "pr_number": 17, "candidate_sha": CANDIDATE},
                                 self.config, self.config_path, active=lambda _: False)
        self.assertEqual(listed["schema_version"], 1)
        exported = json.dumps(listed)
        for private in (self.config["token_file"], self.config["source_root"], "artifacts", "runtime_before"):
            self.assertNotIn(private, exported)


    def test_native_outcome_missing_disk_status_is_unfinished_and_failure_survives(self):
        backend = worker.NativeBackend(self.config)
        spec = {"target": "lane", "checks": ["fixture.failure"], "workflows": [], "load": [], "duration_s": 0}
        entry = {"id": "ll-native-fixture", "preset": "fixture", "spec": spec,
                 "requested_checks": ["fixture.failure"]}
        captured = {"response": {"state": "done", "summary": {"checks": {"fixture.failure": {"pass": 0, "fail": 1}},
                                                                 "running_window": [1, 2]}},
                    "artifacts": {"spec.json": spec, "status.json": None, "summary.json": {}, "dynamic-cases.json": None}}
        result = backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)
        self.assertEqual(result["verdict"], "FAIL")
        self.assertFalse(result["ready"])
        self.assertIsNone(result["state"])
        self.assertEqual(result["checks"]["fixture.failure"]["fail"], 1)

    def test_malformed_native_evidence_cannot_erase_recorded_dynamic_failure(self):
        backend = worker.NativeBackend(self.config)
        spec = {"target": "lane", "benchmark_profile": {"baseline_id": "baseline"}}
        entry = {"id": "ll-malformed", "preset": "fixture", "spec": spec, "requested_checks": []}
        captured = {"response": {"summary": {"running_window": [1]}},
                    "artifacts": {"spec.json": spec, "status.json": {"state": "done"},
                                  "dynamic-cases.json": {"results": [{"status": "fail"}]}}}
        outcome = backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)
        self.assertEqual(outcome["verdict"], "FAIL")
        self.assertFalse(outcome["ready"])
        self.assertEqual(outcome["verdict_reasons"][0]["code"], "native_evidence_incomplete")

    def test_recovered_terminal_missing_bank_finishes_without_correctness_credit(self):
        backend = worker.NativeBackend(self.config)
        spec = {"target": "lane", "benchmark_profile": {"baseline_id": "baseline"}}
        entry = {"id": "ll-never-started", "preset": "fixture", "spec": spec, "requested_checks": []}
        for state in ("done", "failed", "stopped"):
            with self.subTest(state=state):
                captured = {"response": {}, "artifacts": {
                    "spec.json": spec, "status.json": {"state": state, "after_exit": {"done": True}},
                    "summary.json": None, "dynamic-cases.json": None}}
                outcome = backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)
                self.assertTrue(outcome["ready"])
                self.assertNotEqual(outcome["verdict"], "PASS")
                captured["artifacts"]["status.json"]["after_exit"]["done"] = False
                self.assertFalse(backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)["ready"])

    def test_recovered_malformed_native_evidence_finishes_and_keeps_known_failure(self):
        backend = worker.NativeBackend(self.config)
        spec = {"target": "lane", "benchmark_profile": {"baseline_id": "baseline"}}
        entry = {"id": "ll-final-malformed", "preset": "fixture", "spec": spec, "requested_checks": []}
        captured = {"response": {"summary": {"running_window": [1]}}, "artifacts": {
            "spec.json": spec, "status.json": {"state": "failed", "after_exit": {"done": True}},
            "dynamic-cases.json": {"results": [{"status": "fail"}]}}}
        outcome = backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)
        self.assertTrue(outcome["ready"])
        self.assertEqual(outcome["verdict"], "FAIL")

    def test_persisted_native_failure_progress_reaches_running_commit_status_before_bank(self):
        backend = worker.NativeBackend(self.config)
        spec = {"target": "lane", "checks": ["exec.rtt", "wf.files.atomic_visibility"],
                "workflows": [], "load": [], "duration_s": 600,
                "benchmark_profile": {"baseline_id": "baseline"},
                "dynamic_cases": {"selection": "all"}}
        entry = {"id": "ll-progress-fixture", "preset": "load-0", "spec": spec,
                 "requested_checks": spec["checks"], "state": "submitted"}
        manifest = {"jobs": [entry], "selection": {"selected": spec["checks"]},
                    "native_plan": {"load_ids": ["load-" + str(i) for i in range(8)],
                                    "case_set_id": "fixture-bank", "case_set_sha256": "c" * 64,
                                    "case_count": 549}}
        run_path = Path(self.config["loadlab_root"]) / entry["id"]
        run_path.mkdir(parents=True)
        worker.save_json(run_path / "spec.json", spec)
        response = {"state": "running", "summary": {"partial": True, "running_window": [1, 2]}}
        snapshots = []
        # Plausible producer snapshots: no bank is published while families run.
        transitions = [
            ({"state": "running", "dynamic_progress": {"defined": 549, "observed": 185,
              "executed": 185, "oracle_pass": 182, "failed": 0, "unproven": 367}}, "INVALID", "pending", False),
            ({"state": "running", "dynamic_progress": {"defined": 549, "observed": 195,
              "executed": 195, "oracle_pass": 182, "failed": 10, "unproven": 357}}, "FAIL", "failure", False),
            # Finalization alone still cannot qualify an absent bank.
            ({"state": "done", "after_exit": {"done": True},
              "dynamic_progress": {"failed": 10}}, "FAIL", "failure", True),
        ]
        for status, expected, commit_state, ready in transitions:
            with self.subTest(state=status["state"], expected=expected):
                worker.save_json(run_path / "status.json", status)
                response["state"] = status["state"]
                with patch.object(backend, "call", return_value={"run": response}):
                    captured = backend.capture(Path(self.temporary.name) / "captures", entry)
                snapshots.append(entry["capture_sha256"])
                self.assertIsNone(captured["artifacts"]["dynamic-cases.json"])
                entry["outcome"] = backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)
                live, _, report = backend.report(self.request, manifest)
                job = {**self.request, "state": "running", "report": report}
                self.assertEqual(github.status_states(job, "benchmark"),
                                 {"test-live": commit_state, "benchmark": commit_state})
                self.assertEqual(report["status"], expected)
                self.assertEqual(report["correctness"]["status"], expected)
                self.assertEqual(entry["outcome"]["state"], status["state"])
                self.assertEqual(entry["outcome"]["ready"], ready)
                self.assertEqual(report["correctness"]["failed"], 0)  # No invented check IDs.
                self.assertEqual(report["correctness"]["passed"], 0)
                dynamic = report["correctness"]["dynamic"]
                self.assertEqual(dynamic["passed_case_loads"], 0)
                self.assertEqual(dynamic["failed_case_loads"], 0)
                self.assertEqual(dynamic["complete_loads"], 0)
                self.assertEqual(dynamic["unproven_case_loads"], 8 * 549)
                self.assertIsNone(report["performance"]["metric"])
                self.assertFalse(report["performance"]["eligible"])
                self.assertIsNone(entry["outcome"].get("cleanup"))
                if expected == "FAIL":
                    self.assertEqual(report["correctness"]["native_failure_observations"],
                                     [{"run_id": entry["id"], "failed": 10,
                                       "source": "status.json.dynamic_progress.failed"}])
                if not ready:
                    self.assertEqual(live["unfinished"], [entry["id"]])
        self.assertEqual(len(set(snapshots)), 3)
        # Later captures never rewrite the earlier persisted observation.
        first = worker.read_json(Path(self.temporary.name) / "captures" / "runs" / entry["id"] / (snapshots[0] + ".json"))
        self.assertEqual(first["artifacts"]["status.json"]["dynamic_progress"]["failed"], 0)
        job["state"] = "finished"
        self.assertEqual(github.status_states(job, "benchmark"),
                         {"test-live": "failure", "benchmark": "failure"})

    def test_native_progress_requires_positive_integer_and_survives_malformed_summary(self):
        backend = worker.NativeBackend(self.config)
        spec = {"target": "lane", "benchmark_profile": {"baseline_id": "baseline"}}
        entry = {"id": "ll-progress-malformed", "preset": "fixture", "spec": spec, "requested_checks": []}
        for progress in (None, [], "failed", {}, {"failed": 0}, {"failed": -1},
                         {"failed": True}, {"failed": "10"}, {"failed": 1.5}, {"failed": float("nan")},
                         {"failed": 10}):
            for window in ([1, 2], [1]):
                with self.subTest(progress=progress, window=window):
                    captured = {"response": {"summary": {"running_window": window}}, "artifacts": {
                        "spec.json": spec, "status.json": {"state": "running", "dynamic_progress": progress},
                        "dynamic-cases.json": None}}
                    outcome = backend.outcome(entry, captured, "sha256:" + "a" * 64, CANDIDATE)
                    positive = isinstance(progress, dict) and type(progress.get("failed")) is int and progress["failed"] > 0
                    self.assertEqual(outcome["verdict"], "FAIL" if positive else "INVALID")
                    self.assertEqual("native_failure_observation" in outcome, positive)
                    self.assertFalse(outcome["ready"])
                    self.assertEqual(outcome["state"], "running")

    def test_execute_reports_native_failure_during_sixty_five_exactly_once_submissions(self):
        owner = self

        class SubmittingBackend(OfflineBackend):
            def __init__(self, config, clock):
                super().__init__(config, clock)
                self.during_submission = []
                self.native_reads = 0

            def prepare(self):
                compiled, jobs, selection = super().prepare()
                for index in range(2, 57):
                    cid = "fixture.stable-" + str(index)
                    jobs.append({"preset": "correctness-" + str(index), "native": False,
                                 "spec": {"target": "lane", "checks": [cid], "workflows": [], "load": []}})
                    selection["selected"].append(cid)
                return compiled, jobs, selection

            def call(self, method, suffix, body=None):
                if method == "GET":
                    self.native_reads += 1
                    return {"run": {"state": "running", "summary": {"partial": True, "running_window": [1, 2]}}}
                if suffix == "/runs" and self.posts:
                    path = worker.job_path(self.config, worker.job_id(owner.request))
                    self.during_submission.append({
                        "submitted": len(self.posts), "report": worker.read_json(path / "report.json"),
                        "status": worker.read_json(path / "status.json"),
                        "live": worker.read_json(path / "live-report.json")})
                if suffix == "/runs":
                    self.clock.sleep(10.1)  # Model the real paced submission tail without wall-clock sleeps.
                return super().call(method, suffix, body)

            def capture(self, path, entry):
                if entry["id"] != "ll-offline-0":
                    return super().capture(path, entry)
                # Producer-shaped progress without a bank. Later recovery loses
                # the aggregate, so the coordinator must retain known failure.
                count = len(self.posts)
                failed = count >= 12
                status = {"state": "running", "dynamic_progress": {
                    "defined": 549, "observed": 195 if failed else 185,
                    "executed": 195 if failed else 185, "oracle_pass": 182,
                    "failed": 10 if failed else 0, "unproven": 357 if failed else 367}}
                if count == 65:
                    status = {"state": "done", "after_exit": {"done": True}}
                directory = Path(self.config["loadlab_root"]) / entry["id"]
                directory.mkdir(parents=True, exist_ok=True)
                worker.save_json(directory / "spec.json", entry["spec"])
                worker.save_json(directory / "status.json", status)
                return worker.NativeBackend.capture(self, path, entry)

            def outcome(self, entry, captured, expected_runtime, expected_sha):
                if entry["id"] == "ll-offline-0":
                    return worker.NativeBackend.outcome(self, entry, captured, expected_runtime, expected_sha)
                return super().outcome(entry, captured, expected_runtime, expected_sha)

        self.backend = SubmittingBackend(self.config, self.clock)
        self.submit()
        result = self.execute()
        self.assertEqual(len(self.backend.posts), 65)
        self.assertEqual(self.backend.native_reads, 65)  # One active-run read per submission, not a growing sweep.
        path = worker.job_path(self.config, worker.job_id(self.request))
        for index in range(65):
            receipt = worker.read_json(path / ("submission-" + str(index) + ".json"))
            self.assertEqual(receipt["id"], "ll-offline-" + str(index))
        manifest = self.manifest()
        self.assertEqual(len({entry["id"] for entry in manifest["jobs"]}), 65)
        first = self.backend.during_submission[0]
        failed = next(snapshot for snapshot in self.backend.during_submission
                      if snapshot["report"]["correctness"]["status"] == "FAIL")
        self.assertEqual((first["submitted"], failed["submitted"]), (1, 12))
        self.assertGreater(result["updated_at"] - failed["status"]["updated_at"], 500)
        self.assertEqual(first["report"]["status"], "INVALID")
        self.assertEqual(first["live"]["submission_errors"], [])
        self.assertEqual(len(first["live"]["unfinished"]), 65)
        self.assertEqual(failed["live"]["submission_errors"], [])
        self.assertEqual(failed["status"]["state"], "running")
        self.assertEqual(failed["report"]["correctness"]["status"], "FAIL")
        self.assertEqual(github.status_states({**self.request, "state": "running", "report": failed["report"]}, "benchmark"),
                         {"test-live": "failure", "benchmark": "failure"})
        self.assertEqual(failed["report"]["correctness"]["failed"], 0)
        self.assertEqual(failed["report"]["correctness"]["dynamic"]["complete_loads"], 0)
        self.assertIsNone(failed["report"]["performance"]["metric"])
        self.assertEqual(result["state"], "finished")
        self.assertEqual(result["report"]["correctness"]["status"], "FAIL")
        self.assertEqual(manifest["jobs"][0]["outcome"]["native_failure_observation"]["failed"], 10)
        self.assertTrue(manifest["jobs"][0]["outcome"]["ready"])

    def test_incomplete_reference_config_keeps_full_correctness_available(self):
        self.config["reference_run_ids"] = ["ll-reference-" + str(i) for i in range(3)]
        self.config_path.write_text(json.dumps(self.config))
        self.assertEqual(len(worker.load_config(self.config_path)["reference_run_ids"]), 3)
        self.submit()
        result = self.execute()
        self.assertEqual(len(self.backend.posts), 10)
        self.assertTrue(all(route == "/runs" for route, _ in self.backend.posts))
        self.assertEqual(result["report"]["correctness"]["status"], "PASS")
        self.assertIn("reference_unavailable", result["report"]["blockers"])
        self.assertIsNone(result["report"]["performance"]["metric"])


if __name__ == "__main__":
    unittest.main()

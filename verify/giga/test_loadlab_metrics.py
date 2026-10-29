"""Offline evidence semantics; includes a loopback HTTP smoke of the real Ctx.req -> Tap path."""
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import core
import loadlab_engine as eng
import loadlab_metrics as metrics


def request(end=105.0, op="exec", code=200, wall=10.0, attempt=8.0):
    return (end, op, code, wall, attempt)


def spec(**changes):
    return {"target": "twin", "duration_s": 10, "warmup_s": 0, "reps": 3,
            "workflows": ["W1"], "checks": [], "load": [], **changes}


class RequestEvidenceTests(unittest.TestCase):
    def test_completion_window_includes_warmup_overlap_but_excludes_exact_end_and_drain(self):
        tap = eng.Tap()
        client = SimpleNamespace(req=Mock(return_value=(200, {}, 3.0)))
        tap.wrap(client, "load")
        # Started before running, completed at its start; completed at its end; drained after end.
        with patch.object(eng.time, "time", side_effect=[99.0, 100.0, 108.0, 110.0, 109.0, 111.0]), \
             patch.object(eng.time, "perf_counter", side_effect=[1.0, 2.0, 3.0, 5.0, 6.0, 8.0]):
            for _ in range(3):
                client.req("POST", "/v1/sandboxes/sbx/exec")
        evidence = metrics.request_evidence(tap.scopes["load"]["logical"], 100.0, 110.0)
        self.assertEqual(evidence["n"], 1)
        self.assertEqual(evidence["response_2xx_per_s"], .1)
        self.assertEqual(evidence["latency"]["all"]["wall_ms"]["max_ms"], 1000)
        self.assertEqual(len(tap.window(100, 110, "load")), evidence["n"])

    def test_every_final_outcome_is_counted_without_hiding_failure_latency(self):
        rows = [request(code=code, wall=i + 1) for i, code in enumerate((200, 404, 429, 503, 500, 0, 302))]
        evidence = metrics.request_evidence(rows, 100, 110)
        self.assertEqual(evidence["outcomes"], dict.fromkeys(("2xx", "other4xx", "429", "503", "other5xx", "transport", "other"), 1))
        self.assertEqual(evidence["n"], 7)
        self.assertEqual(evidence["completed_per_s"], .7)
        self.assertEqual(evidence["response_2xx_per_s"], .1)
        lat = evidence["by_operation"]["exec"]["latency"]
        self.assertEqual(lat["all"]["wall_ms"]["n"], 7)
        self.assertEqual(lat["success"]["wall_ms"]["n"], 1)
        self.assertEqual(lat["failed"]["wall_ms"]["n"], 6)
        self.assertEqual(lat["failed"]["wall_ms"]["max_ms"], 7)
        self.assertIsNone(evidence["correctness_goodput_per_s"])

    def test_error_only_zero_and_healthy_are_distinct_not_zero_green(self):
        errors = metrics.request_evidence([request(code=503)], 100, 110)
        empty = metrics.request_evidence([], 100, 110)
        healthy = metrics.request_evidence([request()], 100, 110)
        self.assertEqual(errors["availability"], "observed")
        self.assertEqual(errors["response_2xx_per_s"], 0)
        self.assertEqual(errors["latency"]["success"]["wall_ms"]["availability"], "unavailable")
        self.assertIsNone(errors["latency"]["success"]["wall_ms"]["p99_ms"])
        self.assertEqual(empty["availability"], "no_observations")
        self.assertIsNone(empty["response_2xx_per_s"])
        self.assertEqual(healthy["response_2xx_per_s"], .1)
        unknown = metrics.request_evidence([request()], None, None)
        self.assertEqual(unknown["availability"], "unavailable")
        self.assertIsNone(unknown["completed_per_s"])

    def test_sparse_tail_estimates_remain_visible_but_qualified(self):
        sparse = metrics.distribution([17])
        self.assertEqual(sparse["p99_ms"], 17)
        self.assertEqual(sparse["n"], 1)
        self.assertEqual(sparse["tail_qualification"], {"p95": "sparse", "p99": "sparse"})
        self.assertEqual(metrics.distribution(range(20))["tail_qualification"], {"p95": "supported", "p99": "sparse"})
        self.assertEqual(metrics.distribution(range(100))["tail_qualification"]["p99"], "supported")
        self.assertEqual(metrics.distribution([])["tail_qualification"]["p99"], "unavailable")
        self.assertEqual(metrics.distribution([True, -1, float("nan"), float("inf")])["n"], 0)

    def test_percentiles_pool_observations_not_window_percentile_averages(self):
        rows = [request(end=101, wall=1)] * 99 + [request(end=109, wall=10000)]
        evidence = metrics.request_evidence(rows, 100, 110)
        pooled = evidence["latency"]["success"]["wall_ms"]
        self.assertEqual(pooled["n"], 100)
        self.assertEqual(pooled["p99_ms"], 100.99)
        self.assertNotEqual(pooled["p99_ms"], (1 + 10000) / 2)
        self.assertEqual(pooled["max_ms"], 10000)

    def test_wall_last_attempt_and_residual_client_wait_are_distinct(self):
        evidence = metrics.request_evidence([request(wall=5000, attempt=20)], 100, 110)
        lat = evidence["latency"]["all"]
        self.assertEqual([lat[k]["p50_ms"] for k in ("wall_ms", "last_attempt_ms", "client_wait_ms")], [5000, 20, 4980])
        tap = eng.Tap()
        client = tap.wrap(SimpleNamespace(req=Mock(return_value=(200, {}))), "load")
        with patch.object(eng.time, "time", side_effect=[104.0, 105.0]):
            client.req("GET", "/v1/sandboxes")
        lat = metrics.request_evidence(tap.scopes["load"]["logical"], 100, 110)["latency"]["all"]
        self.assertEqual(lat["wall_ms"]["n"], 1)
        self.assertIsNone(lat["last_attempt_ms"]["p50_ms"])
        self.assertEqual(lat["client_wait_ms"]["n"], 0)

    def test_inconsistent_attempt_cannot_mint_zero_wait_or_supported_tail(self):
        for wall, attempt in ((10, 20), (None, 20), (10, None), (float("nan"), 20),
                              (10, float("inf")), (-1, 20), (10, True)):
            with self.subTest(wall=wall, attempt=attempt):
                rows = [request(code=503, wall=wall, attempt=attempt)]
                evidence = metrics.request_evidence(rows, 100, 110)
                self.assertEqual(evidence["outcomes"]["503"], 1)
                for cohort in ("all", "failed"):
                    residual = evidence["latency"][cohort]["client_wait_ms"]
                    self.assertEqual(residual["n"], 0)
                    self.assertIsNone(residual["p95_ms"])
                    self.assertEqual(residual["availability"], "unavailable")
        valid = [request(wall=30, attempt=10)] * 19
        inconsistent = request(code=503, wall=10, attempt=20)
        evidence = metrics.request_evidence(valid + [inconsistent], 100, 110)
        residual = evidence["latency"]["all"]["client_wait_ms"]
        self.assertEqual(residual, metrics.distribution([20] * 19))
        self.assertEqual(residual["tail_qualification"]["p95"], "sparse")
        failed = evidence["latency"]["failed"]
        self.assertEqual(failed["wall_ms"]["p95_ms"], 10)
        self.assertEqual(failed["last_attempt_ms"]["p95_ms"], 20)
        zero = metrics.request_evidence([request(wall=20, attempt=20)], 100, 110)
        self.assertEqual(zero["latency"]["all"]["client_wait_ms"], metrics.distribution([0]))

    def test_mixed_outcomes_keep_independent_valid_timing_denominators(self):
        rows = [
            request(code=200, wall=10, attempt=2),
            request(code=201, wall=None, attempt=3),
            request(code=429, wall=20, attempt=None),
            request(code=503, wall=15, attempt=30),
            request(code=0, wall=float("nan"), attempt=1),
            request(code=500, wall=True, attempt=False),
            request(code=204, wall=0, attempt=0),
            request(code=404, wall=-1, attempt=0),
            request(code=200, wall=float("inf"), attempt=0),
            request(code=200, wall=-0.0, attempt=0.0),
        ]
        evidence = metrics.request_evidence(rows, 100, 110)
        self.assertEqual(evidence["n"], 10)
        self.assertEqual(evidence["outcomes"], {
            "2xx": 5, "other4xx": 1, "429": 1, "503": 1,
            "other5xx": 1, "transport": 1, "other": 0,
        })
        latency = evidence["latency"]
        for cohort, expected_counts, expected_p95 in (
            ("all", (5, 8, 3), (19, 20.55, 7.2)),
            ("success", (3, 5, 3), (9, 2.8, 7.2)),
            ("failed", (2, 3, 0), (19.75, 27.1, None)),
        ):
            with self.subTest(cohort=cohort):
                distributions = [latency[cohort][key] for key in
                                 ("wall_ms", "last_attempt_ms", "client_wait_ms")]
                self.assertEqual(tuple(d["n"] for d in distributions), expected_counts)
                self.assertEqual(tuple(d["p95_ms"] for d in distributions), expected_p95)
        self.assertEqual(latency["failed"]["client_wait_ms"]["availability"], "unavailable")
        self.assertIsNone(evidence["correctness_goodput_per_s"])

    def test_real_socket_records_final_statuses_and_never_claims_correctness(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                code = {"/ok": 200, "/refused": 429, "/unavailable": 503, "/bad": 500}[self.path]
                payload = json.dumps({"wrong_payload": True}).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            tap = eng.Tap()
            client = tap.wrap(core.Ctx(core.Target("loopback", f"http://127.0.0.1:{server.server_port}", "fixture-only"), "fixture"), "load")
            for path in ("/ok", "/refused", "/unavailable", "/bad"):
                client.req("GET", path, retry_429=False, retry_503=False)
            evidence = metrics.request_evidence(tap.scopes["load"]["logical"], 1, 10**12)
            self.assertEqual(evidence["n"], 4)
            self.assertEqual([evidence["outcomes"][key] for key in ("2xx", "429", "503", "other5xx")], [1, 1, 1, 1])
            self.assertEqual(evidence["latency"]["all"]["last_attempt_ms"]["n"], 4)
            self.assertIsNone(evidence["correctness_goodput_per_s"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


class WorkflowAndFileEvidenceTests(unittest.TestCase):
    def test_continuity_diagnostics_cannot_publish_raw_errors_or_untyped_payloads(self):
        private = "private-preview-capability-do-not-publish"
        cont = {"duration_s": 10, "max_gap_ms": 2200, "max_gap_at": private,
                "n": 3, "http_errors": 1, "ws_max_gap_ms": False,
                "ws_max_gap_at": private, "ws_max_gap_socket": private,
                "lat": {"n": 3, "p50": 5, "p99": 2200, "max": private, "body": private},
                "ws_samples": {"0": 3, "1": True, "2": 3.2, "3": 2, private: 1},
                "codes": [0, True, -1, private, 429, 503, 600],
                "errors": [private], "wrong": [private], "url": private}
        result = metrics.workflow_evidence(
            spec(workflows=["W6"]), {"W6": [{"status": "pass", "t": [100, 110], "cont": cont}]},
            {"W6": ["✗"]}, {"W6": "continuous"}, 100, 110)["W6"]
        public = result["repetitions"][0]["continuity"]
        self.assertNotIn(private, json.dumps(result))
        self.assertEqual(public["max_gap_ms"], 2200)
        self.assertNotIn("max_gap_at", public)
        self.assertNotIn("ws_max_gap_ms", public)
        self.assertEqual(public["latency_ms"], {"n": 3, "p50": 5, "p99": 2200})
        self.assertEqual(public["ws_samples"], {"0": 3, "3": 2})
        self.assertEqual(public["failure_statuses"], [0, 429, 503])
        self.assertEqual(result["grade_counts"], {"✗": 1})
        self.assertIsNone(result["correctness_goodput_per_s"])

    def test_fail_skip_missing_and_unproven_reps_cannot_be_goodput(self):
        reps = [{"status": "pass", "steps": {"create": 10}, "t": [101, 102]},
                {"status": "fail", "steps": {"create": 90}, "t": [102, 103]},
                {"status": "skip", "steps": {}, "t": [103, 104]}]
        result = metrics.workflow_evidence(spec(reps=4), {"W1": reps}, {"W1": ["?", "✗", "—"]}, {"W1": "episodic"}, 100, 110)["W1"]
        self.assertEqual(result["observed_repetitions"], 3)
        self.assertEqual(result["missing_repetitions"], 1)
        self.assertEqual(result["outcomes"], {"pass": 1, "fail": 1, "skip": 1, "error": 0, "unknown": 0})
        self.assertEqual(result["steps"]["create"]["all"]["n"], 2)
        self.assertEqual(result["steps"]["create"]["failed"]["p99_ms"], 90)
        self.assertEqual(result["steps"]["create"]["success"]["n"], 1)
        self.assertIsNone(result["correctness_goodput_per_s"])
        self.assertEqual(result["repetitions"][0]["grade"], "?")
        empty = metrics.workflow_evidence(spec(), {}, {}, {"W1": "episodic"}, 100, 110)["W1"]
        self.assertEqual(empty["missing_repetitions"], 3)
        self.assertEqual(empty["steps"], {})

    def test_timing_cohorts_keep_setup_drain_unknown_and_late_actual_steps_out_of_stress(self):
        reps = [
            {"status": "pass", "steps": {"exec": 100}, "t": [98, 99]},
            {"status": "pass", "steps": {"exec": 0}, "t": [101, 102]},
            {"status": "fail", "steps": {"exec": 90}, "t": [103, 104]},
            {"status": "pass", "steps": {"exec": 1000}, "t": [99, 101]},
            {"status": "pass", "steps": {"exec": 9000}, "t": [109, 111]},
            {"status": "fail", "steps": {"exec": 12000}, "t": [111, 112]},
            {"status": "error", "steps": {"exec": 20000}},
            {"status": "pass", "steps": {"exec": 30000}, "t": [109.899, 109.999],
             "actual_completed_at": 110.005},
            {"status": "pass", "steps": {"exec": 40000}, "t": [105, 106],
             "actual_completed_at": 108},
        ]
        grades = ["✓", "~", "✗", "✓", "✓", "✗", "?", "✓", "✓"]
        workflow = metrics.workflow_evidence(
            spec(reps=9), {"W1": reps}, {"W1": grades}, {"W1": "episodic"}, 100, 110)["W1"]
        cohorts = workflow["timing_cohorts"]
        self.assertEqual({key: value["observed_repetitions"] for key, value in cohorts.items()},
                         {"before_window": 1, "in_window": 2, "crosses_window": 3,
                          "after_window": 1, "brackets_window": 0, "unavailable": 2})
        self.assertEqual(cohorts["in_window"]["steps"]["exec"]["all"]["p50_ms"], 45)
        self.assertEqual(cohorts["in_window"]["steps"]["exec"]["success"]["p50_ms"], 0)
        self.assertEqual(cohorts["in_window"]["steps"]["exec"]["failed"]["p50_ms"], 90)
        self.assertEqual(cohorts["in_window"]["outcomes"],
                         {"pass": 1, "fail": 1, "skip": 0, "error": 0, "unknown": 0})
        self.assertEqual(cohorts["in_window"]["grade_counts"], {"~": 1, "✗": 1})
        self.assertEqual(cohorts["crosses_window"]["steps"]["exec"]["all"]["max_ms"], 30000)
        self.assertEqual(cohorts["after_window"]["outcomes"]["fail"], 1)
        self.assertEqual(cohorts["unavailable"]["outcomes"]["error"], 1)
        self.assertEqual(workflow["steps"]["exec"]["all"]["max_ms"], 40000)
        self.assertEqual(workflow["outcomes"]["fail"], 2)
        self.assertEqual(workflow["repetitions"][-2]["actual_completed_at"], 110.005)

    def test_unknown_window_does_not_turn_measured_workflow_zero_into_stress_evidence(self):
        reps = [{"status": "pass", "steps": {"exec": 0}, "t": [101, 102]}]
        workflow = metrics.workflow_evidence(
            spec(), {"W1": reps}, {"W1": ["✓"]}, {"W1": "episodic"}, None, None)["W1"]
        self.assertEqual(workflow["timing_cohorts"]["unavailable"]["steps"]["exec"]["all"]["p50_ms"], 0)
        self.assertEqual(workflow["timing_cohorts"]["in_window"]["observed_repetitions"], 0)
        self.assertEqual(workflow["timing_cohorts"]["in_window"]["steps"], {})
        self.assertEqual(workflow["steps"]["exec"]["all"]["p50_ms"], 0)

    def test_dormant_window_statistics_require_real_stop_and_post_load_resume_bounds(self):
        reps = [
            {"status": "pass", "steps": {"resume": 20}, "t": [90, 111],
             "observation_scope": "dormant_window", "resume_started_at": 110, "actual_completed_at": 111},
            {"status": "pass", "steps": {"resume": 40}, "t": [95, 113],
             "observation_scope": "dormant_window", "resume_started_at": 112, "actual_completed_at": 113},
            {"status": "pass", "steps": {"resume": 10000}, "t": [90, 112],
             "observation_scope": "dormant_window", "resume_started_at": 109, "actual_completed_at": 112},
            {"status": "error", "steps": {"resume": 20000}, "t": [90, 114]},
        ]
        workflow = metrics.workflow_evidence(
            spec(workflows=["W16"], reps=4), {"W16": reps}, {"W16": ["✓", "~", "?", "?"]},
            {"W16": "window"}, 100, 110)["W16"]
        cohorts = workflow["timing_cohorts"]
        self.assertEqual(cohorts["brackets_window"]["observed_repetitions"], 2)
        self.assertEqual(cohorts["brackets_window"]["steps"]["resume"]["all"]["p50_ms"], 30)
        self.assertEqual(cohorts["crosses_window"]["observed_repetitions"], 2)
        self.assertEqual(cohorts["crosses_window"]["outcomes"]["error"], 1)
        self.assertEqual(cohorts["in_window"]["observed_repetitions"], 0)
        self.assertEqual(workflow["steps"]["resume"]["all"]["p50_ms"], 5020)
        self.assertTrue(metrics.dormant_window_encloses(workflow["repetitions"][0], [100, 110]))
        self.assertFalse(metrics.dormant_window_encloses(workflow["repetitions"][2], [100, 110]))
        episodic = metrics.workflow_evidence(
            spec(reps=4), {"W1": reps}, {"W1": ["✓", "~", "?", "?"]},
            {"W1": "episodic"}, 100, 110)["W1"]
        self.assertEqual(episodic["timing_cohorts"]["brackets_window"]["observed_repetitions"], 0)
        self.assertEqual(episodic["timing_cohorts"]["crosses_window"]["observed_repetitions"], 4)

    def test_post_load_idle_cycle_keeps_known_timing_without_stress_bracket_credit(self):
        reps = [
            {"status": "pass", "steps": {"resume": 20}, "t": [101, 102],
             "observation_scope": "dormant_window", "resume_started_at": 101.5, "actual_completed_at": 102},
            {"status": "pass", "steps": {"resume": 40}, "t": [103, 104],
             "observation_scope": "dormant_window", "resume_started_at": 103.5, "actual_completed_at": 104},
        ]
        workflow = metrics.workflow_evidence(
            spec(workflows=["W16"], reps=2), {"W16": reps}, {"W16": ["✓", "~"]},
            {"W16": "window"}, 100, 110)["W16"]
        self.assertEqual(workflow["timing_cohorts"]["in_window"]["observed_repetitions"], 2)
        self.assertEqual(workflow["timing_cohorts"]["in_window"]["steps"]["resume"]["all"]["p50_ms"], 30)
        self.assertEqual(workflow["timing_cohorts"]["brackets_window"]["observed_repetitions"], 0)
        self.assertFalse(metrics.dormant_window_encloses(workflow["repetitions"][0], [100, 110]))

    def test_failed_checkpoint_cannot_turn_fixture_bytes_into_verified_coverage(self):
        check = {"observations": [{"status": "fail", "t": [100, 120],
                                   "metrics": {"verified_checkpoints": 0, "verified_logical_bytes": 0,
                                               "fixture_bytes": 1000000, "verification_failures": 1, "byte_mismatches": 1}}]}
        result = metrics.file_evidence({"wf.files.probe": check})
        self.assertEqual(result["totals"]["verified_checkpoints"], 0)
        self.assertEqual(result["totals"]["verified_logical_bytes"], 0)
        self.assertEqual(result["totals"]["verification_failures"], 1)
        self.assertEqual(result["verified_logical_bytes_per_s"], 0)
        self.assertEqual(result["by_check"]["wf.files.probe"]["outcomes"], {"fail": 1})

    def test_prior_verified_checkpoints_survive_later_failure_without_counting_failure(self):
        records = [{"status": "pass", "t": [100, 105], "metrics": {"verified_checkpoints": 2, "verified_logical_bytes": 200}},
                   {"status": "fail", "t": [105, 120], "metrics": {"verified_checkpoints": 1, "verified_logical_bytes": 100, "verification_failures": 1}}]
        result = metrics.file_evidence({"wf.files.probe": {"observations": records}})
        self.assertEqual(result["totals"]["verified_checkpoints"], 3)
        self.assertEqual(result["totals"]["verified_logical_bytes"], 300)
        self.assertEqual(result["verified_checkpoints_per_s"], .15)
        self.assertEqual(result["denominator_s"], 20)
        self.assertEqual(result["window"], [100, 120])
        # A legacy result/status has no measured byte/checkpoint evidence.
        legacy = metrics.file_evidence({"wf.files.probe": {"pass": 10, "metrics": {"fixture_bytes": 200}}})
        self.assertEqual(legacy["availability"], "unavailable")
        self.assertEqual(legacy["totals"], {})
        self.assertIsNone(legacy["verified_checkpoints_per_s"])

    def test_missing_file_timestamps_forbid_a_rate_not_the_recorded_totals(self):
        result = metrics.file_evidence({"files": {"observations": [{"status": "pass", "metrics": {"verified_checkpoints": 3}}]}})
        self.assertEqual(result["totals"]["verified_checkpoints"], 3)
        self.assertIsNone(result["verified_checkpoints_per_s"])
        self.assertIsNone(result["window"])


class RunnerIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = patch.object(eng, "ROOT", self.tmp.name)
        self.root.start()
        self.run = eng.Run(spec(workflows=[], checks=["files.probe"]), "ll-metrics")

    def tearDown(self):
        self.run.rd.close()
        self.root.stop()
        self.tmp.cleanup()

    def test_live_point_preserves_half_open_windows_sources_and_failed_outcomes(self):
        # Completion order is not timestamp order: a clock correction or a
        # delayed lock acquisition must not truncate the selected cohort.
        self.run.tap.events = [
            (109.8, "load", "exec", 200, 30.08),
            (99.99, "load", "exec", 200, 99999),
            (100, "load", "exec", 200, 10.04),
            (109, "load", "exec", 200, 20.06),
            (110, "load", "exec", 200, 99999),
            (109.4, "load", "exec", 429, 9000),
            (109.5, "load", "get", 503, 8000),
            (109.6, "load", "get", 500, 7000),
            (109.7, "load", "get", 0, 6000),
            (109.2, "victim", "exec", 200, 99999),
            (109.3, "case", "create", 200, 99999),
            (101, "load", "get", 200, 5),
        ]
        point = self.run._point(110, None)
        self.assertEqual(point["load"], {
            "ops_s": 6, "by_op": {"exec": 3, "get": 3},
            "p50_ms": {"exec": 20.1, "get": 5},
            "p99_ms": {"exec": 29.9, "get": 5},
            "shed_s": {"429": 1, "503": 1}, "err_s": 2,
        })
        self.assertEqual(point["cp"]["req_s"], 8)
        self.run.tap.events = [(109.5, "load", "exec", 500, 9000)]
        error_only = self.run._point(110, None)["load"]
        self.assertEqual(error_only["ops_s"], 1)
        self.assertEqual(error_only["err_s"], 1)
        self.assertEqual(error_only["p50_ms"], {})
        self.assertEqual(error_only["p99_ms"], {})

    def test_live_point_counters_and_tails_share_the_same_completion_snapshot(self):
        self.run.tap.events = [(109.1, "load", "read", 200, 10)]
        client = self.run.tap.wrap(SimpleNamespace(req=Mock(return_value=(200, {}, 0))), "load")
        snapshot = self.run.tap.window
        completed = False

        def capture_then_complete(*args, **kwargs):
            nonlocal completed
            rows = snapshot(*args, **kwargs)
            if not completed:
                completed = True
                with patch.object(eng.time, "time", return_value=109.5):
                    client.req("GET", "/late-completion")
            return rows

        with patch.object(self.run.tap, "window", side_effect=capture_then_complete):
            point = self.run._point(110, None)
        self.assertEqual(point["load"]["ops_s"], 1)
        self.assertEqual(point["load"]["p50_ms"], {"read": 10})
        self.assertEqual(point["load"]["p99_ms"], {"read": 10})
        self.assertEqual(point["cp"]["req_s"], 1)
        # The later completion is retained for later observations, not lost.
        self.assertEqual(len(self.run.tap.window(109, 110)), 2)

    def test_run_evidence_passes_live_attempts_separately_from_logical_completions(self):
        self.run.t_run0, self.run.t_run1 = 100, 110
        self.run.tap.wrap(core.Ctx(core.Target("fixture", "http://unused.invalid", "unused"), "fixture"), "load")
        records = self.run.tap.scopes["load"]
        records["logical"].append((111, "read", 200, 2000, 1, True))
        records["attempts"].append(
            {"kind": "attempt", "attempt": 1, "start": 104, "end": 105,
             "code": 503, "elapsed_ms": 1000, "retry": True, "op": "read", "call_id": 1})
        records["waits"].append(
            {"kind": "wait", "attempt": 1, "start": 105, "end": 111,
             "code": 503, "elapsed_ms": 6000, "requested_ms": 1500, "op": "read", "call_id": 1})
        ev = self.run._evidence({}, {}, {})["requests"]
        self.assertEqual(ev["n"], 0)
        self.assertEqual(ev["attempts"]["n"], 1)
        self.assertEqual(ev["attempts"]["outcomes"]["503"], 1)
        self.assertEqual(ev["retries"]["decisions_n"], 1)
        self.assertEqual(ev["retries"]["waits"]["overlap_actual_ms"], 5000)
        self.assertEqual(ev["retries"]["waits"]["completed_n"], 0)

    def test_run_without_observer_evidence_does_not_claim_zero_attempts(self):
        self.run.t_run0, self.run.t_run1 = 100, 110
        ev = self.run._evidence({}, {}, {})["requests"]
        self.assertEqual(ev["attempts"]["availability"], "unavailable")
        self.assertIsNone(ev["attempts"]["n"])
        self.assertIsNone(ev["retries"]["waits"]["completed_n"])
        self.assertEqual(self.run._evidence({}, {}, {})["request_scopes"], {})

    def test_scope_observer_availability_cannot_leak_from_load_to_unsupported_case(self):
        self.run.t_run0, self.run.t_run1 = 1, 10**12
        self.run.tap.wrap(core.Ctx(core.Target("fixture", "http://unused.invalid", "unused"), "fixture"), "load")
        case = self.run.tap.wrap(SimpleNamespace(req=Mock(return_value=(503, {}, 1))), "case")
        case.req("GET", "/case-refused")
        evidence = self.run._evidence({}, {}, {})
        self.assertEqual(set(evidence["request_scopes"]), {"load", "case"})
        load, case = evidence["requests"], evidence["request_scopes"]["case"]
        self.assertEqual(load["n"], 0)
        self.assertEqual(load["attempts"]["availability"], "no_observations")
        self.assertEqual(load["attempts"]["n"], 0)
        self.assertEqual(load["retries"]["decisions_n"], 0)
        self.assertEqual(case["n"], 1)
        self.assertEqual(case["outcomes"]["503"], 1)
        self.assertEqual(case["attempts"]["availability"], "unavailable")
        self.assertIsNone(case["attempts"]["n"])
        self.assertIsNone(case["retries"]["decisions_n"])
        self.assertIsNone(case["retries"]["waits"]["completed_n"])
        self.assertEqual(case["attempts"]["coverage"]["contexts_without_observer_n"], 1)
        self.assertEqual(case["attempts"]["coverage"]["availability"], "unavailable")

    def test_mixed_context_support_is_partial_even_without_unsupported_completions(self):
        self.run.t_run0, self.run.t_run1 = 100, 110
        self.run.tap.wrap(core.Ctx(core.Target("fixture", "http://unused.invalid", "unused"), "fixture"), "case")
        self.run.tap.wrap(SimpleNamespace(req=Mock()), "case")
        scoped = self.run._evidence({}, {}, {})["request_scopes"]["case"]
        self.assertEqual(scoped["n"], 0)
        self.assertEqual(scoped["attempts"]["availability"], "partial")
        self.assertEqual(scoped["attempts"]["coverage"]["contexts_with_observer_n"], 1)
        self.assertEqual(scoped["attempts"]["coverage"]["contexts_without_observer_n"], 1)
        self.assertEqual(scoped["attempts"]["coverage"]["logical_calls_without_observer_n"], 0)
        self.assertEqual(scoped["retries"]["decisions_n"], 0)
        self.assertIn("untapped traffic", scoped["retries"]["scope"])

    def test_missing_scope_registry_is_unavailable_not_a_historical_backfill(self):
        evidence = metrics.build_evidence(spec(workflows=[]), None, {}, {}, {}, {}, 100, 110)
        self.assertIsNone(evidence["request_scopes"])


    def test_instrument_fingerprint_includes_metrics_module_not_regressions(self):
        folder = Path(self.tmp.name)
        (folder / "loadlab_engine.py").write_text("engine")
        module = folder / "loadlab_metrics.py"
        module.write_text("metrics v1")
        test = folder / "test_loadlab_metrics.py"
        test.write_text("test v1")
        policy = folder / "deploy" / "loadlab_nightly.py"
        policy.parent.mkdir()
        with patch.object(eng, "__file__", str(folder / "loadlab_engine.py")):
            self.assertIsNone(eng.instrument_fingerprint())
            policy.write_text("correctness policy v1")
            initial = eng.instrument_fingerprint()
            test.write_text("test v2")
            self.assertEqual(eng.instrument_fingerprint(), initial)
            module.write_text("metrics v2")
            self.assertNotEqual(eng.instrument_fingerprint(), initial)
            current = eng.instrument_fingerprint()
            policy.write_text("correctness policy v2")
            self.assertNotEqual(eng.instrument_fingerprint(), current)



if __name__ == "__main__":
    unittest.main()

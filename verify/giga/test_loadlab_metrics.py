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
        evidence = metrics.request_evidence(tap.load_all, 100.0, 110.0)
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
        self.assertIn("not isolated backoff", evidence["timing_scope"])
        tap = eng.Tap()
        client = tap.wrap(SimpleNamespace(req=Mock(return_value=(200, {}))), "load")
        with patch.object(eng.time, "time", side_effect=[104.0, 105.0]):
            client.req("GET", "/v1/sandboxes")
        lat = metrics.request_evidence(tap.load_all, 100, 110)["latency"]["all"]
        self.assertEqual(lat["wall_ms"]["n"], 1)
        self.assertIsNone(lat["last_attempt_ms"]["p50_ms"])
        self.assertEqual(lat["client_wait_ms"]["n"], 0)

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
            evidence = metrics.request_evidence(tap.load_all, 1, 10**12)
            self.assertEqual(evidence["n"], 4)
            self.assertEqual([evidence["outcomes"][key] for key in ("2xx", "429", "503", "other5xx")], [1, 1, 1, 1])
            self.assertEqual(evidence["latency"]["all"]["last_attempt_ms"]["n"], 4)
            self.assertIsNone(evidence["correctness_goodput_per_s"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


class WorkflowAndFileEvidenceTests(unittest.TestCase):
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

    def test_check_worker_preserves_actual_metrics_and_exact_observation_window(self):
        result = {"status": "fail", "detail": "wrong bytes", "wall_ms": 4000,
                  "metrics": {"verified_checkpoints": 2, "verified_logical_bytes": 128, "verification_failures": 1}}

        def completed(*_args):
            self.run.stop.set()
            return result

        with patch.dict(core.REGISTRY, {"files.probe": object()}), \
             patch.object(core, "run_check", side_effect=completed), \
             patch.object(eng.time, "time", side_effect=[101.0, 101.125, 105.375, 105.5, 105.5]):
            self.run._checks_loop(SimpleNamespace(t=None), 110)
        record = self.run.checks["files.probe"]["observations"][0]
        self.assertEqual(record["metrics"], result["metrics"])
        self.assertEqual(record["t"], [101.125, 105.375])
        self.assertEqual(self.run.checks["files.probe"]["fail"], 1)


    def test_run_evidence_passes_live_attempts_separately_from_logical_completions(self):
        self.run.t_run0, self.run.t_run1 = 100, 110
        self.run.tap.attempt_observation_enabled = True
        self.run.tap.load_all.append((111, "read", 200, 2000, 1, True))
        self.run.tap.load_attempts.append(
            {"kind": "attempt", "attempt": 1, "start": 104, "end": 105,
             "code": 503, "elapsed_ms": 1000, "retry": True, "op": "read", "call_id": 1})
        self.run.tap.load_waits.append(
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

    def test_instrument_fingerprint_includes_metrics_module_not_regressions(self):
        folder = Path(self.tmp.name)
        (folder / "loadlab_engine.py").write_text("engine")
        module = folder / "loadlab_metrics.py"
        module.write_text("metrics v1")
        test = folder / "test_loadlab_metrics.py"
        test.write_text("test v1")
        with patch.object(eng, "__file__", str(folder / "loadlab_engine.py")):
            initial = eng.instrument_fingerprint()
            test.write_text("test v2")
            self.assertEqual(eng.instrument_fingerprint(), initial)
            module.write_text("metrics v2")
            self.assertNotEqual(eng.instrument_fingerprint(), initial)

    def test_mix_retains_actual_offered_cohorts_without_relabeling_as_running_window(self):
        import loadmix
        summary = {"offered_n": 9, "sent_n": 7, "admitted_n": 5, "completed_n": 4,
                   "completed_in_window_n": 3, "harness_n": 2, "offered_span_s": 6,
                   "offered_per_s": 12, "achieved_offered_per_s": 1.5,
                   "ops": {"exec": {"n": 4, "latency": {"p50": 10, "p99": 90}}}}
        gen = eng.MixGen(SimpleNamespace(run_id="fixture"), [], 1, 10, "twin", self.run.rd)
        with patch.object(loadmix, "run_mix", return_value=(summary, [], [])), patch.object(eng.lk, "save_rows"):
            gen._run()
        for key in ("offered_n", "sent_n", "admitted_n", "completed_n", "completed_in_window_n", "harness_n", "offered_span_s", "offered_per_s"):
            self.assertEqual(gen.summary[key], summary[key])
        self.assertEqual(gen.summary["ops"]["exec"]["p99"], 90)
        self.assertEqual(gen.summary["ops"]["exec"]["latency"]["p99"], 90)
        configured = [{"gen": "mix", "rate_x": 1}, {"gen": "C1", "intensity": .5, "level": "small"}]
        evidence = metrics.generator_evidence(spec(load=configured),
                                              {"mix": {"status": "started", "summary": gen.summary},
                                               "C1": {"status": "started", "rounds": 3, "ops": 40, "errors": 1}})
        self.assertEqual(evidence["configured"], configured)
        recorded = evidence["recorded"]
        self.assertEqual(recorded["mix"]["offered_per_s"], 12)
        self.assertEqual(recorded["mix"]["achieved_offered_per_s"], 1.5)
        self.assertEqual(recorded["mix"]["completed_in_window_n"], 3)
        self.assertEqual(recorded["C1"]["operations"], 40)
        self.assertEqual(recorded["C1"]["rounds"], 3)
        self.assertIsNone(recorded["C1"]["offered_per_s"])
        self.assertIsNone(recorded["C1"]["achieved_offered_per_s"])
        self.assertIsNone(recorded["C1"]["offered_span_s"])


if __name__ == "__main__":
    unittest.main()

"""Offline recovery oracles: post-load evidence must never dilute stress failures."""
import copy
import json
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import Mock, patch

import checks_continuity as cc
import core
import loadlab_engine as eng
import loadlab_metrics as metrics


def spec(**changes):
    return {"target": "lane", "duration_s": 30, "warmup_s": 0, "wait_s": 0, "reps": 3,
            "label": "offline-recovery", "load": [], "workflows": ["W1"],
            "checks": ["files.probe"], "recovery_s": 3, **changes}


def observation(status="pass", start=131, end=132, **metrics_):
    return {"status": status, "t": [start, end], "wall_ms": 10, "metrics": metrics_, "detail": ""}


def raw_recovery():
    return {"window": [130, 133], "deadline": 133, "shutdown_verified": True, "generators": {},
            "worker_errors": [], "checks": {"files.probe": {"pass": 1, "fail": 0, "skip": 0, "error": 0,
                "observations": [observation(verified_checkpoints=1, verified_logical_bytes=32)]}},
            "repetitions": {"W1": [{"status": "pass", "steps": {"create": 10}, "t": [130 + i, 131 + i]}
                                     for i in range(3)]}}


def log_victim():
    victim = cc.LogStream(SimpleNamespace(t=core.Target("offline", "http://unit.invalid", "unused"), run_id="offline"))
    victim.lines, victim.order_err, victim.buf = [], [], ""
    victim.follow = cc._Follow(victim.c, "offline", "p_offline", victim._on_data, victim.stop)
    return victim


class RecoveryEvidenceTests(unittest.TestCase):
    def result(self, raw=None, request=None, baseline=None):
        return metrics.recovery_evidence(request or spec(), raw if raw is not None else raw_recovery(),
                                         baseline if baseline is not None else {"W1": {"_reps": 3, "create": 10}})

    def test_healthy_recovery_uses_existing_workflow_grades_and_records_check_delay_only(self):
        result = self.result()
        self.assertEqual(result["verdict"], "PASS")
        self.assertEqual(result["grades"], {"W1": "✓"})
        self.assertEqual(result["rep_grades"], {"W1": ["✓"] * 3})
        self.assertEqual(result["first_observed_full_check_success_delay_s"], 2)
        self.assertEqual(result["file_verification"]["totals"]["verified_checkpoints"], 1)
        raw = raw_recovery()
        raw["repetitions"]["W1"][0]["steps"]["create"] = 10000
        self.assertEqual(self.result(raw)["grades"]["W1"], "~")

    def test_missing_late_untimed_or_failed_probe_is_not_recovery_success(self):
        mutations = [lambda raw: raw.update(checks={}),
                     lambda raw: raw["checks"]["files.probe"]["observations"][0].update(t=[132, 134]),
                     lambda raw: raw["checks"]["files.probe"]["observations"][0].pop("t"),
                     lambda raw: raw["checks"]["files.probe"].update(error=1),
                     lambda raw: raw["checks"]["files.probe"].update(skip=1),
                     lambda raw: raw.update(worker_errors=["probe incomplete at deadline"]),
                     lambda raw: raw.update(window=[130, 132])]
        for mutate in mutations:
            raw = raw_recovery()
            mutate(raw)
            with self.subTest(raw=raw):
                self.assertEqual(self.result(raw)["verdict"], "INVALID")
        raw = raw_recovery()
        raw["checks"]["files.probe"]["observations"] = [observation("fail", end=134), observation(end=132)]
        self.assertEqual(self.result(raw)["verdict"], "FAIL")

    def test_no_baseline_or_missing_repetitions_cannot_prove_recovery(self):
        self.assertEqual(self.result(baseline={})["verdict"], "INVALID")
        raw = raw_recovery()
        raw["repetitions"]["W1"].pop()
        self.assertEqual(self.result(raw)["verdict"], "INVALID")
        raw["repetitions"]["W1"][0].update(status="fail", detail="wrong recovered bytes")
        self.assertEqual(self.result(raw, baseline={})["verdict"], "FAIL")

    def test_continuous_zero_samples_and_late_samples_never_make_a_green_slice(self):
        victim = log_victim()
        raw = raw_recovery()
        raw["checks"] = {}
        raw["repetitions"] = {"W7": [{"status": "pass", "cont": victim.slice(130 + i, 131 + i),
                                      "t": [130 + i, 131 + i]} for i in range(3)]}
        request = spec(workflows=["W7"], checks=[])
        self.assertEqual(self.result(raw, request, {"W7": {"_reps": 3}})["verdict"], "INVALID")
        victim._on_data(134, "L 0\n")
        raw["repetitions"]["W7"] = [{"status": "pass", "cont": victim.slice(130 + i, 131 + i),
                                      "t": [130 + i, 131 + i]} for i in range(3)]
        self.assertEqual(self.result(raw, request, {"W7": {"_reps": 3}})["verdict"], "INVALID")
        self.assertIsNone(self.result(raw, request, {"W7": {"_reps": 3}})["first_observed_full_check_success_delay_s"])

    def test_recorded_state_loss_cannot_hide_behind_a_passing_or_errored_status(self):
        raw = raw_recovery()
        raw["checks"]["files.probe"]["observations"][0]["metrics"]["state_loss"] = 1
        self.assertEqual(self.result(raw)["verdict"], "FAIL")
        raw = raw_recovery()
        raw["repetitions"]["W1"][0]["metrics"] = {"state_loss": 1}
        self.assertEqual(self.result(raw)["verdict"], "FAIL")

    def test_structured_incomplete_state_probe_is_unproven_not_a_claimed_mismatch(self):
        raw = raw_recovery()
        check = raw["checks"]["files.probe"]
        check.update(**{"pass": 0, "fail": 1})
        check["observations"][0].update(status="fail", failure_category=core.StateProbeIncomplete.category)
        self.assertEqual(self.result(raw)["verdict"], "INVALID")
        raw = raw_recovery()
        raw["repetitions"]["W1"][0].update(status="fail", failure_category=core.StateProbeIncomplete.category)
        self.assertEqual(self.result(raw)["verdict"], "INVALID")
        raw["repetitions"]["W1"][0]["metrics"] = {"state_loss": 1}
        self.assertEqual(self.result(raw)["verdict"], "FAIL")

    def test_no_selected_observers_is_explicitly_unproven(self):
        raw = raw_recovery()
        raw.update(checks={}, repetitions={})
        result = self.result(raw, spec(workflows=[], checks=[]))
        self.assertEqual(result["verdict"], "INVALID")
        self.assertEqual(result["availability"], "unavailable")


class RecoveryRunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = patch.object(eng, "ROOT", self.tmp.name)
        self.root.start()
        self.run = eng.Run(spec(), "ll-recovery-fixture")
        self.run.t_run0, self.run.t_run1 = 100, 130
        self.run.base = {"W1": {"_reps": 3, "create": 10}}
        self.run.ep_reps = {"W1": [{"status": "pass", "steps": {"create": 10}, "t": [101 + i, 102 + i]}
                                     for i in range(3)]}
        self.run.checks = {"files.probe": {"pass": 1, "fail": 0, "skip": 0, "error": 0,
            "observations": [observation(start=110, end=111, verified_checkpoints=2, verified_logical_bytes=64)]}}
        self.run.tap.scopes["load"] = {"logical": [(110, "get", 200, 10, 10, False),
                                                  (131, "get", 200, 9000, 9000, False)],
                                       "attempts": [], "waits": [],
                                       "observer_contexts": 0, "unobserved_contexts": 1}

    def tearDown(self):
        self.run.rd.close()
        self.root.stop()
        self.tmp.cleanup()

    def summary(self):
        return eng.apply_verdict(self.run._summary(cc, self.run.base, {}, {}, {"leaked": 0}, None), self.run.spec, "done")

    def test_recovery_counts_windows_file_metrics_and_grades_are_strictly_partitioned(self):
        self.run.recovery = raw_recovery()
        self.run.recovery["checks"]["files.probe"]["observations"][0]["metrics"]["verified_checkpoints"] = 7
        before = copy.deepcopy((self.run.checks, self.run.ep_reps))
        result = self.summary()
        self.assertEqual(result["verdict"], "PASS")
        self.assertEqual((self.run.checks, self.run.ep_reps), before)
        self.assertEqual(result["checks"]["files.probe"]["pass"], 1)
        self.assertEqual(len(result["rep_grades"]["W1"]), 3)
        self.assertEqual(result["running_window"], [100, 130])
        self.assertEqual(result["load"]["measured_requests"], 1)
        self.assertEqual(result["load"]["p99_ms"]["get"], 10)
        self.assertEqual(result["evidence"]["requests"]["n"], 1)
        self.assertEqual(result["evidence"]["file_verification"]["totals"]["verified_checkpoints"], 2)
        self.assertEqual(result["recovery"]["file_verification"]["totals"]["verified_checkpoints"], 7)
        self.assertEqual(result["evidence"]["window"]["end"], 130)
        self.assertEqual(result["recovery"]["window"], [130, 133])
        self.assertEqual(result["recovery"], result["evidence"]["recovery"])
        self.assertEqual(eng._short(result)["recovery"], result["recovery"])

    def test_recovery_success_cannot_erase_stress_failure_or_missing_requested_evidence(self):
        self.run.recovery = raw_recovery()
        self.run.checks["files.probe"].update(fail=1, last_fail="stress bytes changed")
        result = self.summary()
        self.assertEqual(result["recovery"]["verdict"], "PASS")
        self.assertEqual(result["verdict"], "FAIL")
        self.run.checks["files.probe"]["fail"] = 0
        eng.apply_verdict(result, self.run.spec, "done")
        self.assertEqual(result["verdict"], "FAIL")
        self.run.recovery = None
        self.assertEqual(self.summary()["verdict"], "INVALID")

    def test_failed_generator_shutdown_prevents_starting_any_recovery_probe(self):
        for generator in (SimpleNamespace(gid="C1", stop=Mock(side_effect=RuntimeError("still producing load")),
                                          stats=Mock(return_value={}), shutdown_verified=Mock(return_value=False)),
                          SimpleNamespace(gid="C1", stop=Mock(), stats=Mock(return_value={"still_running_after_join": True}),
                                          shutdown_verified=Mock(return_value=False))):
            self.run._generators_stopped = False
            self.run.spec["load"] = [{"gen": "C1"}]
            self.run.generator_results = {"C1": {"status": "started"}}
            self.run.gens = [generator]
            stats = self.run._stop_generators()
            with patch.object(self.run, "_recovery_checks") as probe:
                self.run._recover(SimpleNamespace(t=None), cc, self.run.base, stats)
            probe.assert_not_called()
            recovery = self.run._recovery_evidence()
            self.assertFalse(recovery["shutdown_verified"])
            self.assertEqual(recovery["verdict"], "INVALID")
            self.assertEqual(recovery["window"], [None, None])

    def test_still_running_stress_worker_blocks_recovery(self):
        self.run._stress_workers = [SimpleNamespace(is_alive=lambda: True)]
        with patch.object(self.run, "_recovery_checks") as probe:
            self.run._recover(SimpleNamespace(t=None), cc, self.run.base, {})
        probe.assert_not_called()
        self.assertEqual(self.run._recovery_evidence()["verdict"], "INVALID")

    def test_recovery_probe_still_in_flight_at_deadline_is_invalid_even_if_it_later_passes(self):
        self.run.spec = spec(recovery_s=1, workflows=[])
        release, finished = threading.Event(), threading.Event()
        original = self.run._recovery_checks

        def probe(ctx, deadline):
            try:
                original(ctx, deadline)
            finally:
                finished.set()

        def check(*_args):
            release.wait(5)
            return {"status": "pass", "wall_ms": 1, "metrics": {}}

        with patch.object(core, "REGISTRY", {"files.probe": object()}), \
             patch.object(core, "run_check", side_effect=check), \
             patch.object(self.run, "_recovery_checks", side_effect=probe):
            try:
                self.run._recover(SimpleNamespace(t=None), cc, {}, {})
                self.assertTrue(self.run.recovery["worker_errors"])
                self.assertEqual(self.run._recovery_evidence()["verdict"], "INVALID")
            finally:
                release.set()
                self.assertTrue(finished.wait(5))
        self.assertEqual(self.run._recovery_evidence()["verdict"], "INVALID")

    def test_continuous_victim_is_preserved_and_sliced_only_after_shutdown(self):
        self.run.spec = spec(workflows=["W7"], checks=[])
        self.run.base = {"W7": {"_reps": 3}}
        victim = log_victim()
        for n in range(12):
            victim._on_data(130.125 + n * .25, f"L {n}\n")
        self.run.victims = {"W7": victim}
        clock = [130.0]
        with patch.object(eng.time, "time", side_effect=lambda: clock[0]), \
             patch.object(self.run.stop, "wait", side_effect=lambda seconds: clock.__setitem__(0, clock[0] + seconds)):
            self.run._recover(SimpleNamespace(t=None), cc, self.run.base, {})
        self.assertIs(self.run.victims["W7"], victim)
        self.assertFalse(victim.stop.is_set())
        recovery = self.run._recovery_evidence()
        self.assertEqual(self.run.rd.status["state"], "recovering")
        self.assertEqual(recovery["verdict"], "PASS")
        self.assertEqual(recovery["workflows"]["W7"]["observed_repetitions"], 3)
        self.assertEqual(sum(r["cont"]["n"] for r in recovery["workflows"]["W7"]["observations"]), 12)

    def test_check_finishing_after_deadline_is_retained_but_not_credited_as_recovery(self):
        self.run.recovery = raw_recovery()
        self.run.recovery["checks"] = {}
        result = {"status": "pass", "wall_ms": 1, "metrics": {"verified_checkpoints": 1}}
        with patch.object(core, "REGISTRY", {"files.probe": object()}), \
             patch.object(core, "run_check", return_value=result), \
             patch.object(eng.time, "time", side_effect=[131, 131, 134, 134]):
            self.run._recovery_checks(SimpleNamespace(t=None), 133)
        recovery = self.run._recovery_evidence()
        self.assertEqual(recovery["checks"]["files.probe"]["pass"], 1)
        self.assertEqual(recovery["verdict"], "INVALID")
        self.assertIsNone(recovery["first_observed_full_check_success_delay_s"])

    def test_real_socket_wrong_bytes_under_stress_then_valid_recovery_remains_global_fail(self):
        state = {"loaded": True}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                payload = json.dumps({"value": "corrupt" if state["loaded"] else "expected"}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                pass

        def check(ctx):
            code, body, _ = ctx.req("GET", "/value", retry_429=False, retry_503=False)
            if code != 200 or body != {"value": "expected"}:
                raise core.Fail("oracle observed wrong bytes")
            ctx.metric("verified_checkpoints", 1)
            ctx.metric("verified_logical_bytes", 8)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serving = threading.Thread(target=server.serve_forever, daemon=True)
        serving.start()
        try:
            target = core.Target("loopback", f"http://127.0.0.1:{server.server_port}", "fixture-only")
            ctx = SimpleNamespace(t=target)
            self.run.spec = spec(recovery_s=1, workflows=[])
            self.run.base = {}
            self.run.checks = {}
            registry = {"files.probe": core.Check("files.probe", check, "files", "correctness", "light")}
            with patch.object(core, "REGISTRY", registry):
                self.run._checks_loop(ctx, time.time() + .02)
                self.assertGreater(self.run.checks["files.probe"]["fail"], 0)
                stress_counts = copy.deepcopy(self.run.checks)
                state["loaded"] = False
                self.run._recover(ctx, cc, {}, {})
                result = self.summary()
            self.assertEqual(result["recovery"]["verdict"], "PASS")
            self.assertEqual(result["verdict"], "FAIL")
            self.assertEqual(self.run.checks, stress_counts)
            self.assertEqual(result["recovery"]["checks"]["files.probe"]["pass"], 1)
        finally:
            server.shutdown()
            server.server_close()
            serving.join()


class RecoveryValidationTests(unittest.TestCase):
    def test_recovery_bounds_are_validated_without_coercing_invalid_requests(self):
        with patch.object(eng, "_load_all", return_value={}), patch.object(eng, "generators", return_value=[]):
            for value in (-1, 301, True, 1.5, "30", None):
                with self.subTest(value=value), self.assertRaises(eng.SpecError):
                    eng.validate(spec(checks=[], recovery_s=value))
            for value in (0, 300):
                self.assertEqual(eng.validate(spec(checks=[], recovery_s=value))[0]["recovery_s"], value)
            old = spec(checks=[])
            del old["recovery_s"]
            self.assertEqual(eng.validate(old)[0]["recovery_s"], 0)
            with self.assertRaises(eng.SpecError):
                eng.validate(spec(checks=[], scenario_id="unknown-scenario"))
            known = eng.scenarios.scenario_presets()[0]["id"]
            self.assertEqual(eng.validate(spec(checks=[], scenario_id=known))[0]["scenario_id"], known)

    def test_legacy_specs_do_not_request_or_credit_recovery(self):
        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
            request = spec(checks=[])
            del request["recovery_s"]
            run = eng.Run(request, "old-spec")
            try:
                run.t_run0, run.t_run1 = 100, 130
                run.ep_reps = {"W1": [{"status": "pass", "steps": {"create": 10}}] * 3}
                result = run._summary(cc, {"W1": {"_reps": 3, "create": 10}}, {}, {}, {"leaked": 0}, None)
                eng.apply_verdict(result, request, "done")
                self.assertEqual(result["verdict"], "PASS")
                self.assertNotIn("recovery", result)
                self.assertNotIn("recovery", result["evidence"])
            finally:
                run.rd.close()


if __name__ == "__main__":
    unittest.main()

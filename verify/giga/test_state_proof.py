"""Behavioral state evidence: completed corruption proof is not probe availability.

Run from verify/giga: python3 -m unittest test_state_proof
"""
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import aggressors as ag
import checks_continuity as cc
import checks_flows as fl
import checks_journey as journey
import checks_load_storms as storms
import checks_load_time as load_time
import checks_startkind as sk
import core
import loadkit as lk
import loadlab_engine as eng
import loadmix as lm


SHA, PID, SID = "a" * 64, "123", "sbx_state_fixture"


def reply(stdout="", rc=0, code=200):
    return code, {"result": {"stdout": stdout, "exit_code": rc}}, 1


def probes(kind="ok"):
    if kind == "429":
        return [(429, {"error": "rate limit reading RAM sha"}, 1)]
    if kind == "failed_command":
        return [reply("", rc=7)]
    if kind == "malformed":
        return [reply("")]
    if kind == "wrong_bytes":
        return [reply("b" * 64 + "  /dev/shm/giga\n")]
    if kind == "missing_ram":
        return [reply("missing\n")]
    ram = reply(SHA + "  /dev/shm/giga\n")
    if kind == "dead_process":
        return [ram, reply("gone\n")]
    if kind == "dead_unreaped":
        return [ram, reply("dead\n")]
    if kind == "process_probe_error":
        return [ram, reply("", rc=2)]
    if kind == "malformed_process":
        return [ram, reply("unrecognized process evidence\n")]
    timestamp = {"slow": "109.6", "slow_midpoint": "104.8", "clock_loss": "90", "nonfinite": "nan"}.get(kind, "100.05")
    return [ram, reply("alive\n"), reply(timestamp + "\n")]


def guest(responses):
    c = core.Ctx(core.Target("offline", "https://unit.invalid", "unused"), "state-proof")
    c.req = Mock(side_effect=responses)
    return c


def observer(kind="ok"):
    duration = 9.6 if kind in ("slow", "slow_midpoint") else .1
    wall = [100, 100 + duration]
    if kind == "observer_step":
        wall[1] += 20
    return patch.object(sk, "time", SimpleNamespace(
        time=Mock(side_effect=wall), monotonic=Mock(side_effect=[50, 50 + duration])))


def start_pool(c):
    box = SimpleNamespace(org=c, sid=SID, sha=SHA, pid=PID, kind="local", state="stopped")
    pool = SimpleNamespace(rng=SimpleNamespace(random=lambda: 1), remote_fraction=0,
                           checkout=Mock(return_value=box), lock=threading.Lock(),
                           release=Mock(), retire_later=Mock(), arm_mb=32)
    return pool, box


class StateProofTests(unittest.TestCase):
    def test_failed_or_slow_probe_remains_fail_without_loss(self):
        for kind, expected in (("slow", core.StateProbeSlow), ("slow_midpoint", core.StateProbeSlow),
                               ("429", core.StateProbeIncomplete),
                               ("failed_command", core.StateProbeIncomplete),
                               ("malformed", core.StateProbeIncomplete),
                               ("process_probe_error", core.StateProbeIncomplete),
                               ("malformed_process", core.StateProbeIncomplete),
                               ("nonfinite", core.StateProbeIncomplete),
                               ("observer_step", core.StateProbeIncomplete)):
            with self.subTest(kind=kind), observer(kind):
                c = guest(probes(kind))
                with self.assertRaises(expected) as error:
                    lk.verify_state(c, SID, SHA, PID)
                self.assertIsInstance(error.exception, core.Fail)
                self.assertNotIsInstance(error.exception, core.StateLoss)

    def test_wrong_bytes_missing_ram_dead_process_and_out_of_interval_clock_prove_loss(self):
        for kind in ("wrong_bytes", "missing_ram", "dead_process", "dead_unreaped", "clock_loss"):
            with self.subTest(kind=kind), observer(kind):
                with self.assertRaises(core.StateLoss):
                    lk.verify_state(guest(probes(kind)), SID, SHA, PID)

    def test_normal_sample_keeps_clock_measurement(self):
        with observer():
            self.assertAlmostEqual(lk.verify_state(guest(probes()), SID, SHA, PID), 0)

    def test_small_clock_offset_inside_interval_tolerance_does_not_prove_loss(self):
        c = guest([reply(SHA + "  /dev/shm/giga\n"), reply("alive\n"), reply("99\n")])
        with observer():
            self.assertAlmostEqual(lk.verify_state(c, SID, SHA, PID), 1.05)

    def test_core_serializes_typed_failure_without_diagnostic_guessing(self):
        for kind in ("slow", "429", "wrong_bytes", "dead_process", "dead_unreaped"):
            with self.subTest(kind=kind):
                c = guest(probes(kind))
                check = core.Check("state.probe", lambda ctx: lk.verify_state(ctx, SID, SHA, PID),
                                   "integrity", "correctness", "light")
                with observer(kind), patch.object(core, "Ctx", return_value=c):
                    result = core.run_check(check, c.t, c.run_id)
                self.assertEqual(result["status"], "fail")
                self.assertEqual(core.is_state_loss(result), kind in ("wrong_bytes", "dead_process", "dead_unreaped"))
        self.assertFalse(core.is_state_loss({"detail": "SEVERITY-1 state lost", "severity": "SEVERITY-1"}))

    def test_start_retains_original_oracle_after_incomplete_and_slow_probe(self):
        for kind in ("slow", "429"):
            with self.subTest(kind=kind):
                c = guest([reply(), reply("up\n"), *probes(kind),
                           reply(), reply("up\n"), *probes("ok")])
                pool, box = start_pool(c)
                with observer(kind), patch.object(lk, "arm_state") as arm:
                    result = lm.op_start(pool, 1, 0)
                self.assertFalse(result["ok"])
                self.assertFalse(core.is_state_loss(result))
                self.assertEqual((box.sha, box.pid), (SHA, PID))
                arm.assert_not_called()
                pool.retire_later.assert_not_called()
                with observer():
                    next_result = lm.op_start(pool, 2, 0)
                self.assertTrue(next_result["ok"])
                self.assertEqual((box.sha, box.pid), (SHA, PID))

    def test_start_records_proven_loss_before_rearming(self):
        for kind in ("wrong_bytes", "dead_process"):
            with self.subTest(kind=kind):
                pool, box = start_pool(guest([reply(), reply("up\n"), *probes(kind)]))
                with patch.object(lk, "arm_state", return_value=("b" * 64, "456")) as arm:
                    result = lm.op_start(pool, 1, 0)
                self.assertFalse(result["ok"])
                self.assertTrue(core.is_state_loss(result))
                arm.assert_called_once()
                self.assertEqual((box.sha, box.pid), ("b" * 64, "456"))

    def test_c2_only_rearms_and_counts_independent_loss(self):
        for kind in ("slow", "429", "wrong_bytes", "dead_process"):
            with self.subTest(kind=kind):
                c = guest(probes(kind))
                driver = ag.ResumeStorm(c, [c])
                driver.armed, driver.k, driver.remote_ok = {SID: (c, SHA, PID)}, 0, False
                driver.st = SimpleNamespace(stop_box=Mock(return_value=(SID, 1, 200, 123.0)), start_box=Mock(return_value={
                    "sid": SID, "ok": True, "code": 200}))
                with observer(kind), patch.object(lk, "arm_state", return_value=("b" * 64, "456")) as arm:
                    result = driver.round()
                lost = kind in ("wrong_bytes", "dead_process")
                self.assertEqual(result["errors"], 1)
                self.assertEqual(len(driver.stats.get("state_lost", [])), int(lost))
                self.assertEqual(arm.call_count, int(lost))
                category = {"slow": core.StateProbeSlow.category, "429": core.StateProbeIncomplete.category}.get(
                    kind, core.StateLoss.category)
                self.assertEqual(driver.stats["state_probe_errors"][0]["failure_category"], category)
                self.assertEqual(result["error_kinds"], {category: 1})
                if not lost:
                    self.assertEqual(driver.armed[SID], (c, SHA, PID))

    def test_journey_keeps_probe_failure_category_when_adding_step_context(self):
        for kind, expected in (("429", core.StateProbeIncomplete), ("wrong_bytes", core.StateLoss)):
            with self.subTest(kind=kind):
                c = guest(probes(kind))
                with self.assertRaises(expected) as error:
                    with journey._step(c, "resume"):
                        lk.verify_state(c, SID, SHA, PID)
                self.assertIn("step resume:", str(error.exception))

    def test_check_loop_preserves_fail_without_guessing_loss_from_text(self):
        for kind in ("slow", "429", "wrong_bytes", "dead_process", "diagnostic_only"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
                c = guest(probes(kind))
                run = eng.Run({"load": [], "checks": ["state.probe"]}, "ll-state-check")

                def check(ctx):
                    try:
                        if kind == "diagnostic_only":
                            raise core.Fail("SEVERITY-1 state lost: HTTP 429 reading RAM")
                        lk.verify_state(ctx, SID, SHA, PID)
                    finally:
                        run.stop.set()

                registered = core.Check("state.probe", check, "integrity", "correctness", "light")
                try:
                    with observer(kind), patch.object(core, "Ctx", return_value=c), \
                         patch.object(core, "REGISTRY", {"state.probe": registered}):
                        run._checks_loop(SimpleNamespace(t=c.t), float("inf"))
                    self.assertEqual(run.checks["state.probe"]["fail"], 1)
                    self.assertEqual(len(run.state_loss), int(kind in ("wrong_bytes", "dead_process")))
                finally:
                    run.rd.close()

    def test_idle_boxes_do_not_call_start_failure_state_loss(self):
        c = guest([])
        idle = cc.IdleBoxes(c, 1)
        idle.c, idle.armed = c, {SID: (SHA, PID)}
        with patch.object(cc.g, "start", side_effect=core.Fail("start HTTP 503")):
            result = idle.finish()[0]
        self.assertEqual(result["status"], "fail")
        self.assertFalse(core.is_state_loss(result))
        self.assertIsNone(result["severity"])

    def test_idle_boxes_and_w8_share_completed_loss_contract(self):
        for kind in ("slow", "429", "wrong_bytes", "dead_process"):
            with self.subTest(kind=kind, workflow="W16"):
                c = guest([reply(), *probes(kind)])
                idle = cc.IdleBoxes(c, 1)
                idle.c, idle.armed = c, {SID: (SHA, PID)}
                with observer(kind), patch.object(cc.g, "start"):
                    result = idle.finish()[0]
                self.assertEqual(result["status"], "fail")
                self.assertEqual(core.is_state_loss(result), kind in ("wrong_bytes", "dead_process"))
            with self.subTest(kind=kind, workflow="W8"):
                c = guest([reply(), reply("10\n"), reply(), *probes(kind)])
                with observer(kind), patch.object(cc, "_vctx", return_value=c), \
                     patch.object(fl, "make", return_value=SID), \
                     patch.object(lk, "arm_state", return_value=(SHA, PID)), \
                     patch.object(cc.g, "start"), patch.object(cc.g, "stop"):
                    result = cc.long_lived_agent(c, cycles=1)
                self.assertEqual(result["status"], "fail")
                self.assertEqual(core.is_state_loss(result), kind in ("wrong_bytes", "dead_process"))
                grade, _, severity = cc.grade_rep("W8", result, {})
                self.assertEqual(grade, "✗")
                self.assertEqual(bool(severity), kind in ("wrong_bytes", "dead_process"))

    def test_w8_stalled_or_empty_counter_is_not_rollback_proof(self):
        for after, lost in (("10\n", False), ("", False), ("9\n", True)):
            with self.subTest(after=after):
                c = guest([reply(), reply("10\n"), reply(), *probes(), reply(after)])
                with observer(), patch.object(cc, "_vctx", return_value=c), \
                     patch.object(fl, "make", return_value=SID), \
                     patch.object(lk, "arm_state", return_value=(SHA, PID)), \
                     patch.object(cc.g, "start"), patch.object(cc.g, "stop"), patch.object(cc.time, "sleep"):
                    result = cc.long_lived_agent(c, cycles=1)
                self.assertEqual(result["status"], "fail")
                self.assertEqual(core.is_state_loss(result), lost)

    def test_direct_storm_and_fault_callers_separate_incomplete_probes(self):
        for kind in ("429", "wrong_bytes", "dead_process"):
            with self.subTest(kind=kind):
                c = guest(probes(kind))
                losses, errors = storms.check_states(c, {SID: (SHA, PID)}, "storm")
                self.assertEqual(len(losses), int(kind != "429"))
                self.assertEqual(len(errors), int(kind == "429"))
                pool, _ = start_pool(guest(probes(kind)))
                done, losses, errors = load_time._verify_some(pool, n=1)
                self.assertEqual(done, 0)
                self.assertEqual(len(losses), int(kind != "429"))
                self.assertEqual(len(errors), int(kind == "429"))

    def test_final_mix_summary_fails_slow_and_throttled_probes_without_state_loss(self):
        for kind in ("slow", "429", "wrong_bytes", "dead_process"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
                c = guest([reply(), reply("up\n"), *probes(kind)])
                pool, _ = start_pool(c)
                with observer(kind), patch.object(lk, "arm_state", return_value=(SHA, PID)):
                    row = lm.op_start(pool, 1, 0)
                rd = SimpleNamespace(path=lambda name: root + "/" + name)
                generator = eng.MixGen(c, [], 1, 30, "lane", rd)
                with patch.object(lm, "run_mix", return_value=({"ops": {}, "harness_share": 0}, [row], [])):
                    generator._run()
                spec = {"target": "lane", "seconds": 30, "warmup_s": 0, "cooldown_s": 0,
                        "reps": 3, "workflows": [], "checks": [], "load": [{"gen": "mix", "rate_x": 1}]}
                run = eng.Run(spec, "ll-state-proof")
                try:
                    run.t_run0, run.t_run1 = 100, 130
                    summary = run._summary(cc, {}, {}, {"mix": generator.stats()}, {"leaked": 0}, None)
                    eng.apply_verdict(summary, run.spec, "done")
                    self.assertEqual(summary["verdict"], "FAIL")
                    self.assertEqual(summary["state_loss"], int(kind in ("wrong_bytes", "dead_process")))
                    self.assertTrue(generator.stats()["correctness_failures"])
                finally:
                    run.rd.close()


if __name__ == "__main__":
    unittest.main()

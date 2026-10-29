"""Offline consumer-visible load accounting and operation correctness regressions."""
import copy
import threading
import unittest
from concurrent.futures import Future
from types import SimpleNamespace
from unittest.mock import Mock, patch

import core
import loadkit as lk
import loadmix as lm


def row(i, *, end=None, **fields):
    intended = float(i)
    out = lk._row({"op": "exec", "code": 200, "ok": True, **fields},
                  i, intended, intended, end if end is not None else intended + 0.1)
    out.update(window_start=0.0, window_end=10.0, loop="open")
    return out


class Clock:
    def __init__(self):
        self.elapsed = 0.0
        self.offset = 0.0

    def time(self):
        return 100.0 + self.elapsed + self.offset

    def monotonic(self):
        return self.elapsed

    def sleep(self, seconds):
        self.elapsed += seconds


class InlineExecutor:
    def __init__(self, _workers):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        pass

    def submit(self, fn):
        future = Future()
        try:
            future.set_result(fn())
        except BaseException as error:
            future.set_exception(error)
        return future

    def map(self, fn, values):
        return map(fn, values)


class MeasurementTests(unittest.TestCase):
    def test_latency_distribution_preserves_empty_sparse_and_interpolated_tails(self):
        cases = [
            ([], {"n": 0, "p50": None, "p90": None, "p99": None, "max": None}),
            ([6.75], {"n": 1, "p50": 6.8, "p90": 6.8, "p99": 6.8, "max": 6.8}),
            ([9.0, 1.0, 4.0, 2.0], {"n": 4, "p50": 3.0, "p90": 7.5, "p99": 8.9, "max": 9.0}),
            ([0] * 99 + [10000], {"n": 100, "p50": 0.0, "p90": 0.0, "p99": 100.0, "max": 10000}),
        ]
        for values, expected in cases:
            with self.subTest(samples=len(values)):
                original = list(values)
                self.assertEqual(lk.dist(values), expected)
                self.assertEqual(values, original)

    def test_saturation_keeps_every_arrival_without_product_errors(self):
        now = [100.0]

        class DeferredExecutor:
            def __init__(self, _workers):
                self.pending = []

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                for future, fn in self.pending:
                    try:
                        future.set_result(fn())
                    except BaseException as error:
                        future.set_exception(error)

            def submit(self, fn):
                future = Future()
                self.pending.append((future, fn))
                return future

        loop = lk.OpenLoop(10, 1, lambda _i, _t: {"code": 200, "ok": True}, max_inflight=1)
        loop.rng = SimpleNamespace(expovariate=Mock(side_effect=[0.1, 0.1, 0.1, 1.0]))
        with patch.object(lk.cf, "ThreadPoolExecutor", DeferredExecutor), \
             patch.object(lk.time, "time", side_effect=lambda: now[0]), \
             patch.object(lk.time, "monotonic", side_effect=lambda: now[0]), \
             patch.object(lk.time, "sleep", side_effect=lambda delay: now.__setitem__(0, now[0] + delay)):
            rows = loop.run()
        self.assertEqual([r["i"] for r in rows], [0, 1, 2])
        self.assertEqual(sum(r.get("harness", False) for r in rows), 2)
        self.assertAlmostEqual(rows[0]["ms"], 200.0)
        summary = lk.summarize(rows, warmup_s=0)
        self.assertEqual(summary["offered_n"], 3)
        self.assertEqual(summary["sent_n"], 1)
        self.assertEqual(summary["harness_n"], 2)
        self.assertEqual(summary["error_rate"], 0)
        self.assertEqual(summary["achieved_offered_per_s"], 3)

    def test_worker_abort_never_becomes_partial_success_during_dispatch_or_final_drain(self):
        class WorkerAbort(BaseException):
            pass

        for failing_index in (0, 2):
            with self.subTest(failing_index=failing_index):
                abort = WorkerAbort(f"worker {failing_index} aborted")
                def operation(i, _intended):
                    if i == failing_index:
                        raise abort
                    return {"op": "verified", "code": 200, "ok": True}

                loop = lk.OpenLoop(10, 0.4, operation, max_inflight=1)
                loop.rng = SimpleNamespace(expovariate=Mock(side_effect=[0.1, 0.1, 0.1, 1.0]))
                with patch.object(lk.cf, "ThreadPoolExecutor", InlineExecutor), patch.object(lk, "time", Clock()):
                    with self.assertRaises(WorkerAbort) as raised:
                        loop.run()
                self.assertIs(raised.exception, abort)

    def test_lost_completion_handoff_invalidates_instead_of_returning_surviving_rows(self):
        class FailingCompletionQueue(lk.SimpleQueue):
            def __init__(self):
                super().__init__()
                self.failed_once = False

            def put(self, value):
                if not self.failed_once:
                    self.failed_once = True
                    raise MemoryError("owned completion handoff allocation failure")
                super().put(value)

        loop = lk.OpenLoop(10, 0.4, lambda *_: {"code": 200, "ok": True}, max_inflight=1)
        loop.rng = SimpleNamespace(expovariate=Mock(side_effect=[0.1, 0.1, 0.1, 1.0]))
        with patch.object(lk.cf, "ThreadPoolExecutor", InlineExecutor), \
             patch.object(lk, "SimpleQueue", FailingCompletionQueue), patch.object(lk, "time", Clock()):
            with self.assertLogs("concurrent.futures", level="ERROR"), self.assertRaises(RuntimeError):
                loop.run()

    def test_generator_boundaries_reject_invalid_limits(self):
        for rate, duration, cap in [(0, 1, 1), (1, 0, 1), (float("inf"), 1, 1),
                                     (1, float("nan"), 1), (1, 1, 0)]:
            with self.subTest(rate=rate, duration=duration, cap=cap), self.assertRaises(ValueError):
                lk.OpenLoop(rate, duration, lambda *_: {}, max_inflight=cap)

    def test_warmup_uses_arrival_window_not_slow_drain(self):
        rows = [row(i, end=1000 + i) for i in range(10)]
        summary = lk.summarize(rows, warmup_s=60)
        self.assertEqual(summary["warmup_ops"], 1)
        self.assertEqual(summary["scored"], 9)
        self.assertEqual(summary["offered_span_s"], 9)
        self.assertEqual(summary["achieved_offered_per_s"], 1)
        self.assertEqual(summary["completed_in_window_n"], 0)

    def test_offered_sent_admitted_and_completed_are_distinct(self):
        rows = [row(1), row(2, code=503, ok=False, shed=True),
                row(3, code=200, ok=False, error="wrong bytes"),
                row(4, code=0, ok=False, harness=True, error="client_saturated"),
                row(5, end=20)]
        summary = lk.summarize(rows, warmup_s=0)
        self.assertEqual([summary[k] for k in ("offered_n", "sent_n", "admitted_n", "completed_n",
                                             "completed_in_window_n", "harness_n")], [5, 4, 3, 4, 3, 1])
        self.assertEqual(summary["ops"]["exec"]["error_n"], 1)
        self.assertEqual(summary["ops"]["exec"]["latency"]["n"], 2)
        self.assertEqual(summary["shed_n"], 1)
        self.assertEqual(summary["error_rate"], 0.25)
        self.assertEqual(summary["completed_per_s"], 0.3)

    def test_warmup_boundary_includes_arrival_exactly_at_cut(self):
        rows = [row(i) for i in range(10)]
        summary = lk.summarize(rows, warmup_s=3)
        self.assertEqual(summary["scored"], 7)
        self.assertEqual(summary["offered_span_s"], 7)

    def test_harness_arrivals_do_not_move_warmup_cut(self):
        rows = [row(i, **({"harness": True, "ok": False, "error": "no box"} if i < 4 else {}))
                for i in range(10)]
        summary = lk.summarize(rows, warmup_s=3)
        self.assertEqual(summary["harness_n"], 1)
        self.assertEqual(summary["ops"]["exec"]["n"], 6)
        self.assertEqual(summary["offered_n"], 7)

    def test_finish_rows_preserves_raw_evidence_and_is_idempotent(self):
        original = row(1, end=12, post_ms=3000)
        before = copy.deepcopy(original)
        finished, harness = lm.finish_rows([original])
        self.assertFalse(harness)
        self.assertEqual(original, before)
        self.assertEqual(finished[0]["end"], 9)
        self.assertEqual(finished[0]["raw_end"], 12)
        self.assertEqual(lm.finish_rows(finished)[0], finished)
        summary = lk.summarize(finished, warmup_s=0)
        self.assertEqual(summary["completed_in_window_n"], 0)

    def test_retry_elapsed_time_is_not_last_request_latency(self):
        def retried(_i, _t):
            return {"code": 200, "ok": True, "request_ms": 1}
        with patch.object(lk.time, "time", side_effect=[101.0, 106.0]), \
             patch.object(lk.time, "monotonic", side_effect=[1.0, 1.0, 6.0, 6.0]):
            result = lk._call(retried, 0, 100.0)
        self.assertEqual(result["ms"], 6000)
        self.assertEqual(result["service_ms"], 5000)

    def test_clock_step_never_qualifies_success_or_hides_wrong_bytes(self):
        for step in (-30.0, 30.0):
            for broken in (False, True):
                with self.subTest(step=step, broken=broken):
                    clock = Clock()

                    def operation(_i, _t):
                        clock.sleep(0.02)
                        clock.offset += step
                        if broken:
                            raise core.Fail("wrong bytes")
                        return {"op": "read", "code": 200, "ok": True}

                    with patch.object(lk, "time", clock):
                        result = lk._call(operation, 0, clock.time())
                    with self.assertRaisesRegex(core.Fail if broken else core.Skip,
                                                "wrong bytes" if broken else "INVALID"):
                        lk.require_generator([result])
                    if broken:
                        self.assertIn("wrong bytes", result["error"])
                        self.assertFalse(result.get("harness", False))
                    else:
                        self.assertEqual(lk.summarize([result], warmup_s=0)["ops"], {})

    def test_clock_steps_cannot_compress_or_extend_open_arrivals(self):
        for step in (-30.0, 30.0):
            with self.subTest(step=step):
                clock, arrivals = Clock(), []

                def operation(i, _t):
                    arrivals.append(clock.elapsed)
                    clock.sleep(0.01)
                    if i == 0:
                        clock.offset += step
                    return {"code": 200, "ok": True}

                loop = lk.OpenLoop(10, 0.4, operation, max_inflight=1)
                loop.rng = SimpleNamespace(expovariate=Mock(side_effect=[0.1, 0.1, 0.1, 1.0]))
                with patch.object(lk.cf, "ThreadPoolExecutor", InlineExecutor), patch.object(lk, "time", clock):
                    rows = loop.run()
                self.assertEqual(len(rows), 3)
                for observed, intended in zip(arrivals, [0.1, 0.2, 0.3]):
                    self.assertAlmostEqual(observed, intended)
                with self.assertRaisesRegex(core.Skip, "INVALID"):
                    lk.require_generator(rows)
                summary = lk.summarize(rows, warmup_s=0)
                self.assertEqual(summary["offered_n"], 3)
                self.assertEqual(summary["harness_n"], 3)
                self.assertEqual(summary["ops"], {})

    def test_worker_clock_fault_invalidates_the_whole_load(self):
        class PulseClock(Clock):
            def time(self):
                wall = super().time()
                self.offset = 0.0
                return wall

        clock = PulseClock()

        def operation(i, _t):
            clock.sleep(0.01)
            if i == 0:
                clock.offset = -30.0
            return {"op": "read", "code": 200, "ok": True}

        loop = lk.OpenLoop(10, 0.4, operation, max_inflight=1)
        loop.rng = SimpleNamespace(expovariate=Mock(side_effect=[0.1, 0.1, 0.1, 1.0]))
        with patch.object(lk.cf, "ThreadPoolExecutor", InlineExecutor), patch.object(lk, "time", clock):
            rows = loop.run()
        summary = lk.summarize(rows, warmup_s=0)
        self.assertEqual(summary["offered_n"], 3)
        self.assertEqual(summary["harness_n"], 3)
        self.assertEqual(summary["ops"], {})
        with self.assertRaisesRegex(core.Skip, "INVALID"):
            lk.require_generator(rows)

    def test_clock_steps_do_not_change_capacity_window(self):
        for step in (-30.0, 30.0):
            with self.subTest(step=step):
                clock = Clock()

                def operation(i, _t):
                    clock.sleep(0.1)
                    if i == 0:
                        clock.offset += step
                    return {"code": 200, "ok": True}

                with patch.object(lk.cf, "ThreadPoolExecutor", InlineExecutor), patch.object(lk, "time", clock):
                    rows = lk.ClosedLoop(1, 0.25, operation).run()
                self.assertEqual(len(rows), 3)
                self.assertAlmostEqual(clock.elapsed, 0.3)
                with self.assertRaisesRegex(core.Skip, "INVALID"):
                    lk.require_generator(rows)

    def test_descheduling_between_clock_samples_is_not_a_step(self):
        # Each wall sample is inside its monotonic bracket, even if the process
        # was descheduled for seconds between the two surrounding clock reads.
        with patch.object(lk.time, "time", side_effect=[100.0, 125.0]), \
             patch.object(lk.time, "monotonic", side_effect=[0.0, 10.0, 20.0, 30.0]):
            result = lk._call(lambda *_: {"op": "read", "code": 200}, 0, 100.0)
        lk.require_generator([result])
        summary = lk.summarize([result], warmup_s=0)
        self.assertEqual(summary["harness_n"], 0)
        self.assertEqual(summary["ops"]["read"]["latency"]["p99"], 25000.0)

    def test_empty_summary_is_explicit_zero_evidence(self):
        result = lk.summarize([], warmup_s=0)
        self.assertEqual(result["offered_n"], 0)
        self.assertEqual(result["ops"], {})
        self.assertIsNone(result["steady"]["steady"])

    def test_generator_invalid_is_not_product_failure(self):
        rows = [row(1, code=0, ok=False, harness=True, error="client_saturated")]
        with self.assertRaisesRegex(core.Skip, "INVALID"):
            lk.require_generator(rows)

    def test_observed_wrong_result_wins_over_generator_invalid(self):
        rows = [row(1, code=0, ok=False, harness=True, error="client_saturated"),
                row(2, ok=False, error="wrong bytes")]
        with self.assertRaisesRegex(core.Fail, "wrong bytes"):
            lk.require_generator(rows)
        with self.assertRaisesRegex(core.Fail, "stream mismatch"):
            lk.require_generator(rows[:1], ["stream mismatch"])

    def test_runner_exception_is_not_product_failure_but_contract_failure_is(self):
        def runner(_i, _t):
            raise RuntimeError("worker broke")
        def contract(_i, _t):
            raise core.Fail("wrong bytes")
        self.assertTrue(lk._call(runner, 0, 0)["harness"])
        self.assertFalse(lk._call(contract, 0, 0).get("harness", False))

    def test_mix_scores_harness_before_filtering_and_keeps_legacy_target_rate(self):
        rows = [row(i, **({"harness": True, "ok": False, "error": "no box"} if i < 4 else {}))
                for i in range(10)]
        with patch.object(lk.OpenLoop, "run", return_value=rows):
            summary, platform, harness = lm.run_mix(None, None, 2, 10)
        self.assertEqual(len(platform) + len(harness), len(rows))
        self.assertEqual(summary["offered_n"], 7)
        self.assertEqual(summary["harness_n"], 1)
        self.assertEqual(summary["harness_rows"], 4)
        self.assertEqual(summary["offered_per_s"], round(2 * lm.PROD_OPS_PER_S, 2))
        self.assertEqual(summary["achieved_offered_per_s"], round(7 / 7.5, 3))

    def test_direct_aggressor_consumers_preserve_invalid_load_evidence(self):
        import aggressors
        for cls in (aggressors.TenantFlood, aggressors.ReadSaturation):
            with self.subTest(consumer=cls.__name__):
                driver = cls(SimpleNamespace(), [SimpleNamespace()])
                driver.boxes = [(driver.orgs[0], "sbx_offline")]
                rows = [row(1, code=0, ok=False, harness=True, error="client_saturated"),
                        row(2, ok=False, error="wrong output")]
                with patch.object(lk.OpenLoop, "run", return_value=rows), \
                     patch.object(lk, "load_dir", return_value="/unused/raw.jsonl"), \
                     patch.object(lk, "save_rows") as save:
                    with self.assertRaisesRegex(core.Skip, "INVALID"):
                        driver.round()
                save.assert_called_once_with(rows, "/unused/raw.jsonl")
                self.assertEqual(driver.stats["errors"], 1)
                self.assertEqual(driver.stats["generator_invalid"]["harness_n"], 1)


class OperationTests(unittest.TestCase):
    def pool(self, response):
        org = SimpleNamespace(req=Mock(return_value=(*response, 0)), sandboxes=[], created=0)
        box = lm.Box("sbx_expected", org)
        pool = SimpleNamespace(checkout=Mock(return_value=box), any_box=lambda: box,
                               release=Mock(), lock=threading.Lock(), remote_fraction=0,
                               rng=SimpleNamespace(random=lambda: 1), retire_later=Mock())
        return pool, box

    def test_get_requires_expected_status_and_identity(self):
        for code, body in [(200, {"id": "sbx_other"}), (201, {"id": "sbx_expected"}), (200, {})]:
            with self.subTest(code=code, body=body):
                pool, _ = self.pool((code, body))
                result = lk._call(lambda i, t: lm.op_get(pool, i, t), 0, 0)
                self.assertFalse(result["ok"])
                self.assertFalse(result["shed"])

    def test_exec_rejects_whitespace_corruption_and_nonzero_exit(self):
        for stdout, rc in [(" x7y42\n", 0), ("x7y42", 0), ("x7y42\n\n", 0), ("x7y42\n", 1)]:
            with self.subTest(stdout=stdout, rc=rc):
                pool, _ = self.pool((200, {"stdout": stdout, "exit_code": rc}))
                with patch.object(lm.random, "randrange", return_value=42):
                    self.assertFalse(lm.op_exec(pool, 7, 0)["ok"])
                pool.release.assert_called_once()

    def test_exact_exec_output_passes_nested_response(self):
        pool, _ = self.pool((200, {"result": {"stdout": "x7y42\n", "exit_code": 0}}))
        with patch.object(lm.random, "randrange", return_value=42):
            self.assertTrue(lm.op_exec(pool, 7, 0)["ok"])

    def test_resume_first_exec_requires_zero_exit(self):
        pool, box = self.pool((200, {}))
        box.state, box.kind = "stopped", "local"
        box.org.req.side_effect = [(200, {"state": "running"}, 0),
                                   (200, {"stdout": "up\n", "exit_code": 1}, 0)]
        self.assertFalse(lm.op_start(pool, 0, 0)["ok"])

    def test_create_2xx_nonrunning_is_not_success(self):
        org = SimpleNamespace(req=Mock(return_value=(201, {"id": "sbx_created", "state": "creating"}, 0)),
                              sandboxes=[], created=0)
        ctx = SimpleNamespace(run_id="offline", t=SimpleNamespace(meta={}))
        pool = lm.Pool(ctx, [org], remote_fraction=0, watch_snaps=False)
        with patch.object(pool, "_drop") as drop:
            result, box = pool.create(arm=False)
        self.assertFalse(result["ok"])
        self.assertIn("create_not_running", result["error"])
        self.assertIsNone(box)
        drop.assert_called_once()

    def test_create_first_exec_nonzero_is_not_success(self):
        org = SimpleNamespace(req=Mock(side_effect=[(201, {"id": "sbx_created", "state": "running"}, 0),
                                                    (200, {"stdout": "t42\n", "exit_code": 2}, 0)]),
                              sandboxes=[], created=0)
        ctx = SimpleNamespace(run_id="offline", t=SimpleNamespace(meta={}))
        pool = lm.Pool(ctx, [org], remote_fraction=0, watch_snaps=False)
        with patch.object(pool, "_drop"), patch.object(lm.random, "randrange", return_value=42):
            result, box = pool.create(arm=False)
        self.assertFalse(result["ok"])
        self.assertIsNone(box)


if __name__ == "__main__":
    unittest.main()

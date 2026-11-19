"""Offline consumer regressions over real localhost HTTP attempts and transport failures."""
import json
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import Mock, patch

import core
import loadlab_engine as eng
import loadlab_metrics as metrics


class AttemptEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.real_sleep = time.sleep
        self.seen = []
        self.seen_lock = threading.Lock()
        self.route = lambda _method, _path, _body, _ordinal: (200, {"ok": True})
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def handle_call(self):
                payload = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                body = json.loads(payload) if payload else None
                with owner.seen_lock:
                    owner.seen.append((self.command, self.path, body))
                    ordinal = sum(row[1] == self.path for row in owner.seen)
                code, answer = owner.route(self.command, self.path, body, ordinal)
                if code is None:
                    # A real accepted socket closes without an HTTP response.
                    self.close_connection = True
                    return
                data = json.dumps(answer).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # A deadline test deliberately closes its accepted socket.

            do_GET = handle_call
            do_POST = handle_call

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.server_thread.start()
        self.addCleanup(self.close_server)
        self.tap = eng.Tap()
        self.ctx = self.tap.wrap(core.Ctx(core.Target(
            "loopback", f"http://127.0.0.1:{self.server.server_port}", "fixture-secret-key"), "ll-attempts"), "load")

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.server_thread.join()

    def evidence(self, start=1, end=10**12, source="load"):
        with self.tap.lock:
            records = self.tap.scopes[source]
            return metrics.request_evidence(records["logical"], start, end, source=source,
                                            attempts=records["attempts"], waits=records["waits"],
                                            observer_coverage=records)

    def short_sleep(self, _requested):
        self.real_sleep(.003)

    def test_transient_refusals_remain_visible_after_final_success_with_measured_waits(self):
        for refusal in (429, 503):
            with self.subTest(refusal=refusal):
                self.route = lambda _m, _p, _b, n: (refusal if n == 1 else 200, {"ok": True})
                self.tap = eng.Tap()
                self.ctx = self.tap.wrap(core.Ctx(self.ctx.t, "ll-attempts"), "load")
                path = f"/transient-{refusal}?token=fixture-query-secret"
                started = time.time()
                adjusted_started = core.clock()
                with patch.object(core.time, "sleep", side_effect=self.short_sleep) as sleeper:
                    result = self.ctx.req("GET", path)
                ended = time.time()
                adjusted_ms = (core.clock() - adjusted_started) * 1000
                self.assertEqual(len(result), 3)
                self.assertEqual(result[0], 200)
                sleeper.assert_called_once_with(1.5)
                import checks_continuity as cc
                with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
                    run = eng.Run({"target": "lane", "duration_s": 30, "warmup_s": 0, "recovery_s": 0,
                                   "reps": 3, "workflows": [], "checks": [],
                                   "load": [{"gen": "C8", "intensity": .6, "level": "knee"}]}, "ll-http-summary")
                    try:
                        run.tap = self.tap
                        run.t_run0, run.t_run1 = started, ended
                        ev = run._summary(cc, {}, {}, {}, {"leaked": 0, "unverified": []}, None)["evidence"]["requests"]
                    finally:
                        run.rd.close()
                self.assertEqual(ev["n"], 1)
                self.assertEqual(ev["outcomes"]["2xx"], 1)
                self.assertEqual(ev["outcomes"][str(refusal)], 0)
                attempts = ev["attempts"]
                self.assertEqual(attempts["availability"], "observed")
                self.assertEqual(attempts["n"], 2)
                self.assertEqual(attempts["outcomes"][str(refusal)], 1)
                self.assertEqual(attempts["outcomes"]["2xx"], 1)
                self.assertEqual(attempts["latency_ms"]["n"], 2)
                self.assertEqual(ev["retries"]["decisions_n"], 1)
                self.assertEqual(ev["retries"]["by_status"][str(refusal)], 1)
                waits = ev["retries"]["waits"]
                self.assertEqual(waits["completed_n"], 1)
                self.assertEqual(waits["requested_ms"]["p50_ms"], 1500)
                self.assertGreater(waits["actual_ms"]["p50_ms"], 0)
                self.assertLess(waits["actual_ms"]["p50_ms"], 1500)
                records = self.tap.scopes["load"]
                self.assertEqual([r["attempt"] for r in records["attempts"]], [1, 2])
                recorded = json.dumps(records["attempts"] + records["waits"])
                for secret in ("fixture-secret-key", "fixture-query-secret", path, "Authorization"):
                    self.assertNotIn(secret, recorded)
                if refusal == 429:
                    self.assertEqual(self.ctx.rate_limited[0], 1)
                    self.assertGreaterEqual(adjusted_ms, 0)
                    self.assertGreater(self.ctx.rate_limited[1], 0)
                    self.assertLessEqual(self.ctx.rate_limited[1], (ended - started) * 1000)

    def test_interrupted_core_retry_excludes_only_consumed_time_with_and_without_observer(self):
        from dynamic_cases import Guard, Incomplete
        self.route = lambda *_args: (429, {"code": "rate_limited"})
        for observed in (True, False):
            with self.subTest(observed=observed):
                ctx = self.ctx if observed else core.Ctx(self.ctx.t, "unobserved")
                path = f"/expired-retry-{observed}"
                ctx._case_guard = Guard(time.monotonic() + .2)
                started, adjusted_started = time.perf_counter(), core.clock()
                with self.assertRaises(Incomplete) as error:
                    ctx.req("GET", path)
                adjusted_ms = (core.clock() - adjusted_started) * 1000
                wall_ms = (time.perf_counter() - started) * 1000
                self.assertEqual(error.exception.category, "deadline")
                self.assertGreaterEqual(adjusted_ms, 0)
                self.assertGreater(ctx.rate_limited[1], 0)
                self.assertLessEqual(ctx.rate_limited[1], wall_ms)
                self.assertEqual(ctx.rate_limited[0], 1)
                self.assertEqual(sum(row[1] == path for row in self.seen), 1)

    def test_interrupted_raw_retry_excludes_only_consumed_time(self):
        import gutil
        from dynamic_cases import Guard, Incomplete
        self.route = lambda *_args: (429, {"code": "rate_limited"})
        self.ctx._case_guard = Guard(time.monotonic() + .2)
        started, adjusted_started = time.perf_counter(), core.clock()
        with self.assertRaises(Incomplete) as error:
            gutil.raw(self.ctx, "GET", "/expired-raw")
        adjusted_ms = (core.clock() - adjusted_started) * 1000
        wall_ms = (time.perf_counter() - started) * 1000
        self.assertEqual(error.exception.category, "deadline")
        self.assertGreaterEqual(adjusted_ms, 0)
        self.assertGreater(self.ctx.rate_limited[1], 0)
        self.assertLessEqual(self.ctx.rate_limited[1], wall_ms)
        self.assertEqual(self.ctx.rate_limited[0], 1)
        self.assertEqual(len(self.seen), 1)

    def test_interrupted_metadata_wait_cannot_exclude_its_unconsumed_delay(self):
        import checks_meta
        import urllib.error
        responses = []
        open_response = checks_meta._OPENER.open

        def observe_response(*args, **kwargs):
            try:
                return open_response(*args, **kwargs)
            except urllib.error.HTTPError as error:
                responses.append(error)
                self.addCleanup(error.close)
                raise
        self.route = lambda *_args: (429, {"code": "rate_limited"})

        def interrupt_wait(_requested):
            self.real_sleep(.025)
            raise InterruptedError("owned wait interrupt")

        started, adjusted_started = time.perf_counter(), core.clock()
        with patch.object(checks_meta._OPENER, "open", side_effect=observe_response), \
             patch.object(checks_meta, "time", SimpleNamespace(
                 perf_counter=time.perf_counter, sleep=interrupt_wait)):
            with self.assertRaises(InterruptedError):
                checks_meta._http(self.ctx, "GET", "/interrupted-metadata")
        adjusted_ms = (core.clock() - adjusted_started) * 1000
        wall_ms = (time.perf_counter() - started) * 1000
        self.assertGreaterEqual(adjusted_ms, 0)
        self.assertGreater(self.ctx.rate_limited[1], 0)
        self.assertLessEqual(self.ctx.rate_limited[1], wall_ms)
        self.assertEqual(self.ctx.rate_limited[0], 1)
        self.assertEqual(len(self.seen), 1)
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].closed)

    def test_cancelled_retry_excludes_no_unspent_backoff(self):
        from dynamic_cases import Guard, Incomplete
        cancel = threading.Event()
        self.ctx._case_guard = Guard(time.monotonic() + 2, cancel=cancel)

        def route(*_args):
            cancel.set()
            return 429, {"code": "rate_limited"}

        self.route = route
        started, adjusted_started = time.perf_counter(), core.clock()
        with self.assertRaises(Incomplete) as error:
            self.ctx.req("GET", "/cancelled-retry")
        adjusted_ms = (core.clock() - adjusted_started) * 1000
        wall_ms = (time.perf_counter() - started) * 1000
        self.assertEqual(error.exception.category, "cancelled")
        self.assertGreaterEqual(adjusted_ms, 0)
        self.assertGreater(self.ctx.rate_limited[1], 0)
        self.assertLessEqual(self.ctx.rate_limited[1], wall_ms)
        self.assertEqual(self.ctx.rate_limited[0], 1)
        self.assertEqual(len(self.seen), 1)

    def test_retry_time_does_not_reduce_an_independent_threads_elapsed_time(self):
        from dynamic_cases import Guard, Incomplete
        entered = threading.Event()
        worker_ctx = core.Ctx(self.ctx.t, "retry-worker")
        outcomes, errors = {}, []

        def route(_method, path, _body, _ordinal):
            if path == "/worker-retry":
                entered.set()
                return 429, {"code": "rate_limited"}
            return 200, {"independent": True}

        def run_retry():
            worker_ctx._case_guard = Guard(time.monotonic() + .2)
            started, adjusted_started = time.perf_counter(), core.clock()
            try:
                worker_ctx.req("GET", "/worker-retry")
                outcomes["category"] = "unexpected success"
            except Incomplete as error:
                outcomes["category"] = error.category
            except Exception as error:
                errors.append(error)
            outcomes["adjusted_ms"] = (core.clock() - adjusted_started) * 1000
            outcomes["wall_ms"] = (time.perf_counter() - started) * 1000

        self.route = route
        started, adjusted_started = time.perf_counter(), core.clock()
        worker = threading.Thread(target=run_retry)
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            self.assertEqual(self.ctx.req("GET", "/independent")[:2], (200, {"independent": True}))
        finally:
            worker.join(2)
        adjusted_ms = (core.clock() - adjusted_started) * 1000
        wall_ms = (time.perf_counter() - started) * 1000
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(outcomes["category"], "deadline")
        self.assertGreaterEqual(outcomes["adjusted_ms"], 0)
        self.assertGreater(worker_ctx.rate_limited[1], 0)
        self.assertLessEqual(worker_ctx.rate_limited[1], outcomes["wall_ms"])
        self.assertGreaterEqual(adjusted_ms, wall_ms * .75)
        self.assertEqual(self.ctx.rate_limited, [0, 0.0])

    def test_real_case_refusal_and_victim_retry_never_become_load_traffic(self):
        self.route = lambda _m, path, _b, n: (
            429 if path == "/case-refused" else 503 if path == "/victim-retry" and n == 1 else 200, {})
        case = self.tap.wrap(core.Ctx(self.ctx.t, "ll-case"), "case")
        victim = self.tap.wrap(core.Ctx(self.ctx.t, "ll-victim"), "victim")
        downstream = Mock()
        started = time.time()
        self.assertEqual(self.ctx.req("GET", "/load-ok")[0], 200)
        self.assertEqual(case.req("GET", "/case-refused", retry_429=False, _observe=downstream)[0], 429)
        with patch.object(core.time, "sleep", side_effect=self.short_sleep) as sleeper:
            self.assertEqual(victim.req("GET", "/victim-retry")[0], 200)
        ended = time.time()
        sleeper.assert_called_once_with(1.5)
        downstream.assert_called_once()
        self.assertEqual(downstream.call_args.args[0]["code"], 429)
        import checks_continuity as cc
        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
            run = eng.Run({"target": "lane", "duration_s": 30, "warmup_s": 0, "recovery_s": 0,
                           "reps": 3, "workflows": [], "checks": [], "load": []}, "ll-scopes")
            try:
                run.tap = self.tap
                run.t_run0, run.t_run1 = started, ended
                summary = run._summary(cc, {}, {}, {}, {"leaked": 0, "unverified": []}, None)
            finally:
                run.rd.close()
        evidence = summary["evidence"]
        scopes = evidence["request_scopes"]
        self.assertEqual(set(scopes), {"load", "case", "victim"})
        self.assertEqual(evidence["requests"], scopes["load"])
        self.assertEqual(summary["load"]["measured_requests"], 1)
        self.assertEqual(summary["load"]["shed_pct"], 0)
        self.assertEqual(scopes["load"]["outcomes"]["429"], 0)
        self.assertEqual(scopes["load"]["attempts"]["outcomes"]["503"], 0)
        self.assertEqual(scopes["load"]["retries"]["decisions_n"], 0)
        self.assertEqual(scopes["case"]["outcomes"]["429"], 1)
        self.assertEqual(scopes["case"]["attempts"]["outcomes"]["429"], 1)
        self.assertEqual(scopes["case"]["retries"]["decisions_n"], 0)
        self.assertEqual(scopes["victim"]["n"], 1)
        self.assertEqual(scopes["victim"]["outcomes"]["2xx"], 1)
        self.assertEqual(scopes["victim"]["attempts"]["n"], 2)
        self.assertEqual(scopes["victim"]["attempts"]["outcomes"]["503"], 1)
        self.assertEqual(scopes["victim"]["attempts"]["outcomes"]["2xx"], 1)
        self.assertEqual(scopes["victim"]["retries"]["decisions_n"], 1)
        self.assertEqual(scopes["victim"]["retries"]["waits"]["completed_n"], 1)
        self.assertEqual(len(self.seen), 4)
        for source, scoped in scopes.items():
            self.assertEqual(scoped["source"], source)
            self.assertIn(f"source={source!r}", scoped["scope"])
            self.assertIn("not all-traffic", scoped["scope"])
            self.assertEqual([scoped["window"]["start"], scoped["window"]["end"]], [started, ended])
            self.assertEqual(scoped["attempts"]["coverage"]["contexts_with_observer_n"], 1)
            self.assertEqual(scoped["attempts"]["coverage"]["logical_calls_without_observer_n"], 0)
            self.assertIsNone(scoped["correctness_goodput_per_s"])

    def test_case_retry_keeps_both_attempts_in_case_scope(self):
        self.route = lambda _m, _p, _b, n: (503 if n == 1 else 200, {})
        case = self.tap.wrap(core.Ctx(self.ctx.t, "ll-case"), "case")
        with patch.object(core.time, "sleep", side_effect=self.short_sleep):
            self.assertEqual(case.req("GET", "/case-retry")[0], 200)
        scoped = self.evidence(source="case")
        self.assertEqual(scoped["n"], 1)
        self.assertEqual(scoped["outcomes"]["2xx"], 1)
        self.assertEqual(scoped["attempts"]["n"], 2)
        self.assertEqual(scoped["attempts"]["outcomes"]["503"], 1)
        self.assertEqual(scoped["retries"]["decisions_n"], 1)
        self.assertEqual(self.evidence()["n"], 0)
        self.assertEqual(self.evidence()["attempts"]["n"], 0)

    def test_exhausted_retries_still_have_six_real_attempts_and_five_waits(self):
        for refusal in (429, 503):
            with self.subTest(refusal=refusal):
                self.route = lambda *_args: (refusal, {"refused": True})
                self.tap = eng.Tap()
                self.ctx = self.tap.wrap(core.Ctx(self.ctx.t, "ll-attempts"), "load")
                before = len(self.seen)
                with patch.object(core.time, "sleep", side_effect=self.short_sleep) as sleeper:
                    code, body, _ms = self.ctx.req("GET", f"/exhausted-{refusal}")
                self.assertEqual((code, body), (refusal, {"refused": True}))
                self.assertEqual(len(self.seen) - before, 6)
                self.assertEqual([call.args[0] for call in sleeper.call_args_list], [1.5, 3, 4.5, 6, 7.5])
                ev = self.evidence()
                self.assertEqual(ev["n"], 1)
                self.assertEqual(ev["attempts"]["n"], 6)
                self.assertEqual(ev["attempts"]["outcomes"][str(refusal)], 6)
                self.assertEqual(ev["retries"]["decisions_n"], 5)
                self.assertEqual(ev["retries"]["waits"]["completed_n"], 5)
                self.assertFalse(self.tap.scopes["load"]["attempts"][-1]["retry"])

    def test_retry_disable_flags_are_independent(self):
        for refusal, flags in ((429, {"retry_503": False}), (503, {"retry_429": False})):
            with self.subTest(refusal=refusal):
                self.route = lambda _m, _p, _b, n: (refusal if n == 1 else 200, {})
                before = len(self.seen)
                with patch.object(core.time, "sleep", side_effect=self.short_sleep):
                    self.assertEqual(self.ctx.req("GET", f"/independent-{refusal}", **flags)[0], 200)
                self.assertEqual(len(self.seen) - before, 2)

    def test_disabled_retries_record_terminal_refusals_without_waits(self):
        self.route = lambda _m, path, _b, _n: (429 if path == "/429" else 503, {})
        with patch.object(core.time, "sleep", side_effect=AssertionError("retry disabled")):
            for code in (429, 503):
                self.assertEqual(self.ctx.req("GET", f"/{code}", retry_429=False, retry_503=False)[0], code)
        ev = self.evidence()
        self.assertEqual(len(self.seen), 2)
        self.assertEqual(ev["attempts"]["n"], 2)
        self.assertEqual(ev["retries"]["decisions_n"], 0)
        self.assertEqual(ev["retries"]["waits"]["completed_n"], 0)
        self.assertEqual(ev["retries"]["waits"]["overlap_actual_ms"], 0)

    def test_real_transport_failure_is_known_failure_not_missing_evidence(self):
        self.route = lambda *_args: (None, None)
        with patch.object(core.time, "sleep", side_effect=AssertionError("transport must not retry")):
            self.assertEqual(self.ctx.req("GET", "/disconnect")[0], 0)
        ev = self.evidence()
        self.assertEqual(len(self.seen), 1)
        self.assertEqual(ev["outcomes"]["transport"], 1)
        self.assertEqual(ev["attempts"]["availability"], "observed")
        self.assertEqual(ev["attempts"]["n"], 1)
        self.assertEqual(ev["attempts"]["outcomes"]["transport"], 1)
        self.assertEqual(ev["retries"]["decisions_n"], 0)

    def test_concurrent_calls_keep_attempt_numbers_operations_and_waits_separate(self):
        self.route = lambda _m, _p, _b, n: (503 if n == 1 else 200, {})
        barrier = threading.Barrier(2)
        results, errors = [], []

        def sleeper(_requested):
            barrier.wait(timeout=5)
            self.real_sleep(.003)

        def worker(method, path):
            try:
                results.append(self.ctx.req(method, path))
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=("GET", "/v1/templates")),
                   threading.Thread(target=worker, args=("POST", "/v1/sandboxes/sbx_fixture/exec"))]
        with patch.object(core.time, "sleep", side_effect=sleeper):
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(errors, [])
        self.assertEqual([row[0] for row in results], [200, 200])
        grouped = {}
        for row in self.tap.scopes["load"]["attempts"]:
            grouped.setdefault(row["call_id"], []).append(row)
        self.assertEqual(len(grouped), 2)
        self.assertEqual({rows[0]["op"] for rows in grouped.values()}, {"template", "exec"})
        for call_id, rows in grouped.items():
            self.assertEqual([r["attempt"] for r in rows], [1, 2])
            self.assertEqual([r["code"] for r in rows], [503, 200])
            self.assertEqual(len({r["op"] for r in rows}), 1)
            waits = [r for r in self.tap.scopes["load"]["waits"] if r["call_id"] == call_id]
            self.assertEqual(len(waits), 1)
            self.assertEqual(waits[0]["op"], rows[0]["op"])
        ev = self.evidence()
        self.assertEqual(ev["n"], 2)
        self.assertEqual(ev["attempts"]["n"], 4)
        self.assertEqual(ev["retries"]["waits"]["completed_n"], 2)

    def test_attempt_is_published_before_logical_completion_and_wait_overlap_is_clipped(self):
        self.route = lambda _m, _p, _b, n: (503 if n == 1 else 200, {})
        sleeping, release = threading.Event(), threading.Event()
        results = []

        def sleeper(_requested):
            sleeping.set()
            if not release.wait(timeout=5):
                raise RuntimeError("fixture wait timed out")

        start = time.time()
        worker = threading.Thread(target=lambda: results.append(self.ctx.req("GET", "/boundary")))
        try:
            with patch.object(core.time, "sleep", side_effect=sleeper):
                worker.start()
                self.assertTrue(sleeping.wait(timeout=5))
                self.real_sleep(.01)
                end = time.time()
                ev = self.evidence(start, end)
                self.assertEqual(ev["n"], 0)
                self.assertEqual(ev["attempts"]["n"], 1)
                self.assertEqual(ev["attempts"]["outcomes"]["503"], 1)
                self.assertEqual(ev["retries"]["decisions_n"], 1)
                self.assertEqual(ev["retries"]["waits"]["overlap_n"], 0)
                self.real_sleep(.01)
                release.set()
                worker.join(timeout=5)
        finally:
            release.set()
            worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(results[0][0], 200)
        ev = self.evidence(start, end)
        self.assertEqual(ev["n"], 0)
        self.assertEqual(ev["attempts"]["n"], 1)
        self.assertEqual(ev["attempts"]["outcomes"]["2xx"], 0)
        waits = ev["retries"]["waits"]
        self.assertEqual(waits["completed_n"], 0)
        self.assertEqual(waits["actual_ms"]["n"], 0)
        self.assertEqual(waits["overlap_n"], 1)
        self.assertEqual(waits["cross_boundary_n"], 1)
        self.assertGreater(waits["overlap_actual_ms"], 0)
        self.assertLess(waits["overlap_actual_ms"], self.tap.scopes["load"]["waits"][0]["elapsed_ms"])

    def test_tapped_create_keeps_tagging_and_cleanup_hook_registration(self):
        self.route = lambda *_args: (201, {"id": "sbx_fixture"})
        body = {"template": "fixture", "metadata": {"caller": "kept"}}
        born = Mock()
        with patch.object(core, "BORN_HOOK", born):
            result = self.ctx.req("POST", "/v1/sandboxes", body)
        self.assertEqual(len(result), 3)
        self.assertEqual(result[0], 201)
        born.assert_called_once_with(self.ctx, "sbx_fixture")
        sent = self.seen[0][2]
        self.assertEqual(sent["metadata"], {"caller": "kept", "giga_run": "ll-attempts"})
        self.assertTrue(sent["name"].startswith("ll-attempts-"))
        self.assertEqual(body, {"template": "fixture", "metadata": {"caller": "kept"}})
        self.assertEqual(self.evidence()["attempts"]["by_operation"]["create"]["n"], 1)

    def test_slow_request_separates_actual_sleep_from_residual_client_wait(self):
        self.route = lambda _m, _p, _b, n: (503 if n == 1 else 200, {})
        self.tap.SLOW_MS = 0
        self.tap.on_slow = Mock()
        with patch.object(core.time, "sleep", side_effect=self.short_sleep):
            self.ctx.req("GET", "/slow")
        event = self.tap.on_slow.call_args.kwargs
        self.assertEqual(event["requested_retry_wait_ms"], 1500)
        self.assertEqual(event["backoff_ms"], round(self.tap.scopes["load"]["waits"][0]["elapsed_ms"]))
        self.assertIn("client_wait_ms", event)
        self.assertLess(event["backoff_ms"], event["requested_retry_wait_ms"])

    def test_wait_state_forward_wall_step_does_not_reject_a_real_transition(self):
        first_read, ready = threading.Event(), threading.Event()

        def route(*_args):
            state = "running" if ready.is_set() else "pending"
            first_read.set()
            return 200, {"state": state}

        def transition():
            if first_read.wait(2):
                ready.set()

        self.route = route
        worker = threading.Thread(target=transition)
        worker.start()
        calls = [0]

        def stepped_wall():
            calls[0] += 1
            return time.time() + (30 if calls[0] > 1 else 0)

        clocks = SimpleNamespace(time=stepped_wall, monotonic=time.monotonic,
                                 perf_counter=time.perf_counter, sleep=self.real_sleep)
        try:
            with patch.object(core, "time", clocks):
                self.assertEqual(self.ctx.wait_state("sbx_fixture", {"running"}, timeout=1, step=.01),
                                 "running")
        finally:
            first_read.set()
            worker.join(2)
        self.assertFalse(worker.is_alive())

    def test_wait_state_late_running_response_cannot_pass_or_poison_the_next_request(self):
        def route(*_args):
            self.real_sleep(.12)
            return 200, {"state": "running"}

        self.route = route
        with self.assertRaises(core.Fail):
            self.ctx.wait_state("sbx_fixture", {"running"}, timeout=.03, step=.01)
        self.assertEqual(self.ctx.req("GET", "/after-wait", timeout=1)[1], {"state": "running"})

    def test_wait_state_retry_wait_cannot_outlive_its_budget_but_funded_retry_still_succeeds(self):
        self.route = lambda _m, _p, _b, n: (429, {"code": "rate_limited"}) if n == 1 else (200, {"state": "running"})
        with self.assertRaises(core.Fail):
            self.ctx.wait_state("sbx_short", {"running"}, timeout=.04, step=.01)
        self.assertEqual(sum(path == "/v1/sandboxes/sbx_short" for _, path, _ in self.seen), 1)
        self.assertEqual(self.ctx.wait_state("sbx_funded", {"running"}, timeout=3, step=.01), "running")

    def test_wait_state_preserves_parent_cancellation_instead_of_accepting_ready(self):
        from dynamic_cases import Guard, Incomplete
        cancel = threading.Event()
        self.ctx._case_guard = Guard(time.monotonic() + 2, cancel=cancel)

        def route(*_args):
            cancel.set()
            return 200, {"state": "running"}

        self.route = route
        with self.assertRaises(Incomplete) as error:
            self.ctx.wait_state("sbx_fixture", {"running"}, timeout=1)
        self.assertEqual(error.exception.category, "cancelled")
        independent = core.Ctx(self.ctx.t, "independent")
        self.assertEqual(independent.req("GET", "/independent")[1], {"state": "running"})

    def test_concurrent_wait_deadlines_do_not_constrain_an_independent_client(self):
        entered, release = threading.Event(), threading.Event()
        short = core.Ctx(self.ctx.t, "short")
        long = core.Ctx(self.ctx.t, "long")
        outcomes, errors = {}, []

        def route(_method, path, _body, _ordinal):
            if path.endswith("/sbx_short"):
                entered.set()
                if not release.wait(2):
                    raise TimeoutError("short response not released")
            else:
                self.real_sleep(.3)
            return 200, {"state": "running"}

        def wait_short():
            try:
                outcomes["short"] = short.wait_state("sbx_short", {"running"}, timeout=.2)
            except core.Fail:
                outcomes["short"] = "expired"
            except Exception as error:
                errors.append(error)

        self.route = route
        worker = threading.Thread(target=wait_short)
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            outcomes["long"] = long.wait_state("sbx_long", {"running"}, timeout=1)
        finally:
            release.set()
            worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(outcomes, {"short": "expired", "long": "running"})



class MissingAttemptEvidenceTests(unittest.TestCase):
    def test_source_registry_is_bounded_and_rewrapping_preserves_original_identity(self):
        tap = eng.Tap()
        client = tap.wrap(SimpleNamespace(req=Mock(return_value=(429, {}, 1))), "case")
        original = client.req
        self.assertIs(tap.wrap(client, "load"), client)
        self.assertIs(client.req, original)
        client.req("GET", "/refused")
        self.assertEqual(set(tap.scopes), {"case"})
        self.assertEqual(tap.scopes["case"]["unobserved_contexts"], 1)
        self.assertEqual(tap.scopes["case"]["logical"][0][2], 429)
        with self.assertRaises(ValueError):
            tap.wrap(SimpleNamespace(req=Mock()), "case-id-unbounded")
        self.assertEqual(set(tap.scopes), {"case"})

    def test_empty_attempt_arrays_without_observer_coverage_are_unavailable(self):
        ev = metrics.request_evidence([], 100, 110, source="case", attempts=[], waits=[])
        self.assertEqual(ev["availability"], "no_observations")
        self.assertEqual(ev["attempts"]["availability"], "unavailable")
        self.assertIsNone(ev["attempts"]["n"])
        self.assertIsNone(ev["retries"]["decisions_n"])
        self.assertIsNone(ev["retries"]["waits"]["completed_n"])

    def test_logical_wall_elapsed_uses_monotonic_clock_not_wall_timestamp_difference(self):
        tap = eng.Tap()
        client = tap.wrap(SimpleNamespace(req=Mock(return_value=(200, {}, 1))), "load")
        with patch.object(eng.time, "time", side_effect=[106, 105]), \
             patch.object(eng.time, "perf_counter", side_effect=[10, 10.025]):
            client.req("GET", "/legacy")
        ev = metrics.request_evidence(tap.scopes["load"]["logical"], 100, 110)
        self.assertEqual(ev["n"], 1)
        self.assertEqual(ev["latency"]["all"]["wall_ms"]["p50_ms"], 25)

    def test_legacy_rows_and_untapped_clients_do_not_invent_zero_attempts(self):
        for rows in ([(105, "read", 503, 10, 9)], [(105, "read", 0, 10, None)]):
            with self.subTest(rows=rows):
                ev = metrics.request_evidence(rows, 100, 110)
                self.assertEqual(ev["n"], 1)
                self.assertEqual(ev["attempts"]["availability"], "unavailable")
                self.assertIsNone(ev["attempts"]["n"])
                self.assertIsNone(ev["attempts"]["outcomes"])
                self.assertIsNone(ev["retries"]["decisions_n"])
                self.assertIsNone(ev["retries"]["waits"]["completed_n"])
        tap = eng.Tap()
        client = tap.wrap(SimpleNamespace(req=Mock(return_value=(503, {}, 1))), "load")
        client.req("GET", "/legacy")
        records = tap.scopes["load"]
        ev = metrics.request_evidence(records["logical"], 1, 10**12,
                                      attempts=records["attempts"], waits=records["waits"],
                                      observer_coverage=records)
        self.assertEqual(ev["attempts"]["availability"], "unavailable")
        self.assertIsNone(ev["attempts"]["n"])
        self.assertEqual(ev["attempts"]["coverage"]["logical_calls_without_observer_n"], 1)

    def test_known_cross_boundary_wait_survives_missing_logical_observation(self):
        attempts = [{"kind": "attempt", "attempt": 1, "start": 98, "end": 99,
                     "code": 503, "elapsed_ms": 1000, "retry": True, "call_id": 1, "op": "read"}]
        waits = [{"kind": "wait", "attempt": 1, "start": 99, "end": 111,
                  "code": 503, "elapsed_ms": 12000, "requested_ms": 1500, "call_id": 1, "op": "read"}]
        ev = metrics.request_evidence([(105, "read", 503, 10, 9)], 100, 110,
                                      attempts=attempts, waits=waits)
        self.assertEqual(ev["attempts"]["availability"], "partial")
        self.assertEqual(ev["attempts"]["n"], 0)
        self.assertEqual(ev["retries"]["decisions_n"], 0)
        wait = ev["retries"]["waits"]
        self.assertEqual(wait["availability"], "partial")
        self.assertEqual(wait["completed_n"], 0)
        self.assertEqual(wait["overlap_n"], 1)
        self.assertEqual(wait["cross_boundary_n"], 1)
        self.assertEqual(wait["overlap_actual_ms"], 10000)

    def test_mixed_observation_is_partial_and_exact_window_end_is_excluded(self):
        rows = [(105, "read", 200, 10, 9, True), (106, "read", 503, 10, 9)]
        attempts = [{"kind": "attempt", "attempt": 1, "start": 104, "end": 105,
                     "code": 200, "elapsed_ms": 1000, "retry": False, "call_id": 1, "op": "read"},
                    {"kind": "attempt", "attempt": 1, "start": 109, "end": 110,
                     "code": 503, "elapsed_ms": 1000, "retry": True, "call_id": 2, "op": "read"}]
        ev = metrics.request_evidence(rows, 100, 110, attempts=attempts, waits=[])
        self.assertEqual(ev["attempts"]["availability"], "partial")
        self.assertEqual(ev["attempts"]["n"], 1)
        self.assertEqual(ev["attempts"]["outcomes"]["503"], 0)
        self.assertEqual(ev["retries"]["decisions_n"], 0)
        self.assertEqual(ev["attempts"]["coverage"]["logical_calls_with_observer_n"], 1)
        self.assertEqual(ev["attempts"]["coverage"]["logical_calls_without_observer_n"], 1)


if __name__ == "__main__":
    unittest.main()

"""Offline controller HTTP regressions; no live bench or tenant access."""
import contextlib
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import core
import loadlab
import loadlab_engine as eng


class HTTPFixture(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.tmp = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.base = Path(self.tmp)
        self.root = self.base / "campaign"
        self.root.mkdir()
        self.token = self.base / "viewer.token"
        self.token.write_text("offline-viewer-token\n")
        self.token.chmod(0o640)  # read-only startup must not even chmod this file
        self.owner = self.base / "lane.owner"
        self.owner.write_text("loadlab-ll-dead pid=99999999\n")
        (self.root / "audit.jsonl").write_text('{"action":"existing"}\n')
        self.spec = {"target": "lane", "label": "fixture evidence", "duration_s": 30,
                     "workflows": [], "checks": [], "reps": 3,
                     "load": [{"gen": "C8", "intensity": 0.3}]}
        self.summary = {"id": "ll-done", "running_s": 30, "state_loss": 0,
                        "cleanup": {"leaked": 0}, "load": {"measured_requests": 42,
                        "achieved_ops_s": 1.4, "generators": {
                            "C8": {"status": "started", "rounds": 3, "ops": 42}}}}
        self.make_run("ll-done", {"state": "done", "started": 100}, self.summary)
        self.make_run("ll-dead", {"state": "running", "started": 100,
                                 "summary": {"state_loss": 1, "state_loss_detail": ["wrong file bytes"]}})
        self.make_run("ll-live", {"state": "running", "started": 100})
        self.make_run("ll-queued", {"state": "queued"})
        for name, value in (("ROOT", str(self.root)), ("TOKEN_FILE", str(self.token)),
                            ("AUDIT", str(self.root / "audit.jsonl")), ("READ_ONLY", False),
                            ("_CATALOG", {"t": 0, "v": None}),
                            ("READS", loadlab.Bucket(20, 1000)), ("WRITES", loadlab.Bucket(1, 1000))):
            self.stack.enter_context(patch.object(loadlab, name, value))
        self.stack.enter_context(patch.object(loadlab.Handler, "token", ""))
        self.stack.enter_context(patch.object(eng, "TARGETS", {
            "lane": ("lane", str(self.base / "lane.lock"), str(self.owner), "large", 8.0)}))
        self.stack.enter_context(patch.dict(os.environ, {"GIGA_TARGETS": str(self.base / "no-target-keys.json")}))
        self.reaper = self.stack.enter_context(patch.object(eng, "reap_run", side_effect=AssertionError("tenant cleanup forbidden")))
        self.tenant = self.stack.enter_context(patch.object(core.Ctx, "req", side_effect=AssertionError("tenant request forbidden")))
        self.real_subprocess_run = loadlab.subprocess.run
        self.commands = self.stack.enter_context(patch.object(loadlab.subprocess, "run", side_effect=self.runtime))
        self.recoverer = self.stack.enter_context(patch.object(loadlab, "recoverer"))
        self.scheduler = self.stack.enter_context(patch.object(loadlab, "scheduler"))

    def make_run(self, rid, status, summary=None):
        directory = self.root / rid
        directory.mkdir()
        (directory / "spec.json").write_text(json.dumps(self.spec))
        (directory / "status.json").write_text(json.dumps({"id": rid, "target": "lane", **status}))
        if summary is not None:
            (directory / "summary.json").write_text(json.dumps(summary))
        (directory / "series.jsonl").write_text('{"t":101,"load":{"ops_s":1.4}}\npartial writer record')
        (directory / "events.jsonl").write_text('{"t":102,"kind":"check","detail":"byte comparison passed"}\n')

    @staticmethod
    def is_registry_export(args):
        return (len(args) == 4 and Path(args[0]).name == "bun"
                and args[1:] == ["--no-env-file", "tests/test.ts", "inventory"])

    def runtime(self, args, **kwargs):
        if args[:2] == ["systemctl", "is-active"]:
            return SimpleNamespace(stdout="active\n" if "ll-live" in args[-1] else "inactive\n", returncode=0)
        if self.is_registry_export(args):
            return self.real_subprocess_run(args, **kwargs)
        raise AssertionError(f"external mutation forbidden: {args[0]}")

    def snapshot(self):
        return {str(p.relative_to(self.base)): (p.read_bytes(), p.stat().st_mtime_ns, p.stat().st_mode)
                if p.is_file() else None for p in self.base.rglob("*")}

    @contextlib.contextmanager
    def serve(self, read_only=True):
        # Exercise the actual CLI startup and actual threaded HTTP server, including worker policy.
        server_type = loadlab.ThreadingHTTPServer
        ready = threading.Event()
        servers, errors = [], []

        def create_server(*args, **kwargs):
            server = server_type(*args, **kwargs)
            servers.append(server)
            ready.set()
            return server

        def start():
            try:
                loadlab.main()
            except BaseException as error:
                errors.append(error)
                ready.set()

        argv = ["loadlab.py", "--bind", "127.0.0.1", "--port", "0"]
        if read_only:
            argv.append("--read-only")
        with patch.object(loadlab.sys, "argv", argv), \
             patch.object(loadlab, "ThreadingHTTPServer", side_effect=create_server), \
             patch("builtins.print"):
            thread = threading.Thread(target=start, daemon=True)
            thread.start()
            try:
                self.assertTrue(ready.wait(5), "HTTP startup timed out")
                if errors:
                    raise errors[0]
                self.port = servers[0].server_port
                self.assertEqual(self.request("GET", "/health", token=None), (200, {"ok": True}))
                yield
            finally:
                if servers:
                    servers[0].shutdown()
                    servers[0].server_close()
                thread.join(5)
                self.assertFalse(thread.is_alive(), "HTTP server did not stop")
            self.assertEqual(errors, [])

    def request(self, method, path, body=None, token="offline-viewer-token", headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        hdr = dict(headers or {})
        if token is not None:
            hdr["Authorization"] = "Bearer " + token
        try:
            connection.request(method, path, body=body, headers=hdr)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def assert_no_mutations(self, before):
        self.assertEqual(self.snapshot(), before)
        self.recoverer.assert_not_called()
        self.scheduler.assert_not_called()
        self.reaper.assert_not_called()
        self.tenant.assert_not_called()
        self.assertTrue(all(call.args[0][:2] == ["systemctl", "is-active"]
                            or self.is_registry_export(call.args[0])
                            for call in self.commands.call_args_list))


class ReadOnlyHTTPTests(HTTPFixture):
    def test_authenticated_catalog_runs_details_series_events_and_compare_preserve_evidence(self):
        before = self.snapshot()
        with self.serve():
            code, cat = self.request("GET", "/v1/catalog")
            self.assertEqual(code, 200)
            self.assertTrue(cat["read_only"])
            self.assertEqual(cat["targets"][0]["holder"], self.owner.read_text().strip())
            code, listing = self.request("GET", "/v1/runs")
            self.assertEqual(code, 200)
            by_id = {row["id"]: row for row in listing["runs"]}
            self.assertEqual(by_id["ll-done"]["summary"]["verdict"], "PASS")
            self.assertEqual(by_id["ll-dead"]["state"], "failed")
            self.assertEqual(by_id["ll-dead"]["summary"]["verdict"], "FAIL")
            code, detail = self.request("GET", "/v1/runs/ll-done")
            self.assertEqual(code, 200)
            self.assertEqual(detail["summary"]["load"]["measured_requests"], 42)
            code, series = self.request("GET", "/v1/runs/ll-live/series?since=100")
            self.assertEqual(code, 200)
            self.assertEqual(series["state"], "running")
            self.assertEqual(series["points"], [{"t": 101, "load": {"ops_s": 1.4}}])
            code, events = self.request("GET", "/v1/runs/ll-live/events?since=101")
            self.assertEqual(code, 200)
            self.assertEqual(events["events"][0]["detail"], "byte comparison passed")
            code, comparison = self.request("GET", "/v1/compare?a=ll-done&b=ll-dead")
            self.assertEqual(code, 200)
            self.assertEqual(comparison["a"]["verdict"], "PASS")
            self.assertEqual(comparison["b"]["verdict"], "FAIL")
            self.assertEqual(comparison["delta"]["state_loss"], 1)
        self.assert_no_mutations(before)

    def test_dead_runner_and_missing_summary_fail_logically_without_persistence(self):
        # A stale green summary cannot hide a dead runner; fallback retains wrong-byte evidence.
        (self.root / "ll-live" / "summary.json").write_text(json.dumps(self.summary))
        before = self.snapshot()
        with self.serve():
            for rid, verdict in (("ll-dead", "FAIL"), ("ll-live", "INVALID")):
                if rid == "ll-live":
                    self.commands.side_effect = lambda *a, **k: SimpleNamespace(stdout="inactive\n", returncode=0)
                code, detail = self.request("GET", f"/v1/runs/{rid}")
                self.assertEqual(code, 200)
                self.assertEqual(detail["state"], "failed")
                self.assertIn("runner exited", detail["error"])
                self.assertEqual(detail["summary"]["verdict"], verdict)
            self.assertTrue(self.request("GET", "/v1/runs/ll-dead")[1]["summary"]["partial"])
            self.assertEqual(self.request("GET", "/v1/runs/ll-dead/series")[1]["state"], "failed")
        self.assert_no_mutations(before)

    def test_authentication_precedes_post_refusal_and_unauthorized_gets_are_inert(self):
        before = self.snapshot()
        with self.serve(), patch.object(loadlab.hmac, "compare_digest", wraps=loadlab.hmac.compare_digest) as digest:
            for token in (None, "wrong-token"):
                for method, path in (("GET", "/v1/catalog"), ("GET", "/v1/runs/ll-dead"),
                                     ("POST", "/v1/runs"), ("POST", "/v1/runs/ll-live/stop")):
                    self.assertEqual(self.request(method, path, body="not JSON", token=token),
                                     (401, {"error": "unauthorized", "code": "unauthorized"}))
            self.assertTrue(digest.called)
            self.assertEqual(self.request("GET", "/v1/runs/ll-done")[0], 200)
            self.assertEqual(digest.call_args.args, ("offline-viewer-token", "offline-viewer-token"))
        self.assert_no_mutations(before)

    def test_every_authenticated_post_is_forbidden_before_body_validation_or_rate_limit(self):
        before = self.snapshot()
        with self.serve():
            for _ in range(8):
                for path in ("/v1/runs", "/v1/runs/ll-live/stop", "/v1/runs/ll-queued/stop", "/unknown"):
                    self.assertEqual(self.request("POST", path, body="not JSON"),
                                     (403, {"error": "API is read-only", "code": "read_only"}))
            self.assertEqual(self.request("POST", "/v1/runs", body="x" * 70000)[0], 403)
            self.assertEqual(self.request("GET", "/v1/runs/missing")[0], 404)
        self.assert_no_mutations(before)

    def test_external_writer_updates_are_visible_without_reader_writes(self):
        with self.serve():
            self.assertEqual(self.request("GET", "/v1/runs/ll-live")[1]["state"], "running")
            # Simulate the independent campaign runner's append and atomic status replacement.
            with (self.root / "ll-live" / "series.jsonl").open("a") as stream:
                stream.write('\n{"t":103,"load":{"ops_s":2.5}}\n')
            status = self.root / "ll-live" / "status.json"
            replacement = status.with_suffix(".tmp")
            replacement.write_text('{"id":"ll-live","state":"done","target":"lane"}')
            os.replace(replacement, status)
            before = self.snapshot()
            code, series = self.request("GET", "/v1/runs/ll-live/series?since=101")
            self.assertEqual(code, 200)
            self.assertEqual(series["points"], [{"t": 103, "load": {"ops_s": 2.5}}])
            self.assertEqual(series["state"], "done")
            self.assertEqual(self.request("GET", "/v1/runs/ll-live")[1]["state"], "done")
        self.assert_no_mutations(before)

    def test_read_only_background_entry_points_do_not_recover_or_launch(self):
        before = self.snapshot()
        with self.serve(), patch.object(loadlab, "launch", side_effect=AssertionError("launch forbidden")) as launch:
            self.assertIsNone(loadlab.schedule_once())
            self.assertEqual(loadlab.recover_once(), [])
            launch.assert_not_called()
            with self.assertRaises(PermissionError):
                loadlab._write(str(self.root / "new.json"), {})
            with self.assertRaises(PermissionError):
                loadlab.audit(action="forbidden")
        self.assert_no_mutations(before)

    def test_writable_default_still_starts_workers_persists_failure_and_stops_queued_runs(self):
        with self.serve(read_only=False):
            self.recoverer.assert_called_once_with()
            self.scheduler.assert_called_once_with()
            self.assertFalse(self.request("GET", "/v1/catalog")[1]["read_only"])
            code, detail = self.request("GET", "/v1/runs/ll-dead")
            self.assertEqual(code, 200)
            self.assertEqual(detail["state"], "failed")
            self.assertEqual(json.loads((self.root / "ll-dead" / "status.json").read_text())["state"], "failed")
            code, stopped = self.request("POST", "/v1/runs/ll-queued/stop")
            self.assertEqual((code, stopped["state"]), (200, "stopped"))
            self.assertEqual(json.loads((self.root / "ll-queued" / "status.json").read_text())["state"], "stopped")
            audit = [json.loads(line) for line in (self.root / "audit.jsonl").read_text().splitlines()]
            self.assertEqual(audit[-1]["action"], "stop")
            self.assertEqual(self.token.stat().st_mode & 0o777, 0o600)

    def test_writable_post_creates_audits_and_schedules_a_valid_run(self):
        scheduled = threading.Event()
        with self.serve(read_only=False), patch.object(loadlab, "schedule_once", side_effect=scheduled.set) as schedule:
            code, created = self.request("POST", "/v1/runs", body=json.dumps(self.spec))
            self.assertEqual(code, 201)
            self.assertTrue(scheduled.wait(5))
            schedule.assert_called_once_with()
            directory = self.root / created["id"]
            self.assertEqual(json.loads((directory / "spec.json").read_text())["load"][0]["gen"], "C8")
            self.assertEqual(json.loads((directory / "status.json").read_text())["state"], "queued")
            audit = [json.loads(line) for line in (self.root / "audit.jsonl").read_text().splitlines()]
            self.assertEqual(audit[-1]["action"], "start")
            self.assertEqual(audit[-1]["id"], created["id"])

    def test_read_only_requires_existing_nonempty_token_without_changing_files(self):
        with patch.object(loadlab, "READ_ONLY", True):
            self.token.unlink()
            before = self.snapshot()
            with self.assertRaises(FileNotFoundError):
                loadlab.ensure_token()
            self.assertEqual(self.snapshot(), before)
            self.token.write_text("\n")
            before = self.snapshot()
            with self.assertRaises(ValueError):
                loadlab.ensure_token()
            self.assertEqual(self.snapshot(), before)


class CoordinatorQueueOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(patch.object(loadlab, "ROOT", str(self.root)))
        self.stack.enter_context(patch.object(loadlab, "READ_ONLY", False))
        self.dead = "platinum-pr-bench-pr-100-" + "a" * 40 + ".service"
        self.live = "platinum-pr-bench-pr-101-" + "b" * 40 + ".service"
        self.spec = {"target": "lane", "duration_s": 30, "workflows": [],
                     "checks": [], "load": [{"gen": "C8", "intensity": 0.3}]}

    def queued(self, rid, coordinator):
        spec, _ = eng.validate({**self.spec, "coordinator_unit": coordinator}, planning=True)
        directory = self.root / rid
        directory.mkdir()
        (directory / "spec.json").write_text(json.dumps(spec))
        (directory / "status.json").write_text(json.dumps({"id": rid, "state": "queued"}))
        return directory / "status.json"

    def test_dead_owner_cancels_its_whole_queue_without_touching_other_runs(self):
        cancelled = [self.queued("ll-dead-a", self.dead), self.queued("ll-dead-b", self.dead)]
        waiting = self.queued("ll-other-owner", self.live)
        active = self.root / "ll-active"
        active.mkdir()
        (active / "spec.json").write_text(json.dumps(self.spec))
        (active / "status.json").write_text('{"id":"ll-active","state":"running"}')
        failed = self.root / "ll-failed"
        failed.mkdir()
        (failed / "spec.json").write_text(json.dumps(self.spec))
        (failed / "status.json").write_text('{"id":"ll-failed","state":"failed","error":"original failure"}')
        protected = {path: path.read_bytes() for path in
                     (waiting, active / "status.json", failed / "status.json")}
        with patch.object(loadlab, "_unit_active", return_value=True), \
                patch.object(loadlab.subprocess, "run", side_effect=lambda args, **kwargs:
                             SimpleNamespace(returncode=0 if args[-1] == self.live else 3,
                                             stdout="active\n" if args[-1] == self.live else "inactive\n")), \
                patch.object(loadlab, "launch", side_effect=AssertionError("no run may start")):
            loadlab.schedule_once()
        for path in cancelled:
            status = json.loads(path.read_text())
            self.assertEqual(status["state"], "stopped")
            self.assertIn("coordinator", status["error"])
        for path, original in protected.items():
            self.assertEqual(path.read_bytes(), original)

    def test_unavailable_manager_neither_cancels_nor_dispatches_owned_work(self):
        status = self.queued("ll-manager-unavailable", self.dead)
        original = status.read_bytes()
        with patch.object(loadlab.subprocess, "run", side_effect=OSError("manager unavailable")), \
                patch.object(loadlab, "launch", side_effect=AssertionError("ownership is unknown")):
            loadlab.schedule_once()
        self.assertEqual(status.read_bytes(), original)

    def test_arbitrary_or_malformed_owner_cannot_become_a_service_dependency(self):
        for owner in ("sshd.service", self.dead + "\n", None, {"unit": self.dead}):
            with self.subTest(owner=owner), self.assertRaises(eng.SpecError):
                eng.validate({**self.spec, "coordinator_unit": owner}, planning=True)

    def test_operational_ownership_does_not_change_workload_comparability(self):
        baseline, _ = eng.validate(self.spec, planning=True)
        owned, _ = eng.validate({**self.spec, "coordinator_unit": self.live}, planning=True)
        self.assertEqual(eng.scenarios.configuration_signature(baseline),
                         eng.scenarios.configuration_signature(owned))


class SchedulerSkipsFinishedRuns(unittest.TestCase):
    """2026-11-16 (bench): every 2 s pass built a full record for each of the 300 newest runs, ~260 of them finished:
    0.8 of a core idle. A finished run is read once; queued and active runs every pass, with the same decisions."""

    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(patch.object(loadlab, "ROOT", str(self.root)))
        self.stack.enter_context(patch.object(loadlab, "READ_ONLY", False))
        self.stack.enter_context(patch.object(loadlab, "_unit_active", return_value=True))

    def run_dir(self, rid, state, target):
        d = self.root / rid
        d.mkdir()
        (d / "spec.json").write_text(json.dumps({"target": target, "duration_s": 30}))
        (d / "status.json").write_text(json.dumps({"id": rid, "state": state}))

    def test_a_finished_run_is_read_once_and_queued_runs_still_wait_for_a_busy_target(self):
        for i in range(40):
            self.run_dir(f"ll-2026-a{i:03d}", ("done", "failed", "stopped")[i % 3], "lane")
        self.run_dir("ll-2026-b-active", "running", "lane")
        self.run_dir("ll-2026-c-queued-lane", "queued", "lane")
        self.run_dir("ll-2026-d-queued-twin", "queued", "twin")
        reads, launched = [], []
        real_read = loadlab._read
        def counting_read(path, default=None):
            reads.append(os.path.basename(os.path.dirname(path)))
            return real_read(path, default)
        with patch.object(loadlab, "_read", side_effect=counting_read), \
                patch.object(loadlab, "launch", side_effect=lambda rid, spec: launched.append(rid)):
            loadlab.schedule_once()
            first = list(reads)
            reads.clear()
            loadlab.schedule_once()
        # The twin's queued run starts; the lane's waits behind its active run, on both passes.
        self.assertEqual(launched, ["ll-2026-d-queued-twin", "ll-2026-d-queued-twin"])
        self.assertTrue(any(r.startswith("ll-2026-a") for r in first))              # finished: read the first time
        self.assertFalse(any(r.startswith("ll-2026-a") for r in reads), reads)     # ... and never again
        self.assertIn("ll-2026-b-active", reads)                                    # active and queued: every pass
        self.assertIn("ll-2026-c-queued-lane", reads)


class StopHTTPTests(HTTPFixture):
    def setUp(self):
        self.child = None
        super().setUp()
        self.interrupted = self.base / "interrupted"
        self.addCleanup(self.stop_child)

    def stop_child(self):
        if self.child is not None:
            if self.child.poll() is None:
                self.child.kill()
            self.child.wait(timeout=5)
            self.child.stdout.close()
            self.child.stderr.close()

    def runtime(self, args, **kwargs):
        # Replace only the unavailable service manager. Launch and interrupt a
        # real owned process, so a false "stopped" response cannot echo green.
        if args[:2] == ["systemctl", "is-active"]:
            active = self.child is not None and self.child.poll() is None
            return SimpleNamespace(stdout="active\n" if active else "inactive\n", returncode=0 if active else 3)
        if args[0] == "systemd-run":
            script = (
                "import signal,sys\n"
                "from pathlib import Path\n"
                "def stop(signum, frame):\n"
                " Path(sys.argv[1]).write_text(signal.Signals(signum).name)\n"
                " raise SystemExit(0)\n"
                "signal.signal(signal.SIGINT, stop)\n"
                "print('ready', flush=True)\n"
                "while True: signal.pause()\n"
            )
            self.child = subprocess.Popen([sys.executable, "-c", script, str(self.interrupted)],
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            self.assertTrue(select.select([self.child.stdout], [], [], 5)[0], "owned process did not start")
            self.assertEqual(self.child.stdout.readline(), "ready\n")
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        if args[:2] == ["systemctl", "kill"] and args[-1] == "giga-loadlab-ll-queued.service":
            self.child.send_signal(signal.SIGINT)
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return super().runtime(args, **kwargs)

    def test_accepted_queued_stop_cannot_be_dispatched_later(self):
        with self.serve(read_only=False):
            self.assertEqual(self.request("POST", "/v1/runs/ll-queued/stop"),
                             (200, {"id": "ll-queued", "state": "stopped"}))
            loadlab.schedule_once()
            code, run = self.request("GET", "/v1/runs/ll-queued")
            self.assertEqual((code, run["state"]), (200, "stopped"))

    def test_stop_racing_a_selected_queue_entry_interrupts_the_launched_process(self):
        selected, release, stop_reached = threading.Event(), threading.Event(), threading.Event()
        lock = threading.Lock()
        original_list, original_send = loadlab.sched_runs, loadlab.Handler._send
        errors = []

        def snapshot(limit=300):
            runs = original_list(limit)
            selected.set()
            if not release.wait(5):
                raise AssertionError("scheduler barrier was not released")
            return runs

        def schedule():
            try:
                loadlab.schedule_once()
            except BaseException as error:
                errors.append(error)

        scheduler = threading.Thread(target=schedule)

        class ObservedLock:
            def __enter__(self):
                if threading.current_thread() is not scheduler:
                    stop_reached.set()
                return lock.__enter__()

            def __exit__(self, *args):
                return lock.__exit__(*args)

        def send(handler, code, obj, extra=None):
            result = original_send(handler, code, obj, extra)
            if handler.path.endswith("/ll-queued/stop"):
                stop_reached.set()
            return result

        with self.serve(read_only=False), \
                patch.object(loadlab, "SCHED_LOCK", ObservedLock()), \
                patch.object(loadlab, "sched_runs", side_effect=snapshot), \
                patch.object(loadlab.Handler, "_send", send), \
                ThreadPoolExecutor(max_workers=1) as requests:
            scheduler.start()
            try:
                self.assertTrue(selected.wait(5), "scheduler did not capture its queued entry")
                stopping = requests.submit(self.request, "POST", "/v1/runs/ll-queued/stop")
                # Before the fix this is an accepted HTTP200; afterward it is
                # lock contention. Both establish the same real interleaving.
                self.assertTrue(stop_reached.wait(5), "stop request did not reach the transition")
                release.set()
                scheduler.join(5)
                self.assertFalse(scheduler.is_alive(), "scheduler did not finish")
                self.assertEqual(errors, [])
                self.assertEqual(stopping.result(timeout=5),
                                 (202, {"id": "ll-queued", "state": "stopping"}))
                self.assertEqual(self.child.wait(timeout=5), 0)
                self.assertEqual(self.interrupted.read_text(), "SIGINT")
            finally:
                release.set()
                scheduler.join(5)


if __name__ == "__main__":
    unittest.main()

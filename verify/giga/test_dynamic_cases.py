"""Real loopback HTTP, subprocess and filesystem detector tests, not platform certification.

Local snapshot copies/state labels model lifecycle only to falsify byte/isolation
oracles. They cannot prove Platinum stop, persistence, fork or snapshot behavior.
"""
import copy
import hashlib
import http.server
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from unittest.mock import Mock, patch

import checks_deep_files as deep_files
import checks_deep_volumes as volume_checks
import checks_wf_files as wf_files
import checks_workers as worker_checks
import core
import dynamic_cases as dynamic
import gutil as g
import loadlab_engine as eng
import loadlab_metrics as metrics
from core import Ctx, Skip, Target


class _LocalHTTPServer(http.server.ThreadingHTTPServer):
    # The fixture must accept the existing twenty-client burst without overflow.
    request_queue_size = 64


def _remove_owned_directory(directory):
    try:
        shutil.rmtree(directory)
    except FileNotFoundError:
        if directory.exists():
            raise


class LocalPlatform:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.disks, self.states, self.snaps = {}, {}, {}
        self.names, self.metadata = {}, {}
        self.snapshot_serial = 0
        self.serial = 0
        self.root = "/root/unset"
        self.fault = None
        self.wrong_ids = {}
        self.traces = []
        self.cancel_on_read = None
        self.cancel_on_create = None
        self.read_delay_s = 0
        self.restored_snapshots = []
        self.deleted_snapshots = []
        self.deleted = []
        self.lock = threading.Lock()
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                self.handle_request()

            def do_POST(self):
                self.handle_request()

            def do_PUT(self):
                self.handle_request()

            def do_DELETE(self):
                self.handle_request()

            def handle_request(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                try:
                    code, value, headers = owner.dispatch(self.command, self.path, body)
                except Exception as e:
                    code, value, headers = 500, {"code": type(e).__name__}, {}
                payload = value if isinstance(value, bytes) else json.dumps(value).encode()
                self.send_response(code)
                chunked = headers.get("transfer-encoding") == "chunked"
                if not chunked:
                    self.send_header("Content-Length", str(len(payload)))
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                try:
                    if chunked:
                        if payload:
                            self.wfile.write(f"{len(payload):x}\r\n".encode() + payload + b"\r\n")
                        self.wfile.write(b"0\r\n\r\n")
                    else:
                        self.wfile.write(payload)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The deadline regression intentionally disconnects.

        self.server = _LocalHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(3)
        self.tmp.cleanup()

    def new_box(self, source=None, alias=False, name=None, metadata=None):
        self.serial += 1
        sid = f"sbx_local_{self.serial}"
        destination = Path(self.tmp.name, sid)
        if alias:
            destination = source
        elif source is None:
            destination.mkdir()
        else:
            shutil.copytree(source, destination, symlinks=True)
        self.disks[sid], self.states[sid] = destination, "running"
        self.names[sid], self.metadata[sid] = name, metadata or {}
        return sid

    def path(self, sid, path):
        if not path.startswith(self.root):
            raise AssertionError("path escapes owned test namespace")
        return Path(str(self.disks[sid]) + path[len(self.root):])

    def dispatch(self, method, url, data):
        parsed = urlsplit(url)
        parts = parsed.path.strip("/").split("/")
        query = parse_qs(parsed.query)
        body = json.loads(data) if data and method == "POST" else {}
        self.traces.append((method, parsed.path, parsed.query, hashlib.sha256(data).hexdigest()))
        if parts == ["v1", "sandboxes"] and method == "POST":
            if self.fault == "create_refusal":
                if self.cancel_on_create is not None:
                    self.cancel_on_create.set()
                return 429, {"code": "rate_limited"}, {}
            actual = self.new_box(name=body.get("name"), metadata=body.get("metadata"))
            return 201, {"id": self.wrong_ids.get("create", actual), "state": "running"}, {}
        if parts == ["v1", "sandboxes"] and method == "GET":
            offset, limit = int(query.get("offset", ["0"])[0]), int(query.get("limit", ["200"])[0])
            rows = [{"id": sid, "name": self.names[sid], "metadata": self.metadata[sid]}
                    for sid in reversed(self.disks)]
            page = {"rows": rows[offset:offset + limit], "offset": offset, "total": len(rows),
                    "has_more": offset + limit < len(rows)}
            if self.fault == "unavailable_region":
                page["regions"] = {"unavailable": [{"region": "unreachable"}]}
            elif self.fault in ("inventory_total_short", "inventory_total_long"):
                page["total"] += -1 if self.fault == "inventory_total_short" else 1
            return 200, page, {}
        sid = parts[2]
        if sid not in self.disks:
            return 404, {"code": "sandbox_not_found"}, {}
        if len(parts) == 3:
            if method == "DELETE":
                if self.fault == "cleanup":
                    return 503, {"code": "busy"}, {}
                self.deleted.append(sid)
                directory = self.disks[sid]
                if not any(other != sid and path == directory for other, path in self.disks.items()):
                    _remove_owned_directory(directory)
                del self.disks[sid]
                del self.states[sid]
                return 204, b"", {}
            return 200, {"id": sid, "state": self.states[sid]}, {}
        operation = parts[3]
        if operation == "exec":
            if self.fault == "exec_refusal" and "os.mkdir(root" in body["cmd"]:
                return 429, {"code": "rate_limited", "error": "private-server-detail"}, {}
            command = body["cmd"].replace(self.root, str(self.disks[sid]))
            if self.fault == "python" and "{'python':3}" in shlex.split(command)[2]:
                return 200, {"result": {"stdout": "", "stderr": "", "exit_code": 127}}, {}
            result = subprocess.run(command, shell=True, capture_output=True,
                                    timeout=body.get("timeout_ms", 30000) / 1000)
            stdout, stderr = result.stdout.decode(), result.stderr.decode()
            if self.fault == "metadata" and "entries={}" in command and result.returncode == 0:
                value = json.loads(stdout)
                file_entry = next((e for e in value.values() if e["kind"] == "file"), None)
                if file_entry:
                    file_entry["mode"] ^= 0o100
                stdout = json.dumps(value)
            if self.fault == "streams" and "GIGA_DYNAMIC_VALUE=" in command:
                stderr, stdout = stdout, stderr
            # Match invm-agent's actual JSON omitempty contract after executing
            # the command, rather than inventing empty stream fields for it.
            output = {"exit_code": result.returncode}
            if stdout:
                output["stdout"] = stdout
            if stderr:
                output["stderr"] = stderr
            if "GIGA_DYNAMIC_VALUE=" in command:
                if self.fault == "missing_stdout":
                    output.pop("stdout", None)
                elif self.fault == "null_stdout":
                    output["stdout"] = None
                elif self.fault == "missing_exit":
                    output.pop("exit_code")
                elif self.fault == "boolean_exit":
                    output["exit_code"] = bool(result.returncode)
                elif self.fault == "float_exit":
                    output["exit_code"] = float(result.returncode)
            return 200, {"result": output}, {}
        if operation in ("stop", "start"):
            self.states[sid] = "stopped" if operation == "stop" else "running"
            return 200, {"state": self.states[sid]}, {}
        if operation == "snapshot":
            self.snapshot_serial += 1
            snap = "snap_local_" + str(self.snapshot_serial)
            dest = Path(self.tmp.name, snap)
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(self.disks[sid], dest, symlinks=True)
            self.snaps[(sid, snap)] = dest
            return 202, {"id": self.wrong_ids.get("snapshot", snap)}, {}
        if operation == "snapshots":
            if method == "DELETE":
                self.deleted_snapshots.append((sid, parts[4]))
                if self.fault != "snapshot_delete_noop":
                    directory = self.snaps.get((sid, parts[4]))
                    if directory is not None:
                        _remove_owned_directory(directory)
                    self.snaps.pop((sid, parts[4]), None)
                return 204, b"", {}
            return 200, [{"id": snap, "sandboxId": box} for box, snap in self.snaps if box == sid], {}
        if operation == "restore":
            snap = body["snapshot_id"]
            self.restored_snapshots.append((sid, snap))
            if self.fault != "restore":
                shutil.rmtree(self.disks[sid])
                shutil.copytree(self.snaps[(sid, snap)], self.disks[sid], symlinks=True)
            return 200, {"id": self.wrong_ids.get("restore", sid), "snapshot_id": snap}, {}
        if operation in ("fork", "clone"):
            snap = body.get("snapshot_id")
            if operation == "fork":
                self.snapshot_serial += 1
                snap = "snap_local_" + str(self.snapshot_serial)
                destination = Path(self.tmp.name, snap)
                shutil.copytree(self.disks[sid], destination, symlinks=True)
                self.snaps[(sid, snap)] = destination
            source = self.snaps[(sid, snap)] if snap else self.disks[sid]
            if operation == "clone" and self.fault == "clone_live_head":
                source = self.disks[sid]
            child = self.new_box(self.disks[sid] if self.fault == "alias" else source,
                                 alias=self.fault == "alias",
                                 metadata={"forkedFrom" if operation == "fork" else "clonedFrom": sid,
                                           "snapshotId": snap})
            value = {"id": self.wrong_ids.get(operation, child),
                     "snapshot_id": self.wrong_ids.get(operation + "_snapshot", snap)}
            if operation == "fork" and self.fault == "missing_fork_snapshot":
                value.pop("snapshot_id")
            return 201, value, {}
        if operation == "files":
            path = self.path(sid, query["path"][0])
            if method == "PUT":
                if self.fault == "write_refusal":
                    return 429, {"code": "rate_limited", "error": "private-server-detail"}, {}
                path.write_bytes(data)
                path.chmod(int(query["mode"][0], 8))
                return 200, {"ok": True}, {}
            if not path.exists():
                return 404, {"code": "file_not_found"}, {}
            value = path.read_bytes()
            mode = os.stat(path).st_mode & 0o777
            headers = {"x-pt-mode": f"{mode:o}"}
            if self.fault in ("chunked", "chunked_bytes", "chunked_mode", "chunked_eof"):
                headers["transfer-encoding"] = "chunked"
            if self.fault in ("missing_mode", "chunked_mode"):
                headers.pop("x-pt-mode")
            if self.cancel_on_read is not None:
                self.cancel_on_read.set()
            if self.read_delay_s:
                time.sleep(self.read_delay_s)
            if "offset" in query:
                offset, limit = int(query["offset"][0]), int(query["limit"][0])
                if offset >= len(value) and self.fault == "eof_416":
                    return 416, {"code": "range_not_satisfiable"}, {}
                total = len(value)
                value = value[offset:offset + limit]
                headers.update({"x-total-bytes": str(total), "x-pt-eof": str(offset + len(value) >= total).lower()})
                if self.fault in ("eof", "chunked_eof"):
                    headers["x-pt-eof"] = "false" if headers["x-pt-eof"] == "true" else "true"
                if self.fault == "range_mode":
                    headers["x-pt-mode"] = "777"
                elif self.fault == "range_missing_mode":
                    headers.pop("x-pt-mode")
                return 206, value, headers
            if self.fault in ("bytes", "chunked_bytes") and value:
                value = bytes([value[0] ^ 255]) + value[1:]
            return 200, value, headers
        return 404, {"code": "unknown"}, {}


class AdmissionClock:
    """Advance only admission sleeps; HTTP and subprocess oracles stay real."""
    def __init__(self):
        self.now = 100.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class MutationAdmissionTests(unittest.TestCase):
    def test_rate_must_be_finite_and_positive(self):
        for rate in (0, -1, float("inf"), float("nan")):
            with self.subTest(rate=rate), self.assertRaises(ValueError):
                dynamic.MutationAdmission(rate)

    def test_waiting_request_cannot_be_overtaken_by_later_caller(self):
        clock = AdmissionClock()
        clock.now = 100.0
        admission = dynamic.MutationAdmission(8)
        waiting, release, completed = threading.Event(), threading.Event(), threading.Event()
        order, errors = [], []

        def sleep(seconds):
            if threading.current_thread().name == "earlier-admission":
                waiting.set()
                if not release.wait(3):
                    raise TimeoutError("earlier admission was not released")
            else:
                release.set()
                if not completed.wait(3):
                    raise TimeoutError("earlier admission did not complete")
                clock.sleep(seconds)

        def earlier():
            try:
                admission.admit(dynamic.Guard(110))
                order.append("earlier")
            except Exception as error:
                errors.append(error)
            finally:
                completed.set()

        with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
             patch.object(dynamic.time, "sleep", side_effect=sleep):
            admission.admit(dynamic.Guard(110))
            thread = threading.Thread(target=earlier, name="earlier-admission", daemon=True)
            thread.start()
            try:
                self.assertTrue(waiting.wait(3))
                clock.now = 100.125
                admission.admit(dynamic.Guard(110))
                order.append("later")
            finally:
                clock.now = 110
                release.set()
                thread.join(3)
        self.assertEqual(order, ["earlier", "later"])
        self.assertFalse(errors)
        self.assertFalse(thread.is_alive())

    def test_concurrent_waiters_are_spaced_and_do_not_hold_the_lock_asleep(self):
        condition = threading.Condition()
        state = {"now": 100.0, "sleeping": 0, "completed": 0}
        barrier = threading.Barrier(6)
        admitted, errors = [], []

        def monotonic():
            with condition:
                return state["now"]

        def sleep(seconds):
            with condition:
                until = state["now"] + seconds
                state["sleeping"] += 1
                condition.notify_all()
                try:
                    if not condition.wait_for(lambda: state["now"] >= until, timeout=3):
                        raise TimeoutError("admission waiter did not wake")
                finally:
                    state["sleeping"] -= 1

        admission = dynamic.MutationAdmission(8)

        def worker():
            try:
                barrier.wait(timeout=3)
                waited = admission.admit(dynamic.Guard(110))
                with condition:
                    admitted.append(waited)
            except Exception as error:
                with condition:
                    errors.append(error)
            finally:
                with condition:
                    state["completed"] += 1
                    condition.notify_all()

        with patch.object(dynamic.time, "monotonic", side_effect=monotonic), \
             patch.object(dynamic.time, "sleep", side_effect=sleep):
            threads = [threading.Thread(target=worker, daemon=True) for _ in range(5)]
            for thread in threads:
                thread.start()
            try:
                barrier.wait(timeout=3)
                for completed in range(1, 5):
                    with condition:
                        self.assertTrue(condition.wait_for(
                            lambda: state["completed"] == completed and state["sleeping"] == 5 - completed,
                            timeout=3), state)
                        state["now"] += 0.125
                        condition.notify_all()
                with condition:
                    self.assertTrue(condition.wait_for(lambda: state["completed"] == 5, timeout=3), state)
            finally:
                with condition:
                    state["now"] = 110
                    condition.notify_all()
                for thread in threads:
                    thread.join(3)
        self.assertFalse(errors, errors)
        self.assertTrue(all(not thread.is_alive() for thread in threads))
        self.assertEqual(sorted(admitted), [0, 0.125, 0.25, 0.375, 0.5])

    def test_oversleep_never_accumulates_catchup_mutations(self):
        clock = AdmissionClock()
        admission = dynamic.MutationAdmission(8)
        with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
             patch.object(dynamic.time, "sleep", side_effect=clock.sleep):
            guard = dynamic.Guard(120)
            self.assertEqual(admission.admit(guard), 0)
            with patch.object(dynamic.time, "sleep", side_effect=lambda seconds: clock.sleep(3)):
                self.assertEqual(admission.admit(guard), 3)
            # The delayed grant starts a fresh interval, not a backlog of grants.
            self.assertAlmostEqual(admission.admit(guard), 0.125)

    def test_cancelled_waiter_does_not_reserve_a_future_slot(self):
        clock = AdmissionClock()
        cancel = threading.Event()
        admission = dynamic.MutationAdmission(8)
        with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
             patch.object(dynamic.time, "sleep", side_effect=clock.sleep):
            admission.admit(dynamic.Guard(110))
            cancel.set()
            with self.assertRaises(dynamic.Incomplete) as error:
                admission.admit(dynamic.Guard(110, cancel))
            self.assertEqual(error.exception.category, "cancelled")
            cancel.clear()
            self.assertAlmostEqual(admission.admit(dynamic.Guard(110, cancel)), 0.125)

    def test_interrupted_waiting_head_releases_the_next_unused_slot(self):
        for reason in ("cancelled", "deadline"):
            with self.subTest(reason=reason):
                clock = AdmissionClock()
                cancel = threading.Event()
                admission = dynamic.MutationAdmission(8)

                def interrupt(seconds):
                    clock.sleep(seconds)
                    if reason == "cancelled":
                        cancel.set()

                with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
                     patch.object(dynamic.time, "sleep", side_effect=clock.sleep):
                    admission.admit(dynamic.Guard(110))
                    guard = dynamic.Guard(100.05 if reason == "deadline" else 110, cancel)
                    with patch.object(dynamic.time, "sleep", side_effect=interrupt), \
                         self.assertRaises(dynamic.Incomplete) as error:
                        admission.admit(guard)
                    self.assertEqual(error.exception.category, reason)
                    remaining = 100.125 - clock.monotonic()
                    self.assertAlmostEqual(admission.admit(dynamic.Guard(110)), remaining)


class RegisteredCaseAdmissionTests(unittest.TestCase):
    """Real HTTP boundaries: offline transport evidence, never fleet certification."""

    def setUp(self):
        self.platform = LocalPlatform()
        self.addCleanup(self.platform.close)
        self.platform.root = "/root/registered-case"
        self.sid = self.platform.new_box(name="transport-fixture")
        self.api = f"http://127.0.0.1:{self.platform.server.server_port}"
        self.target = Target("offline", self.api, "not-a-credential")
        self.path = self.platform.root + "/payload.bin"
        self.url = f"/v1/sandboxes/{self.sid}/files?path={g.q(self.path)}&mode=0640"
        self.payload = b"\x00registered\xff\r\n"
        self.platform.path(self.sid, self.path).write_bytes(self.payload)
        self.platform.path(self.sid, self.path).chmod(0o640)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = patch.object(eng, "ROOT", self.tmp.name)
        root.start()
        self.addCleanup(root.stop)
        self.run = eng.Run({"load": [], "checks": []}, "registered-transports")
        self.addCleanup(self.run.rd.close)

    def client(self, *, deadline=5, cancel=None, admission=None):
        ctx = Ctx(self.target, self.run.id)
        ctx.check = core.REGISTRY["wf.files.atomic_visibility"]
        ctx.deadline, ctx.stop = time.time() + deadline, cancel or threading.Event()
        self.run._prepare_case(ctx)
        if admission is not None:
            ctx._case_mutation_admission = admission
        return ctx

    def mutate(self, kind, ctx, timeout=10):
        if kind == "json":
            return ctx.req("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": "true"},
                           timeout=timeout, retry_429=False, retry_503=False)
        if kind == "raw":
            return g.raw(ctx, "PUT", self.url, data=self.payload, timeout=timeout, retry_429=False)
        return deep_files._http(ctx, "PUT", self.url, data=self.payload, timeout=timeout,
                                attempts=1, raise_transport=True)

    def test_queued_transports_cancel_or_expire_without_dispatch_or_fake_attempts(self):
        for kind in ("json", "raw", "files"):
            for category in ("cancelled", "deadline"):
                with self.subTest(transport=kind, category=category):
                    cancel = threading.Event()
                    admission = dynamic.MutationAdmission(8)
                    admission.admit(dynamic.Guard(time.monotonic() + 5))
                    ctx = self.client(deadline=0.04 if category == "deadline" else 5,
                                      cancel=cancel, admission=admission)
                    timer = threading.Timer(0.02, cancel.set) if category == "cancelled" else None
                    before = len(self.platform.traces)
                    if timer is not None:
                        timer.start()
                    try:
                        with self.assertRaises(dynamic.Incomplete) as error:
                            self.mutate(kind, ctx)
                    finally:
                        if timer is not None:
                            timer.cancel()
                            timer.join()
                    self.assertEqual(error.exception.category, category)
                    self.assertEqual(len(self.platform.traces), before)
                    self.assertEqual(ctx.calls, [])
                    self.assertGreater(ctx.metrics["mutation_admission_wait_ms"], 0)
        self.assertFalse(self.run.tap.scopes["case"]["attempts"])
        self.assertFalse(self.run.tap.scopes["case"]["logical"])

    def test_response_timeout_uses_budget_remaining_after_admission_for_every_transport(self):
        original = self.platform.dispatch
        release = threading.Event()

        def delayed_ack(method, path, data):
            result = original(method, path, data)
            release.wait(2)
            return result

        for kind in ("json", "raw", "files"):
            with self.subTest(transport=kind):
                release.clear()
                admission = dynamic.MutationAdmission(2)
                admission.admit(dynamic.Guard(time.monotonic() + 5))
                ctx = self.client(deadline=0.8, admission=admission)
                before = len(self.platform.traces)
                with patch.object(self.platform, "dispatch", side_effect=delayed_ack):
                    started = time.monotonic()
                    try:
                        if kind == "files":
                            with self.assertRaises(deep_files.FileRequestFailure) as error:
                                self.mutate(kind, ctx)
                            self.assertEqual(error.exception.request_error_kind, "timeout")
                            self.assertEqual(error.exception.http_status, 0)
                        else:
                            self.assertEqual(self.mutate(kind, ctx)[0], 0)
                    finally:
                        elapsed = time.monotonic() - started
                        release.set()
                self.assertGreater(ctx.metrics["mutation_admission_wait_ms"], 350)
                self.assertLess(elapsed, 1.05, "admission must not leave a fresh response timeout")
                self.assertEqual(len(self.platform.traces) - before, 1)
                self.assertEqual(self.platform.path(self.sid, self.path).read_bytes(), self.payload)

    def test_caller_timeout_covers_queue_and_io_when_the_case_deadline_is_later(self):
        original = self.platform.dispatch
        release = threading.Event()

        def delayed_ack(method, path, data):
            result = original(method, path, data)
            release.wait(2)
            return result

        for kind in ("json", "raw", "files"):
            for phase in ("admission", "response"):
                with self.subTest(transport=kind, phase=phase):
                    release.clear()
                    admission = dynamic.MutationAdmission(2)
                    admission.admit(dynamic.Guard(time.monotonic() + 5))
                    ctx = self.client(deadline=5, admission=admission)
                    before = len(self.platform.traces)
                    with patch.object(self.platform, "dispatch", side_effect=delayed_ack):
                        started = time.monotonic()
                        try:
                            if phase == "admission":
                                with self.assertRaises(dynamic.Incomplete) as error:
                                    self.mutate(kind, ctx, timeout=0.05)
                                self.assertEqual(error.exception.category, "deadline")
                            elif kind == "files":
                                with self.assertRaises(deep_files.FileRequestFailure) as error:
                                    self.mutate(kind, ctx, timeout=0.8)
                                self.assertEqual(error.exception.request_error_kind, "timeout")
                                self.assertEqual(error.exception.http_status, 0)
                            else:
                                self.assertEqual(self.mutate(kind, ctx, timeout=0.8)[0], 0)
                        finally:
                            elapsed = time.monotonic() - started
                            release.set()
                    self.assertEqual(len(self.platform.traces) - before, int(phase == "response"))
                    self.assertLess(elapsed, 0.3 if phase == "admission" else 1.05)
                    if phase == "admission":
                        self.assertEqual(ctx.calls, [])
                    else:
                        self.assertGreater(ctx.metrics["mutation_admission_wait_ms"], 350)

    def test_actual_byte_contradiction_preserves_verified_work_and_severity_in_window(self):
        cid = "case.loopback.byte-contradiction"

        def verify_bytes(ctx):
            code, body = g.raw(ctx, "GET", self.url, retry_429=False)
            if code != 200 or body != self.payload:
                raise core.Fail("initial client byte oracle did not verify")
            ctx.metric("verified_checkpoints", 1)
            ctx.metric("verified_logical_bytes", len(self.payload))
            self.platform.path(self.sid, self.path).write_bytes(self.payload + b"corruption")
            code, body = g.raw(ctx, "GET", self.url, retry_429=False)
            if code != 200 or body == self.payload:
                raise core.Fail("corruption fixture did not reach the client")
            ctx.metric("verification_failures", 1)
            ctx.metric("state_loss", 1)
            self.run.stop.set()
            raise core.Fail("independent expected bytes contradicted by HTTP body")

        check = core.Check(cid, verify_bytes, "files", "correctness", "light")
        self.run.spec["checks"] = [cid]
        start, end = time.time(), time.time() + 2
        with patch.dict(core.REGISTRY, {cid: check}):
            self.run._checks_loop(Ctx(self.target, self.run.id), end)
        record = self.run.checks[cid]
        self.assertEqual((record["pass"], record["fail"], record["skip"], record["error"]), (0, 1, 0, 0))
        self.assertEqual(len(self.run.state_loss), 1)
        self.assertEqual(len(self.platform.traces), 2)
        observation = record["observations"][0]
        self.assertEqual(observation["status"], "fail")
        self.assertEqual(observation["metrics"]["verified_checkpoints"], 1)
        self.assertEqual(observation["metrics"]["verified_logical_bytes"], len(self.payload))
        self.assertEqual(observation["metrics"]["verification_failures"], 1)
        self.assertEqual(observation["metrics"]["state_loss"], 1)
        self.assertLessEqual(start, observation["t"][0])
        self.assertLessEqual(observation["t"][0], observation["t"][1])
        self.assertLessEqual(observation["t"][1], end)

    def test_healthy_repeated_checks_leave_observed_headroom_at_window_end(self):
        cid = "case.loopback.finite-window"

        def healthy(ctx):
            for _ in range(2):
                code, _, _ = self.mutate("json", ctx)
                if code != 200:
                    raise core.Fail("healthy loopback mutation failed")

        check = core.Check(cid, healthy, "exec", "correctness", "light")
        self.run.spec["checks"] = [cid]
        start, end = time.time(), time.time() + 0.7
        with patch.dict(core.REGISTRY, {cid: check}):
            self.run._checks_loop(Ctx(self.target, self.run.id), end)
        observed = self.run.checks[cid]
        self.assertGreaterEqual(observed["pass"], 1)
        self.assertEqual((observed["fail"], observed["skip"], observed["error"]), (0, 0, 0))
        self.assertEqual(len(self.platform.traces), 2 * observed["pass"])
        self.assertTrue(all(row["status"] == "pass" and start <= row["t"][0] <= row["t"][1] < end
                            for row in observed["observations"]))

    def test_repeat_headroom_never_erases_an_observed_oracle_failure(self):
        cid = "case.loopback.real-failure"
        attempts = []

        def detects_failure(ctx):
            code, _, _ = self.mutate("json", ctx)
            self.assertEqual(code, 200)
            attempts.append(code)
            if len(attempts) == 2:
                raise core.Fail("observed second-probe contradiction")

        check = core.Check(cid, detects_failure, "exec", "correctness", "light")
        self.run.spec["checks"] = [cid]
        with patch.dict(core.REGISTRY, {cid: check}):
            self.run._checks_loop(Ctx(self.target, self.run.id), time.time() + 0.7)
        observed = self.run.checks[cid]
        self.assertGreaterEqual(observed["pass"], 1)
        self.assertEqual(observed["fail"], 1)
        self.assertTrue(any(row["status"] == "fail" for row in observed["observations"]))
        self.assertEqual(len(self.platform.traces), len(attempts))

    def test_existing_retry_attempts_each_admit_once_and_keep_real_http_outcomes(self):
        original = self.platform.dispatch
        for kind in ("json", "raw", "files"):
            with self.subTest(transport=kind):
                attempts = []
                ctx = self.client()

                def first_refusal(method, path, data):
                    result = original(method, path, data)
                    attempts.append(method)
                    return (429, {"code": "rate_limited"}, {}) if len(attempts) == 1 else result

                with patch.object(self.platform, "dispatch", side_effect=first_refusal), \
                     patch.object(self.run.case_mutation_admission, "admit",
                                  wraps=self.run.case_mutation_admission.admit) as grants:
                    if kind == "json":
                        result = ctx.req("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": "true"},
                                         retry_503=False)
                    elif kind == "raw":
                        result = g.raw(ctx, "PUT", self.url, data=self.payload)
                    else:
                        result = deep_files._http(ctx, "PUT", self.url, data=self.payload, attempts=2)
                self.assertEqual(result[0], 200)
                self.assertEqual(len(attempts), 2)
                self.assertEqual(grants.call_count, 2)

    def test_real_raw_refusal_releases_response_ownership(self):
        original = urllib.request.urlopen
        responses = []

        def observe_error(*args, **kwargs):
            try:
                return original(*args, **kwargs)
            except urllib.error.HTTPError as error:
                responses.append(error)
                self.addCleanup(error.close)
                raise

        with patch.object(self.platform, "dispatch", return_value=(429, {"code": "rate_limited"}, {})), \
             patch.object(urllib.request, "urlopen", side_effect=observe_error):
            code, body = g.raw(self.client(), "GET", self.url, retry_429=False)
        self.assertEqual((code, g.jbody(body)), (429, {"code": "rate_limited"}))
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].closed)

    def test_case_deadline_bounds_existing_retry_sleep_without_a_second_dispatch(self):
        original = self.platform.dispatch
        for kind in ("json", "raw", "files"):
            with self.subTest(transport=kind):
                # Each subcase is a separate Run so a previous case's grant is
                # not mistaken for this test's intended retry-wait deadline.
                run = eng.Run({"load": [], "checks": []}, "retry-deadline-" + kind)
                ctx = Ctx(self.target, run.id)
                ctx.check = core.REGISTRY["wf.files.atomic_visibility"]
                ctx.deadline, ctx.stop = time.time() + 60, run.stop
                run._prepare_case(ctx)
                attempts = []

                def refused(method, path, data):
                    original(method, path, data)
                    attempts.append(method)
                    # The case ends 50 ms after this answer: before the retry is
                    # due, however long the machine took for the request itself.
                    ctx._case_guard.deadline = time.monotonic() + 0.05
                    return 429, {"code": "rate_limited"}, {}

                try:
                    with patch.object(self.platform, "dispatch", side_effect=refused), \
                         patch.object(core, "time", Mock(wraps=time)) as clock, \
                         self.assertRaises(dynamic.Incomplete) as error:
                        if kind == "json":
                            ctx.req("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": "true"})
                        elif kind == "raw":
                            g.raw(ctx, "PUT", self.url, data=self.payload)
                        else:
                            deep_files._http(ctx, "PUT", self.url, data=self.payload, attempts=2)
                    self.assertEqual(error.exception.category, "deadline")
                    self.assertEqual(len(attempts), 1)
                    waits = [call.args[0] for call in clock.sleep.call_args_list]
                    self.assertLess(sum(waits), 0.1, "the wait for the retry must end with the case")
                finally:
                    run.rd.close()

    def test_reads_and_tapped_load_or_victim_clients_do_not_spend_case_admission(self):
        case = self.client()
        admission = self.run.case_mutation_admission
        admission.admit(dynamic.Guard(time.monotonic() + 5))
        with patch.object(admission, "admit", wraps=admission.admit) as grants:
            self.assertEqual(case.req("GET", f"/v1/sandboxes/{self.sid}")[0], 200)
            self.assertEqual(g.raw(case, "GET", self.url), (200, self.payload))
            code, body, headers, _ = deep_files._http(case, "GET", self.url, attempts=1)
            self.assertEqual((code, body, headers["x-pt-mode"]), (200, self.payload, "640"))
            for source in ("load", "victim"):
                ctx = self.run.tap.wrap(Ctx(self.target, self.run.id), source)
                for kind in ("json", "raw", "files"):
                    self.assertEqual(self.mutate(kind, ctx)[0], 200)
                self.assertNotIn("mutation_admission_wait_ms", ctx.metrics)
            self.assertEqual(grants.call_count, 0)
        self.assertNotIn("mutation_admission_wait_ms", case.metrics)
        self.assertEqual(len(self.platform.traces), 9)
        self.assertEqual(len(self.run.tap.scopes["case"]["attempts"]), 1)

    def test_cancelled_or_expired_checks_still_delete_owned_fixtures_with_bounded_admission(self):
        for category in ("cancelled", "deadline"):
            with self.subTest(category=category):
                run = eng.Run({"load": [], "checks": []}, "cleanup-" + category)
                clients, owned = [], []

                def check(ctx):
                    clients.append(ctx)
                    sid, _ = ctx.create(wait=False)
                    owned.append(sid)
                    if category == "cancelled":
                        run.stop.set()
                    ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true"},
                            retry_429=False, retry_503=False)
                    self.fail("stopped workload must never dispatch")

                before = len(self.platform.traces)
                try:
                    result = core.run_check(core.Check("case.cleanup", check, "files", "correctness", "light"),
                                            self.target, run.id, stop=run.stop,
                                            deadline=time.time() + (0.05 if category == "deadline" else 5),
                                            prepare=run._prepare_case)
                    self.assertEqual(result["status"], "error", result)
                    self.assertEqual(len(owned), 1)
                    self.assertNotIn(owned[0], self.platform.disks)
                    self.assertIn(owned[0], self.platform.deleted)
                    self.assertEqual([row[0] for row in self.platform.traces[before:]], ["POST", "DELETE"])
                    self.assertFalse(any("cleanup failed" in note for note in result["notes"]))
                    self.assertGreater(result["metrics"]["mutation_admission_wait_ms"], 0)
                    with self.assertRaises(dynamic.Incomplete) as error:
                        clients[0].req("POST", f"/v1/sandboxes/{self.sid}/exec", {"cmd": "true"})
                    self.assertEqual(error.exception.category, category)
                    self.assertEqual(len(self.platform.traces) - before, 2)
                finally:
                    run.rd.close()

    def test_file_workflow_cleanup_removes_owned_snapshot_and_sandbox_after_stop(self):
        self.target.meta["file_workflow_isolated"] = True
        clients, owned, snapshots = [], [], []

        def check(ctx):
            clients.append(ctx)
            with wf_files._resources(ctx, 1) as cleanup:
                sid, _ = ctx.create(wait=False)
                owned.append(sid)
                code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {})
                self.assertEqual(code, 202)
                snapshots.append(body["id"])
                cleanup.append((sid, body["id"]))
                self.run.stop.set()
                ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true"})

        result = core.run_check(core.Check("case.file-cleanup", check, "files", "correctness", "light"),
                                self.target, self.run.id, deadline=time.time() + 5, stop=self.run.stop,
                                prepare=self.run._prepare_case)
        self.assertEqual(result["status"], "error", result)
        self.assertEqual(len(owned), 1)
        self.assertEqual(clients[0].sandboxes, [])
        self.assertNotIn(owned[0], self.platform.disks)
        self.assertNotIn((owned[0], snapshots[0]), self.platform.snaps)
        self.assertIn((owned[0], snapshots[0]), self.platform.deleted_snapshots)
        self.assertEqual(result["metrics"]["cleanup_api_verified"], 1)
        self.assertFalse(any(path.endswith("/exec") for _, path, _, _ in self.platform.traces))

    def test_registered_load_continuity_and_performance_checks_remain_unpaced(self):
        for category, kind in (("load", "correctness"), ("continuity", "correctness"), ("exec", "perf")):
            with self.subTest(category=category, kind=kind):
                clients = []

                def check(ctx):
                    clients.append(ctx)
                    for transport in ("json", "raw", "files"):
                        self.assertEqual(self.mutate(transport, ctx)[0], 200)

                selected = core.Check("case.unpaced", check, category, kind, "light")
                before = len(self.platform.traces)
                with patch.object(self.run.case_mutation_admission, "admit",
                                  wraps=self.run.case_mutation_admission.admit) as grants:
                    result = core.run_check(selected, self.target, self.run.id, deadline=time.time() + 5,
                                            stop=self.run.stop, prepare=self.run._prepare_case)
                self.assertEqual(result["status"], "pass", result)
                self.assertEqual(grants.call_count, 0)
                self.assertEqual(len(self.platform.traces) - before, 3)
                self.assertNotIn("_case_guard", clients[0].__dict__)
                self.assertNotIn("mutation_admission_wait_ms", result["metrics"])

    def test_cleanup_phase_is_thread_local_and_cannot_resume_cancelled_workload(self):
        cancel = threading.Event()
        ctx = self.client(cancel=cancel)
        cancel.set()
        entered, release = threading.Event(), threading.Event()
        outcomes, failures = [], []

        def cleanup():
            try:
                with ctx.cleanup_phase(timeout=2):
                    entered.set()
                    if not release.wait(2):
                        raise AssertionError("cleanup test was not released")
                    outcomes.append(ctx.delete(self.sid))
                try:
                    self.mutate("json", ctx)
                except dynamic.Incomplete as error:
                    outcomes.append(error.category)
                else:
                    failures.append("cleanup thread retained permission for cancelled workload")
            except Exception as error:
                failures.append(f"{type(error).__name__}: {error}")

        thread = threading.Thread(target=cleanup)
        thread.start()
        try:
            self.assertTrue(entered.wait(2))
            with self.assertRaises(dynamic.Incomplete) as error:
                self.mutate("json", ctx)
            self.assertEqual(error.exception.category, "cancelled")
        finally:
            release.set()
            thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertFalse(failures)
        self.assertEqual(outcomes, [204, "cancelled"])
        self.assertEqual([row[0] for row in self.platform.traces], ["DELETE"])

    def test_cleanup_has_its_own_finite_deadline_without_poisoning_later_cleanup(self):
        cancel = threading.Event()
        ctx = self.client(cancel=cancel)
        ctx._case_mutation_admission.admit(dynamic.Guard(time.monotonic() + 5))
        cancel.set()
        with self.assertRaises(dynamic.Incomplete) as error:
            with ctx.cleanup_phase(timeout=0.04):
                ctx.delete(self.sid)
        self.assertEqual(error.exception.category, "deadline")
        self.assertFalse(self.platform.traces)
        with ctx.cleanup_phase(timeout=2):
            self.assertEqual(ctx.delete(self.sid), 204)
        with self.assertRaises(dynamic.Incomplete) as stopped:
            self.mutate("json", ctx)
        self.assertEqual(stopped.exception.category, "cancelled")
        self.assertEqual([row[0] for row in self.platform.traces], ["DELETE"])

    def test_nested_cleanup_cannot_extend_the_outer_deadline_or_resume_workload(self):
        cancel = threading.Event()
        ctx = self.client(cancel=cancel)
        ctx._case_mutation_admission.admit(dynamic.Guard(time.monotonic() + 5))
        cancel.set()
        with ctx.cleanup_phase(timeout=0.04):
            with self.assertRaises(dynamic.Incomplete) as error:
                with ctx.cleanup_phase(timeout=2):
                    ctx.delete(self.sid)
            self.assertEqual(error.exception.category, "deadline")
            with self.assertRaises(dynamic.Incomplete):
                ctx.delete(self.sid)
            self.assertFalse(self.platform.traces)
            self.assertIn(self.sid, self.platform.disks)
        with ctx.cleanup_phase(timeout=2):
            self.assertEqual(ctx.delete(self.sid), 204)
        with self.assertRaises(dynamic.Incomplete) as stopped:
            self.mutate("json", ctx)
        self.assertEqual(stopped.exception.category, "cancelled")
        self.assertEqual([row[0] for row in self.platform.traces], ["DELETE"])

    def test_cancelled_volume_owner_still_removes_its_non_sandbox_resource(self):
        original = self.platform.dispatch
        volumes, mutations = {}, []

        def dispatch(method, path, data):
            parsed = urlsplit(path)
            if not parsed.path.startswith("/v1/volumes"):
                return original(method, path, data)
            if method == "GET":
                return 200, {"volumes": [{"name": name} for name in volumes]}, {}
            mutations.append(method)
            if method == "POST":
                name = json.loads(data)["name"]
                directory = Path(self.platform.tmp.name, name)
                directory.mkdir()
                (directory / "payload").write_bytes(self.payload)
                volumes[name] = directory
                return 201, {"id": name, "name": name}, {}
            name = parsed.path.rsplit("/", 1)[-1]
            shutil.rmtree(volumes.pop(name))
            return 204, b"", {}

        cancel = threading.Event()
        ctx = self.client(cancel=cancel)
        with patch.object(self.platform, "dispatch", side_effect=dispatch):
            owner = volume_checks.Vols(ctx)
            name, _ = owner.make("cleanup")
            directory = volumes[name]
            self.assertEqual((directory / "payload").read_bytes(), self.payload)
            cancel.set()
            owner.cleanup()
            self.assertFalse(directory.exists())
            self.assertFalse(volumes)
            self.assertEqual(mutations, ["POST", "DELETE"])
            with self.assertRaises(dynamic.Incomplete):
                owner.make("must-not-resume")
            self.assertEqual(mutations, ["POST", "DELETE"])

    def test_worker_cleanup_after_stop_proves_real_storage_absence_without_completing_lifecycle(self):
        cancel = threading.Event()
        ctx = self.client(cancel=cancel)
        probe = worker_checks.WorkerLifecycle(ctx)
        directory = Path(self.platform.tmp.name, "owned-worker-storage")
        directory.mkdir()
        (directory / "bundle").write_bytes(self.payload)
        probe.owned = True
        probe.credential = {"endpoint": self.api + "/v1/worker-storage", "region": "platinum",
                            "access_key_id": "fixture-scoped", "secret_access_key": "fixture-only"}
        original, requests = self.platform.dispatch, []

        def dispatch(method, path, data):
            parsed = urlsplit(path)
            if not parsed.path.startswith(("/v1/workers", "/v1/worker-storage")):
                return original(method, path, data)
            requests.append((method, parsed.path))
            if method == "DELETE":
                shutil.rmtree(directory)
                return 200, {"name": probe.name, "deleted_objects": 1}, {}
            if method == "POST" and parsed.path.endswith("/storage-credentials"):
                # The delete revoked the credential minted before it; cleanup mints one to read what is left.
                return 201, {"endpoint": self.api + "/v1/worker-storage", "region": "platinum",
                             "access_key_id": "fixture-after-delete", "secret_access_key": "fixture-only"}, {}
            if parsed.path.startswith("/v1/worker-storage"):
                self.assertFalse(directory.exists())
                return 200, b"<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>", {}
            if parsed.path == "/v1/workers":
                return 200, {"workers": []}, {}
            return 404, {"code": "not_found"}, {}

        cancel.set()
        with patch.object(self.platform, "dispatch", side_effect=dispatch):
            probe.cleanup()
            self.assertFalse(directory.exists())
            self.assertTrue(ctx.metrics["worker_cleanup_verified"])
            self.assertNotIn("worker_lifecycle_verified", ctx.metrics)
            self.assertEqual(sum(method == "DELETE" for method, _ in requests), 1)
            self.assertEqual(probe.credential["access_key_id"], "fixture-after-delete")
            before = len(requests)
            with self.assertRaises(core.StateProbeIncomplete):
                probe.request("POST", probe.path)
            self.assertEqual(len(requests), before)

    def test_worker_cleanup_admission_honors_its_existing_independent_deadline(self):
        cancel = threading.Event()
        ctx = self.client(cancel=cancel)
        probe = worker_checks.WorkerLifecycle(ctx)
        ctx._case_mutation_admission.admit(dynamic.Guard(time.monotonic() + 5))
        cancel.set()
        probe.cleanup_deadline = time.time() + 0.04
        with self.assertRaises(dynamic.Incomplete) as error:
            probe.request("DELETE", probe.path, cleanup=True)
        self.assertEqual(error.exception.category, "deadline")
        self.assertFalse(self.platform.traces)
        with self.assertRaises(dynamic.Incomplete) as stopped:
            self.mutate("json", ctx)
        self.assertEqual(stopped.exception.category, "cancelled")

    def test_recovery_checks_share_the_run_budget_at_json_and_both_raw_boundaries(self):
        cid = "case.loopback.recovery"
        clients = []

        def check(ctx):
            clients.append(ctx)
            for kind in ("json", "raw", "files"):
                self.assertEqual(self.mutate(kind, ctx)[0], 200)

        self.run.spec["checks"] = [cid]
        self.run.recovery = {"checks": {}}
        self.run.case_mutation_admission.admit(dynamic.Guard(time.monotonic() + 5))
        with patch.dict(core.REGISTRY, {cid: core.Check(cid, check, "files", "correctness", "light")}), \
             patch.object(self.run.case_mutation_admission, "admit",
                          wraps=self.run.case_mutation_admission.admit) as grants:
            self.run._recovery_checks(Ctx(self.target, self.run.id), time.time() + 5)
        result = self.run.recovery["checks"][cid]
        self.assertEqual(result["pass"], 1, result)
        self.assertEqual(result["fail"] + result["error"], 0)
        self.assertEqual(grants.call_count, 3)
        self.assertEqual(len(self.platform.traces), 3)
        self.assertGreater(clients[0].metrics["mutation_admission_wait_ms"], 200)
        self.assertGreaterEqual(result["observations"][0]["wall_ms"] + 1,
                                clients[0].metrics["mutation_admission_wait_ms"])


class DynamicCasesTests(unittest.TestCase):
    def setUp(self):
        self.window_patch = patch.dict(dynamic.RESPONSE_WINDOWS, {key: 0.5 for key in dynamic.RESPONSE_WINDOWS})
        self.window_patch.start()
        self.addCleanup(self.window_patch.stop)
        self.platform = LocalPlatform()
        self.addCleanup(self.platform.close)
        api = "http://127.0.0.1:" + str(self.platform.server.server_port)
        self.ctx = Ctx(Target("offline", api, "not-a-credential", allow=("light", "heavy"),
                              budget_sandboxes=100, meta={"file_workflow_isolated": True}), "dynamic-offline")
        self.fixture = dynamic.OwnedFixture(self.ctx, cleanup_s=3)
        self.platform.root = self.fixture.root
        self.addCleanup(self.fixture.close)

    def case(self, family, **params):
        return next(row for row in dynamic.catalog() if row["family"] == family and
                    all(row["params"].get(k) == value for k, value in params.items()))

    def run_one(self, descriptor):
        return dynamic.run_case(self.ctx, descriptor, self.fixture, deadline=time.monotonic() + 15, cleanup_s=3)

    def assert_pass(self, row):
        self.assertEqual(row["status"], "pass", row)
        self.assertTrue(row["executed"])
        self.assertTrue(row["oracle_verified"])
        self.assertEqual(row["oracle_outcome"], "pass")
        self.assertGreater(row["metrics"]["verified_checkpoints"], 0)
        self.assertRegex(row["evidence_sha256"], r"^sha256:[a-f0-9]{64}$")

    def test_case_bank_has_no_duplicate_consumed_identities(self):
        rows = dynamic.catalog()
        semantics = [dynamic.semantic_definition(row) for row in rows]
        hashes = [dynamic._hash(value) for value in semantics]
        self.assertEqual(len(set(hashes)), len(rows), "distinct case IDs must represent distinct consumed semantics")
        self.assertEqual(len({row["case_id"] for row in rows}), len(rows), "case IDs must not collide")

    def test_inconsistent_inventory_totals_explain_safe_abort_without_touching_foreign_state(self):
        marker = "PRIVATE INVENTORY MARKER"
        protected = self.platform.new_box(name="unrelated", metadata={"private_note": marker})
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"independent guest data")
        for fault, total in (("inventory_total_short", 0), ("inventory_total_long", 2)):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                before = len(self.platform.traces)
                result = self.run_one(self.case("ranges"))
                self.assertEqual(result["status"], "error")
                self.assertEqual(result["failure_category"], "ownership_inventory")
                self.assertFalse(result["oracle_verified"])
                self.assertEqual(result["oracle_outcome"], "error")
                proof = result["failure_evidence"]
                self.assertEqual(proof["operation"], "sandbox_inventory")
                self.assertEqual(proof["observed"],
                                 {"http": 200, "reason": "total_mismatch", "rows_seen": 1,
                                  "reported_total": total, "has_more": False})
                self.assertEqual(set(self.platform.disks), {protected})
                self.assertNotIn(protected, self.fixture.owned)
                self.assertEqual(sentinel.read_bytes(), b"independent guest data")
                self.assertFalse(any(method != "GET" for method, _, _, _ in self.platform.traces[before:]))
                self.assertNotIn(marker, json.dumps(result))
        self.platform.fault = None

    def test_each_real_mutation_and_quoted_path_keeps_client_expected_state(self):
        for mutation in dynamic.MUTATIONS:
            with self.subTest(mutation=mutation):
                self.assert_pass(self.run_one(self.case("mutations", encoding="binary",
                                                       path="quote' semi; $.bin", mutation=mutation)))
        self.assertEqual(self.ctx.created, 1)
        self.assertEqual(len(self.fixture.owned), 1)

    def test_nested_utf8_binary_and_empty_ranges_use_actual_boundaries(self):
        self.assert_pass(self.run_one(self.case("mutations", encoding="utf8", path="nested/层 one/-λ.bin")))
        for window in ("first", "last", "middle", "eof", "past_eof", "whole_plus"):
            self.assert_pass(self.run_one(self.case("ranges", encoding="utf8", size=4097, window=window)))
        self.platform.fault = "eof_416"
        self.assert_pass(self.run_one(self.case("ranges", window="past_eof")))

    def test_corrupt_bytes_metadata_and_eof_headers_are_failures(self):
        for fault, family, category in (("bytes", "ranges", "file_bytes"),
                                        ("metadata", "metadata", "metadata_or_inventory"),
                                        ("eof", "ranges", "range_bytes_or_eof")):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                result = self.run_one(self.case(family))
                self.assertEqual(result["status"], "fail", result)
                self.assertEqual(result["failure_category"], category)
                self.assertFalse(result["oracle_verified"])

    def test_metadata_mode_sequences_are_independent_of_file_content(self):
        for sequence in ("chmod", "rename_chmod", "delete_recreate"):
            self.assert_pass(self.run_one(self.case("metadata", encoding="zeros", mode=0o755, sequence=sequence)))

    def test_real_exec_preserves_nonzero_exit_literal_env_and_exact_streams(self):
        for io, env, exit_code in (("empty", "empty", 0), ("unicode", "unicode", 255),
                                   ("crlf", "spaces", 42), ("pipe_boundary", "shell_literal", 126)):
            self.assert_pass(self.run_one(self.case("execution", io=io, env=env, exit_code=exit_code)))
        self.platform.fault = "streams"
        result = self.run_one(self.case("execution", io="unicode", env="shell_literal"))
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["failure_category"], "exec_streams_or_env")

    def test_omitted_empty_exec_streams_preserve_exit_and_nonempty_stream_oracles(self):
        for exit_code in (0, 1, 42, 255):
            with self.subTest(exit_code=exit_code):
                self.assert_pass(self.run_one(self.case("execution", io="empty", env="empty", exit_code=exit_code)))
        for fault, io, category in (("missing_stdout", "unicode", "exec_streams_or_env"),
                                    ("null_stdout", "empty", "exec_streams_or_env"),
                                    ("missing_exit", "empty", "exec_exit")):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                result = self.run_one(self.case("execution", io=io, env="empty"))
                self.assertEqual(result["status"], "fail", result)
                self.assertEqual(result["failure_category"], category)
                self.assertFalse(result["oracle_verified"])
                self.assertEqual(result["failure_evidence"]["operation"], "exec")
                self.assertNotIn("verified_checkpoints", result["metrics"])

    def test_exec_exit_requires_an_integer_not_equal_boolean_or_float(self):
        for fault, exit_code, observed_type in (("boolean_exit", 0, "bool"), ("float_exit", 42, "float")):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                result = self.run_one(self.case("execution", io="empty", env="empty", exit_code=exit_code))
                self.assertEqual(result["status"], "fail", result)
                self.assertEqual(result["failure_category"], "exec_exit")
                self.assertEqual(result["failure_evidence"]["expected"]["exit_code"], exit_code)
                self.assertEqual(result["failure_evidence"]["observed"]["exit_code"], {"type": observed_type})
                self.assertFalse(result["oracle_verified"])
                self.assertEqual(result["oracle_outcome"], "fail")
                self.assertEqual(result["cleanup"]["status"], "pass")
                self.assertNotIn("verified_checkpoints", result["metrics"])

    def test_http_refusals_remain_failed_single_attempt_with_safe_operation_proof(self):
        self.fixture.mutation_admission = dynamic.MutationAdmission(8)
        for fault, family, operation, category in (("write_refusal", "ranges", "write", "file_write_contract"),
                                                   ("exec_refusal", "execution", "exec", "exec_contract")):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                before = len(self.platform.traces)
                result = self.run_one(self.case(family))
                self.assertEqual(result["status"], "fail", result)
                self.assertEqual(result["failure_category"], category)
                self.assertFalse(result["oracle_verified"])
                proof = result["failure_evidence"]
                self.assertEqual(proof["operation"], operation)
                self.assertEqual(proof["expected"]["http"], 200)
                self.assertEqual(proof["observed"]["http"], 429)
                self.assertEqual(proof["observed"]["code"], "rate_limited")
                requests = self.platform.traces[before:]
                if operation == "write":
                    self.assertEqual(sum(method == "PUT" for method, *_ in requests), 1)
                else:
                    # Slot readiness, python prerequisite, one refused reset,
                    # and cleanup; a retried refused reset adds another exec.
                    self.assertEqual(sum(method == "POST" and path.endswith("/exec")
                                         for method, path, *_ in requests), 3)
                serialized = json.dumps(result)
                self.assertNotIn("private-server-detail", serialized)
                self.assertNotIn(self.ctx.t.key, serialized)
                self.assertLess(len(result["detail"]), 1500)

    def test_rate_limited_root_cleanup_stays_unproven_after_successful_final_deletion(self):
        clock = AdmissionClock()
        admission = dynamic.MutationAdmission(8)
        original = self.platform.dispatch
        refused = []

        def reject_cleanup(method, path, data):
            if method == "POST" and path.endswith("/exec"):
                command = json.loads(data).get("cmd", "")
                if "print(json.dumps(not os.path.lexists(root)))" in command:
                    refused.append(path)
                    return 429, {"code": "rate_limited"}, {}
            return original(method, path, data)

        with patch.object(dynamic, "time", SimpleNamespace(
                monotonic=clock.monotonic, sleep=clock.sleep, time=time.time)), \
             patch.object(self.platform, "dispatch", side_effect=reject_cleanup):
            result = dynamic.run_cases(self.ctx, [self.case("ranges")["case_id"]],
                                       fixture=self.fixture, mutation_admission=admission,
                                       per_case_s=15, cleanup_s=3)
        row = result["results"][0]
        self.assertEqual(len(refused), 1)  # No retry of the actual 429.
        self.assertEqual((row["status"], row["failure_category"]), ("error", "cleanup"))
        self.assertEqual(row["oracle_outcome"], "pass")
        self.assertFalse(row["oracle_verified"])
        self.assertEqual(row["cleanup"]["failure_categories"], ["root"])
        self.assertFalse(row["cleanup"]["quarantined"])
        self.assertFalse(row["cleanup"]["pending_operations"])
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertEqual(result["coverage"]["passing"], 0)
        self.assertFalse(self.fixture.owned)
        self.assertFalse(self.platform.disks)


    def test_rate_limited_state_poll_is_failed_without_a_second_read(self):
        original = self.platform.dispatch
        refused = []

        def reject_state(method, path, data):
            if (method == "GET" and path.rstrip("/").split("/")[-2:-1] == ["sandboxes"]
                    and not self.platform.deleted):
                refused.append(path)
                return 429, {"code": "rate_limited"}, {}
            return original(method, path, data)

        self.fixture.mutation_admission = dynamic.MutationAdmission(8)
        with patch.object(self.platform, "dispatch", side_effect=reject_state):
            result = self.run_one(self.case("ranges"))
        self.assertEqual(len(refused), 1)
        self.assertEqual((result["status"], result["failure_category"]), ("fail", "state_http"))
        self.assertEqual(result["failure_evidence"]["observed"], {"http": 429, "code": "rate_limited"})
        self.assertFalse(result["oracle_verified"])
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertFalse(self.platform.disks)

    def test_rate_limited_cleanup_inventory_cannot_be_polled_into_empty_proof(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        sid = self.fixture.slots["ranges"]
        original = self.platform.dispatch
        refused = []

        def reject_absence(method, path, data):
            if method == "GET" and path == f"/v1/sandboxes/{sid}":
                refused.append(path)
                return 429, {"code": "rate_limited"}, {}
            return original(method, path, data)

        self.fixture.mutation_admission = dynamic.MutationAdmission(8)
        with patch.object(self.platform, "dispatch", side_effect=reject_absence):
            cleanup = self.fixture.close()
        self.assertEqual(len(refused), 1)
        self.assertEqual(cleanup["status"], "error")
        self.assertIn("sandbox", cleanup["failure_categories"])
        self.assertEqual(cleanup["remaining_sandboxes"], 1)
        self.assertIn(sid, self.fixture.owned)
        self.assertIn(sid, self.ctx.sandboxes)
        self.assertNotIn(sid, self.platform.disks)  # Deleted, but absence was not proved.
        self.assertEqual(self.fixture.close()["status"], "pass")

    def test_native_families_and_registered_json_and_raw_share_one_real_http_budget(self):
        cid = "case.loopback.shared"
        protected = self.platform.new_box(name="registered-fixture")
        payload = b"\x00registered-independent-bytes\xff\n"
        registered_ready, release_registered = threading.Event(), threading.Event()
        clients, failures, sent = [], [], []
        first_mutation, later_mutation = threading.Event(), threading.Event()
        original_fixture, original_dispatch = dynamic.OwnedFixture, self.platform.dispatch
        ids = [self.case(family)["case_id"] for family in ("ranges", "execution")]

        def fixture(*args, **kwargs):
            owned = original_fixture(*args, **kwargs)
            owned.root = self.platform.root
            return owned

        def dispatch(method, path, data):
            mutating = method in ("POST", "PUT", "PATCH", "DELETE")
            with self.platform.lock:
                delayed = mutating and not first_mutation.is_set()
                if delayed:
                    first_mutation.set()
            # Deliberately bunch ingress after correctly spaced grants: a later
            # request must arrive before this first request may be recorded.
            if delayed and not later_mutation.wait(3):
                raise AssertionError("another client could not dispatch while the first HTTP arrival waited")
            with self.platform.lock:
                sent.append((time.monotonic(), method, urlsplit(path).path))
            if mutating and not delayed:
                later_mutation.set()
            return original_dispatch(method, path, data)

        def check(ctx):
            clients.append(ctx)
            self.assertEqual(ctx.req("POST", f"/v1/sandboxes/{protected}/exec", {"cmd": "true"},
                                     retry_429=False, retry_503=False)[0], 200)
            for name, send in (("gutil", g.raw), ("files", deep_files._http)):
                path = self.platform.root + "/" + name + ".bin"
                url = f"/v1/sandboxes/{protected}/files?path={g.q(path)}&mode=0640"
                options = {"retry_429": False} if name == "gutil" else {"attempts": 1, "raise_transport": True}
                self.assertEqual(send(ctx, "PUT", url, data=payload, **options)[0], 200)
                response = send(ctx, "GET", url, **options)
                self.assertEqual(response[:2], (200, payload))
                if name == "files":
                    self.assertEqual(response[2]["x-pt-mode"], "640")
            registered_ready.set()
            if not release_registered.wait(20):
                raise AssertionError("native bank did not complete while the registered check was open")

        def worker(fn, *args):
            try:
                fn(*args)
            except Exception as error:
                failures.append(f"{type(error).__name__}: {error}")

        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root), \
             patch.object(dynamic, "OwnedFixture", side_effect=fixture), \
             patch.object(self.platform, "dispatch", side_effect=dispatch), \
             patch.dict(core.REGISTRY, {cid: core.Check(cid, check, "files", "correctness", "light")}):
            request = {"target": "lane", "duration_s": 25, "warmup_s": 0, "reps": 3,
                       "load": [], "workflows": [], "checks": [cid], "case_sandbox_budget": 2,
                       "dynamic_cases": {"selection": "explicit", "case_ids": ids,
                           "case_set_id": dynamic.CASE_SET_ID, "case_set_sha256": dynamic.bank_sha256(),
                           "family_concurrency": 2, "per_case_s": 20, "cleanup_s": 3, "request_timeout_s": 30}}
            run = eng.Run(request, "native-registered-shared")
            run.t_run0 = time.time()
            run.run_clock0 = time.perf_counter()
            end = run.t_run0 + 25
            checks = threading.Thread(target=worker, args=(run._checks_loop, self.ctx, end))
            native = threading.Thread(target=worker, args=(run._dynamic_loop, self.ctx, end))
            try:
                started = time.monotonic()
                checks.start()
                native.start()
                self.assertTrue(registered_ready.wait(15), "registered transport oracle did not finish")
                native.join(20)
                self.assertFalse(native.is_alive(), "native worker did not finish its real requests")
                run.stop.set()
                release_registered.set()
                checks.join(5)
                self.assertFalse(checks.is_alive())
                self.assertFalse(failures)
                self.assertFalse(run.worker_errors)
                self.assertTrue(all(row["status"] == "pass" and row["oracle_verified"]
                                    for row in run.dynamic_cases["results"]), run.dynamic_cases)
                self.assertEqual(len(run.dynamic_cases["results"]), 2)
                self.assertEqual(run.dynamic_cases["cleanup"]["status"], "pass")
                self.assertEqual(run.checks[cid]["pass"], 1, run.checks)
                mutations = [row for row in sent if row[1] in ("POST", "PUT", "PATCH", "DELETE")]
                # Every received prefix needs that many prior grants. Network
                # delay can compress adjacent arrivals but cannot create capacity.
                self.assertTrue(all(arrival - started >= index / 8
                                    for index, (arrival, _, _) in enumerate(mutations)),
                                (started, mutations))
                self.assertTrue(any(method == "PUT" and f"/{protected}/" in path for _, method, path in mutations))
                json_requests = sum("/files" not in path for _, _, path in sent)
                self.assertEqual(len(run.tap.scopes["case"]["attempts"]), json_requests)
                self.assertEqual(len(run.tap.scopes["case"]["logical"]), json_requests)
                self.assertGreater(clients[0].metrics["mutation_admission_wait_ms"], 0)
                self.assertGreaterEqual(run.checks[cid]["observations"][0]["wall_ms"] + 1,
                                        clients[0].metrics["mutation_admission_wait_ms"])
                self.assertEqual(set(self.platform.disks), {protected})
            finally:
                later_mutation.set()
                run.stop.set()
                release_registered.set()
                for thread in (native, checks):
                    if thread.ident is not None:
                        thread.join(30)
                run.rd.close()

    def test_shared_admission_paces_json_files_and_owned_cleanup_with_visible_wait(self):
        clock = AdmissionClock()
        admission = dynamic.MutationAdmission(8)
        sent = []
        original = self.platform.dispatch

        def dispatch(method, path, data):
            sent.append((clock.now, method, urlsplit(path).path))
            return original(method, path, data)

        with patch.object(dynamic, "time", SimpleNamespace(
                monotonic=clock.monotonic, sleep=clock.sleep, time=lambda: 1000 + clock.now)), \
             patch.object(self.platform, "dispatch", side_effect=dispatch):
            admission.admit(dynamic.Guard(200))
            result = dynamic.run_cases(self.ctx, [self.case("snapshots", journey="fork")["case_id"]],
                                       fixture=self.fixture, mutation_admission=admission,
                                       per_case_s=30, cleanup_s=3)
        row = result["results"][0]
        self.assert_pass(row)
        mutations = [(at, method, path) for at, method, path in sent if method in ("POST", "PUT", "PATCH", "DELETE")]
        self.assertTrue(all(right[0] - left[0] >= 0.125 for left, right in zip(mutations, mutations[1:])))
        self.assertTrue(any(method == "PUT" for _, method, _ in mutations))
        self.assertTrue(any(method == "DELETE" and "/snapshots/" in path for _, method, path in mutations))
        self.assertEqual(sum(method == "DELETE" and "/snapshots/" not in path for _, method, path in mutations), 2)
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertFalse(self.platform.disks)
        self.assertFalse(self.platform.snaps)
        wait_ms = row["metrics"]["mutation_admission_wait_ms"]
        self.assertGreater(wait_ms, 0)
        self.assertGreaterEqual(row["metrics"]["request_elapsed_ms"], wait_ms)
        self.assertGreaterEqual((row["t"][1] - row["t"][0]) * 1000 + 1e-6, wait_ms)
        for event in row["request_evidence"]:
            self.assertGreaterEqual(event["elapsed_ms"], event["mutation_admission_wait_ms"])

    def test_admission_wait_is_not_counted_as_an_extra_http_operation(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        sid = self.fixture.slots["ranges"]
        clock = AdmissionClock()
        self.fixture.mutation_admission = dynamic.MutationAdmission(8)
        self.fixture.metrics = {}
        before = len(self.platform.traces)
        # A child can close its output before exiting. Its real subprocess.wait
        # sleeps must not advance the admission clock shared with the client.
        command = shlex.join([sys.executable, "-c",
                              "import os,time;os.close(1);os.close(2);time.sleep(0.075)"])
        with patch.object(dynamic, "time", SimpleNamespace(
                monotonic=clock.monotonic, sleep=clock.sleep, time=time.time)):
            self.fixture.guard = dynamic.Guard(110)
            for _ in range(2):
                code, _, _ = self.fixture.bound.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": command})
                self.assertEqual(code, 200)
        dispatched = len(self.platform.traces) - before
        self.assertEqual(dispatched, 2)
        self.assertEqual(self.fixture.metrics["operations"], dispatched)
        self.assertGreater(self.fixture.metrics["mutation_admission_wait_ms"], 0)
        self.fixture.mutation_admission = None

    def test_admission_wait_stops_json_file_and_create_before_dispatch_on_cancel_or_deadline(self):
        for operation in ("exec", "file_write", "create"):
            for stop in ("cancelled", "deadline"):
                with self.subTest(operation=operation, stop=stop):
                    clock = AdmissionClock()
                    cancel = threading.Event()
                    admission = dynamic.MutationAdmission(8)
                    self.fixture.mutation_admission = admission
                    self.fixture.executed = False
                    before = len(self.platform.traces)

                    def sleep(seconds):
                        clock.sleep(seconds)
                        if stop == "cancelled":
                            cancel.set()

                    with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
                         patch.object(dynamic.time, "sleep", side_effect=sleep):
                        admission.admit(dynamic.Guard(200))
                        self.fixture.guard = dynamic.Guard(clock.now + (10 if stop == "cancelled" else 0.05), cancel)
                        if operation == "create":
                            # Keep the response/cleanup reserve check independent
                            # from this queue-deadline boundary.
                            self.fixture.cleanup_s = 0.001
                            windows = patch.dict(dynamic.RESPONSE_WINDOWS, {"create": 0.001})
                        else:
                            windows = patch.dict(dynamic.RESPONSE_WINDOWS, {})
                        with windows, self.assertRaises(dynamic.Incomplete) as error:
                            if operation == "create":
                                self.fixture.bound.create()
                            elif operation == "exec":
                                self.fixture.bound.req("POST", "/v1/sandboxes/sbx_unused/exec", {})
                            else:
                                self.fixture.raw("sbx_unused", "PUT", "?path=/unused", b"x")
                    self.assertEqual(error.exception.category, stop)
                    self.assertFalse(any(method != "GET" for method, *_ in self.platform.traces[before:]))
                    self.assertFalse(self.fixture.pending)
                    self.assertFalse(self.fixture.quarantined)
                    if operation != "create":
                        self.assertFalse(self.fixture.executed)
                    # Ownership inventory reads may execute before create
                    # admission, but no case mutation was dispatched.
                    self.assertGreater(self.fixture.metrics["mutation_admission_wait_ms"], 0)
                    self.assertGreater(self.fixture.metrics["request_elapsed_ms"], 0)
        self.fixture.cleanup_s = 3

    def test_queued_create_with_expired_reserve_does_not_delay_next_healthy_write(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        sid = self.fixture.slots["ranges"]
        self.fixture.reset(sid)
        path = self.fixture.root + "/admission-successor.bin"
        clock = AdmissionClock()
        admission = dynamic.MutationAdmission(1)
        self.fixture.mutation_admission = admission
        self.fixture.cleanup_s = 1
        sent = []
        original = self.platform.dispatch

        def dispatch(method, url, data):
            if method in ("POST", "PUT", "PATCH", "DELETE"):
                sent.append((clock.now, method, urlsplit(url).path))
            return original(method, url, data)

        try:
            with patch.object(dynamic, "time", SimpleNamespace(
                    monotonic=clock.monotonic, sleep=clock.sleep, time=time.time)), \
                 patch.object(self.platform, "dispatch", side_effect=dispatch):
                self.fixture.guard = dynamic.Guard(110)
                self.fixture.put(sid, path, b"first")
                self.fixture.guard = dynamic.Guard(102)
                with self.assertRaises(dynamic.Incomplete) as error:
                    self.fixture.bound.create()
                self.fixture.guard = dynamic.Guard(110)
                self.fixture.put(sid, path, b"second")
                self.assertEqual(self.fixture.raw(sid, "GET", "?path=" + g.q(path))[:2],
                                 (200, b"second"))
            self.assertEqual(error.exception.category, "operation_budget")
            self.assertEqual([(at, method) for at, method, _ in sent], [(100, "PUT"), (101, "PUT")])
            self.assertFalse(self.fixture.pending)
            self.assertFalse(self.fixture.quarantined)
        finally:
            self.fixture.mutation_admission = None
            self.fixture.cleanup_s = 3

    def test_json_and_file_reads_do_not_wait_for_mutation_admission(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        sid = self.fixture.slots["ranges"]
        clock = AdmissionClock()
        admission = dynamic.MutationAdmission(8)
        self.fixture.mutation_admission = admission
        self.fixture.metrics = {}
        with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
             patch.object(dynamic.time, "sleep", side_effect=clock.sleep):
            admission.admit(dynamic.Guard(110))
            self.fixture.guard = dynamic.Guard(110)
            self.assertEqual(self.fixture.bound.req("GET", f"/v1/sandboxes/{sid}")[0], 200)
            self.assertEqual(self.fixture.raw(sid, "GET", "?path=" + self.fixture.root + "/removed")[0], 404)
        self.assertEqual(clock.now, 100)
        self.assertNotIn("mutation_admission_wait_ms", self.fixture.metrics)
        self.fixture.mutation_admission = None

    def test_cleanup_admission_deadline_never_dispatches_or_claims_empty_ownership(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        sid = self.fixture.slots["ranges"]
        clock = AdmissionClock()
        admission = dynamic.MutationAdmission(8)
        self.fixture.mutation_admission = admission
        self.fixture.cleanup_s = 0.05
        before = len(self.platform.traces)
        with patch.object(dynamic.time, "monotonic", side_effect=clock.monotonic), \
             patch.object(dynamic.time, "sleep", side_effect=clock.sleep):
            admission.admit(dynamic.Guard(110))
            cleanup = self.fixture.cleanup(roots=[sid], boxes=[sid])
        self.assertEqual(cleanup["status"], "error")
        self.assertEqual(set(cleanup["failure_categories"]), {"root", "sandbox"})
        self.assertEqual(cleanup["remaining_sandboxes"], 1)
        self.assertEqual(self.fixture.owned, [sid])
        self.assertIn(sid, self.ctx.sandboxes)
        self.assertIn(sid, self.platform.disks)
        self.assertEqual(len(self.platform.traces), before)
        self.fixture.mutation_admission = None
        self.fixture.cleanup_s = 3

    def test_header_and_stream_failures_expose_comparisons_without_payloads(self):
        self.platform.fault = "missing_mode"
        result = self.run_one(self.case("ranges", size=4097))
        self.assertEqual(result["status"], "fail", result)
        self.assertEqual(result["failure_category"], "file_headers")
        proof = result["failure_evidence"]
        self.assertEqual(proof["expected"]["content-length_if_present"], "4097")
        self.assertEqual(proof["expected"]["x-pt-mode"], "640")
        self.assertIsNone(proof["observed"]["headers"]["x-pt-mode"])
        self.assertFalse(result["oracle_verified"])
        self.platform.fault = "streams"
        descriptor = self.case("execution", io="unicode", env="shell_literal")
        result = self.run_one(descriptor)
        stdout, stderr, env = dynamic._io_values(descriptor["params"])
        proof = result["failure_evidence"]
        self.assertEqual(proof["expected"]["stdout"]["sha256"], hashlib.sha256((stdout + env).encode()).hexdigest())
        self.assertEqual(proof["observed"]["stdout"]["bytes"], len(stderr.encode()))
        self.assertEqual(proof["observed"]["stderr"]["bytes"], len((stdout + env).encode()))
        serialized = json.dumps(result, ensure_ascii=False)
        self.assertNotIn(stdout, serialized)
        self.assertNotIn(env, serialized)
        self.assertNotIn(self.ctx.t.key, serialized)

    def test_chunked_files_keep_exact_bytes_modes_inventory_and_range_boundaries(self):
        self.platform.fault = "chunked"
        for size in (4095, 4097):
            for window in ("first", "eof", "past_eof", "whole_plus"):
                with self.subTest(size=size, window=window):
                    result = self.run_one(self.case("ranges", encoding="binary", size=size, window=window))
                    self.assert_pass(result)
                    self.assertLessEqual(len(result["request_evidence"]), 8)
                    reads = [event for event in result["request_evidence"]
                             if event["kind"] == "files" and event["method"] == "GET"]
                    self.assertEqual([event["status"] for event in reads], [200, 206])
                    for event in reads:
                        self.assertIsNone(event["headers"]["content-length"])
                        self.assertEqual(event["headers"]["transfer-encoding"], "chunked")
                        self.assertEqual(event["headers"]["x-pt-mode"], "640")
        for family in ("mutations", "metadata", "snapshots"):
            with self.subTest(family=family):
                self.assert_pass(self.run_one(self.case(family)))
        for fault, category in (("chunked_bytes", "file_bytes"), ("chunked_mode", "file_headers"),
                                 ("chunked_eof", "range_bytes_or_eof")):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                result = self.run_one(self.case("ranges", size=4097))
                self.assertEqual(result["status"], "fail", result)
                self.assertEqual(result["failure_category"], category)
                self.assertFalse(result["oracle_verified"])
                self.assertIsNone(result["failure_evidence"]["observed"]["headers"]["content-length"])
                self.assertEqual(result["failure_evidence"]["observed"]["headers"]["transfer-encoding"], "chunked")

    def test_range_metadata_cannot_borrow_mode_credit_from_the_full_read(self):
        for fault, observed_mode in (("range_mode", "777"), ("range_missing_mode", None)):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                result = self.run_one(self.case("ranges", size=4097, window="middle"))
                self.assertEqual(result["status"], "fail", result)
                self.assertEqual(result["failure_category"], "range_headers")
                self.assertFalse(result["oracle_verified"])
                self.assertEqual(result["failure_evidence"]["operation"], "range")
                self.assertEqual(result["failure_evidence"]["expected"],
                                 {"content-length_if_present": "3", "x-pt-mode": "640"})
                reads = [event for event in result["request_evidence"] if event["kind"] == "files"
                         and event["method"] == "GET"]
                self.assertEqual([event["status"] for event in reads], [200, 206])
                self.assertEqual(reads[0]["headers"]["x-pt-mode"], "640")
                self.assertEqual(reads[1]["headers"]["x-pt-mode"], observed_mode)
                self.assertEqual(result["metrics"]["verified_checkpoints"], 1)
                self.assertEqual(result["cleanup"]["status"], "pass")

    def test_lifecycle_local_copy_detectors_and_family_sandboxes_are_isolated(self):
        for journey in dynamic.JOURNEYS:
            self.assert_pass(self.run_one(self.case("snapshots", encoding="lines", mutation="rename", journey=journey)))
        self.assert_pass(self.run_one(self.case("mutations")))
        self.assertNotEqual(self.fixture.slots["snapshots"], self.fixture.slots["mutations"])
        self.assertEqual(len(self.fixture.snapshots), 0)
        self.assertEqual(len(self.fixture.owned), 2)

    def test_aliasing_branch_and_lying_restore_cannot_pass(self):
        for fault, journey in (("alias", "fork"), ("restore", "restore")):
            with self.subTest(fault=fault):
                self.platform.fault = fault
                result = self.run_one(self.case("snapshots", journey=journey, mutation="append"))
                self.assertEqual(result["status"], "fail", result)
                self.assertFalse(result["oracle_verified"])

    def test_named_clone_must_copy_snapshot_bytes_after_parent_head_diverges(self):
        descriptor = self.case("snapshots", journey="clone", mutation="append")
        self.assert_pass(self.run_one(descriptor))
        self.platform.fault = "clone_live_head"
        result = self.run_one(descriptor)
        self.assertEqual(result["status"], "fail", result)
        self.assertEqual(result["failure_category"], "file_bytes")
        self.assertFalse(result["oracle_verified"])
        self.assertEqual(result["oracle_outcome"], "fail")
        proof = result["failure_evidence"]
        self.assertEqual(proof["expected"]["body"]["bytes"], 4097)
        self.assertEqual(proof["observed"]["body"]["bytes"], 4097)
        self.assertNotEqual(proof["expected"]["body"]["sha256"], proof["observed"]["body"]["sha256"])
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertFalse(self.fixture.snapshots)
        self.assertEqual(set(self.platform.disks), {self.fixture.slots["snapshots"]})

    def test_named_clone_preserves_three_distinct_same_size_generations(self):
        dispatch = self.platform.dispatch
        generations = {}
        identities = {}

        def observe_generations(method, url, data):
            code, value, headers = dispatch(method, url, data)
            parts = urlsplit(url).path.strip("/").split("/")
            if method == "POST" and parts[-1] == "clone" and code == 201:
                source, child, snap = parts[2], value["id"], value["snapshot_id"]
                identities.update(source=source, child=child, snapshot=snap)
                generations["snapshot"] = (self.platform.snaps[(source, snap)] / "plain.bin").read_bytes()
                generations["before_clone"] = (self.platform.disks[source] / "plain.bin").read_bytes()
                generations["initial_child"] = (self.platform.disks[child] / "plain.bin").read_bytes()
            elif (method == "POST" and parts[-1] == "exec" and parts[2] == identities.get("source")
                  and "after_write" not in generations):
                source, child, snap = identities["source"], identities["child"], identities["snapshot"]
                generations["after_write"] = (self.platform.disks[source] / "plain.bin").read_bytes()
                generations["child_after_write"] = (self.platform.disks[child] / "plain.bin").read_bytes()
                generations["snapshot_after_write"] = (self.platform.snaps[(source, snap)] / "plain.bin").read_bytes()
            return code, value, headers

        with patch.object(self.platform, "dispatch", side_effect=observe_generations):
            result = self.run_one(self.case("snapshots", journey="clone", mutation="overwrite_middle"))
        self.assert_pass(result)
        snapshot = generations["snapshot"]
        self.assertEqual(snapshot, generations["initial_child"])
        self.assertEqual(snapshot, generations["child_after_write"])
        self.assertEqual(snapshot, generations["snapshot_after_write"])
        self.assertEqual(len(snapshot), len(generations["before_clone"]))
        self.assertEqual(len(snapshot), len(generations["after_write"]))
        self.assertNotEqual(snapshot, generations["before_clone"])
        self.assertNotEqual(snapshot, generations["after_write"])
        self.assertNotEqual(generations["before_clone"], generations["after_write"])

    def test_committed_fork_without_snapshot_identity_fails_and_cleans_discovered_ownership(self):
        protected = self.platform.new_box(name="partial-response-protected")
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"unrelated consumer state")
        self.platform.fault = "missing_fork_snapshot"
        ids = [self.case("snapshots", journey="fork")["case_id"], self.case("execution")["case_id"]]
        result = dynamic.run_cases(self.ctx, ids, fixture=self.fixture, per_case_s=15, cleanup_s=2)
        row = result["results"][0]
        self.assertEqual(row["status"], "fail", result)
        self.assertEqual(row["failure_category"], "snapshot_response_identity")
        self.assertFalse(row["oracle_verified"])
        self.assertEqual(row["oracle_outcome"], "fail")
        self.assertEqual(result["coverage"]["missing_case_ids"], ids[1:])
        self.assertEqual(result["coverage"]["stop_reason"], "fixture_quarantined")
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertFalse(self.fixture.pending)
        self.assertFalse(self.fixture.owned)
        self.assertFalse(self.fixture.snapshots)
        self.assertEqual(set(self.platform.disks), {protected})
        self.assertFalse(self.platform.snaps)
        self.assertNotIn(protected, self.platform.deleted)
        self.assertEqual(sentinel.read_bytes(), b"unrelated consumer state")

    def test_precancelled_and_expired_runs_leave_unstarted_results_missing(self):
        ids = [r["case_id"] for r in dynamic.catalog()[:2]]
        cancel = threading.Event()
        cancel.set()
        result = dynamic.run_cases(self.ctx, ids, fixture=self.fixture, cancel=cancel)
        self.assertEqual(result["results"], [])
        self.assertEqual(result["coverage"]["missing_case_ids"], ids)
        self.assertEqual(self.platform.traces, [])
        another = dynamic.OwnedFixture(self.ctx)
        result = dynamic.run_case(self.ctx, self.case("ranges"), another, deadline=time.monotonic() - 1)
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["failure_category"], "deadline")
        self.assertFalse(result["executed"])
        another.close()

    def test_midcase_cancellation_keeps_remaining_missing_and_cleans_owned_guests(self):
        cancel = threading.Event()
        self.platform.cancel_on_read = cancel
        ids = [self.case("ranges")["case_id"], self.case("mutations")["case_id"]]
        result = dynamic.run_cases(self.ctx, ids, fixture=self.fixture, cancel=cancel, per_case_s=15, cleanup_s=3)
        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(result["results"][0]["status"], "error")
        self.assertEqual(result["results"][0]["failure_category"], "cancelled")
        self.assertEqual(result["coverage"]["missing_case_ids"], ids[1:])
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertFalse(self.fixture.owned)
        self.assertFalse(self.ctx.sandboxes)

    def test_complete_wrong_bytes_remain_failed_when_cancellation_arrives_with_response(self):
        for fault, status, category in ((None, "error", "cancelled"), ("bytes", "fail", "file_bytes")):
            with self.subTest(fault=fault):
                fixture = dynamic.OwnedFixture(self.ctx, cleanup_s=3)
                self.addCleanup(fixture.close)
                self.platform.root = fixture.root
                self.platform.fault = fault
                cancel = threading.Event()
                self.platform.cancel_on_read = cancel
                before = len(self.platform.traces)
                started = time.time()
                result = dynamic.run_cases(self.ctx, [self.case("ranges")["case_id"]], fixture=fixture,
                                           cancel=cancel, per_case_s=15, cleanup_s=3)
                evidence = metrics.dynamic_case_evidence(
                    {"dynamic_cases": {"case_set_sha256": dynamic.bank_sha256()}},
                    result, started, time.time())
                row = result["results"][0]
                self.assertTrue(cancel.is_set())
                self.assertEqual(row["status"], status, row)
                self.assertEqual(row["failure_category"], category)
                self.assertEqual(row["oracle_outcome"], status)
                self.assertFalse(row["oracle_verified"])
                self.assertEqual(evidence["failed"], int(fault == "bytes"))
                self.assertEqual(evidence["observed_failures"], int(fault == "bytes"))
                self.assertEqual(evidence["passed"], 0)
                if fault == "bytes":
                    proof = row["failure_evidence"]
                    self.assertEqual(proof["operation"], "read_all")
                    self.assertNotEqual(proof["expected"]["body"]["sha256"], proof["observed"]["body"]["sha256"])
                # Only independent cleanup may dispatch after the first read's
                # cancellation; the next range request must never be issued.
                reads = [trace for trace in self.platform.traces[before:]
                         if trace[0] == "GET" and trace[1].endswith("/files")]
                self.assertEqual(len(reads), 1)
                self.assertEqual(result["cleanup"]["status"], "pass")
                self.assertFalse(fixture.owned)
                self.assertFalse(self.ctx.sandboxes)
                self.assertFalse(self.platform.disks)
        self.platform.cancel_on_read = None
        self.platform.fault = None

    def test_single_attempt_socket_deadline_is_unproven_not_wrong_bytes(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        # request_timeout bounds cleanup's requests too: at 0.2 s with 1 s of
        # cleanup, a loaded CI lane failed cleanup and filed the case as
        # "cleanup" (main e9420f20, 2026-10-20). Same ordering, 5x the margins.
        self.platform.read_delay_s = 1.5
        result = dynamic.run_case(self.ctx, self.case("ranges"), self.fixture,
                                  deadline=time.monotonic() + 30, request_timeout=1, cleanup_s=10)
        self.assertEqual(result["status"], "error", result)
        self.assertIn(result["failure_category"], ("timeout", "transport"))
        self.assertFalse(result["oracle_verified"])
        self.assertEqual(result["cleanup"]["status"], "pass")

    def test_dynamic_family_window_uses_monotonic_start_despite_wall_steps(self):
        descriptor = self.case("ranges")
        original_fixture = dynamic.OwnedFixture

        def local_fixture(*args, **kwargs):
            fixture = original_fixture(*args, **kwargs)
            fixture.root = self.platform.root
            return fixture

        for offset, expired in ((0, False), (7200, False), (-7200, True)):
            with self.subTest(offset=offset, expired=expired), tempfile.TemporaryDirectory() as root, \
                 patch.object(eng, "ROOT", root), \
                 patch.object(dynamic, "OwnedFixture", side_effect=local_fixture):
                request = {"target": "lane", "duration_s": 20, "warmup_s": 0, "reps": 3,
                           "load": [], "workflows": [], "checks": [], "case_sandbox_budget": 1,
                           "dynamic_cases": {"selection": "explicit", "case_ids": [descriptor["case_id"]],
                               "case_set_id": dynamic.CASE_SET_ID, "case_set_sha256": dynamic.bank_sha256(),
                               "family_concurrency": 1, "per_case_s": 15,
                               "cleanup_s": 3, "request_timeout_s": 1}}
                run = eng.Run(request, "dynamic-clock-window")
                run.t_run0 = time.time() - (21 if expired else 0)
                run.run_clock0 = time.perf_counter() - (21 if expired else 0)
                clock = SimpleNamespace(time=lambda: time.time() + offset,
                                        perf_counter=time.perf_counter, monotonic=time.monotonic, sleep=time.sleep)
                before = len(self.platform.traces)
                try:
                    with patch.object(eng, "time", clock):
                        run._dynamic_loop(self.ctx, run.t_run0 + 20)
                    results = run.dynamic_cases["results"]
                    physical = self.platform.traces[before:]
                    if expired:
                        self.assertEqual(physical, [], "expired independent load cannot admit a late family")
                        self.assertEqual(results, [])
                    else:
                        self.assertEqual([row["case_id"] for row in results], [descriptor["case_id"]])
                        self.assert_pass(results[0])
                        self.assertTrue(any(method == "POST" and path == "/v1/sandboxes"
                                            for method, path, _, _ in physical))
                        self.assertEqual(run.dynamic_cases["cleanup"]["status"], "pass")
                    self.assertFalse(self.platform.disks)
                    self.assertFalse(self.platform.snaps)
                finally:
                    run.rd.close()

    def test_family_workers_share_cumulative_budget_and_keep_cancelled_bank_unproven(self):
        ids = [self.case(family)["case_id"] for family in ("ranges", "mutations", "execution")]
        protected = self.platform.new_box(name="family-worker-protected")
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"unrelated family consumer state")
        self.platform.fault = "create_refusal"
        for cancelled in (False, True):
            with self.subTest(cancelled=cancelled), tempfile.TemporaryDirectory() as root, \
                 patch.object(eng, "ROOT", root):
                request = {"target": "lane", "duration_s": 20, "warmup_s": 0, "reps": 3,
                           "load": [], "workflows": [], "checks": [], "case_sandbox_budget": 1,
                           "dynamic_cases": {"selection": "explicit", "case_ids": ids,
                               "case_set_id": dynamic.CASE_SET_ID, "case_set_sha256": dynamic.bank_sha256(),
                               "family_concurrency": 1 if cancelled else 3, "per_case_s": 15,
                               "cleanup_s": 3, "request_timeout_s": 1}}
                run = eng.Run(request, "dynamic-family-workers")
                run.t_run0 = time.time()
                run.run_clock0 = time.perf_counter()
                self.platform.cancel_on_create = run.stop if cancelled else None
                before = len(self.platform.traces)
                try:
                    run._dynamic_loop(self.ctx, run.t_run0 + 20)
                    raw = run.dynamic_cases
                    rows = raw["results"]
                    evidence = metrics.dynamic_case_evidence(request, raw, run.t_run0, run.t_run0 + 20)
                    creates = [trace for trace in self.platform.traces[before:]
                               if trace[:2] == ("POST", "/v1/sandboxes")]
                    self.assertEqual(len(creates), 1, "refused creation still consumes the one shared reservation")
                    self.assertEqual(raw["coverage"]["creates_reserved"], 1)
                    self.assertEqual(raw["coverage"]["shared_create_budget"], 1)
                    self.assertEqual(raw["coverage"]["selected"], 3)
                    self.assertEqual(raw["cleanup"]["status"], "pass")
                    self.assertEqual(raw["cleanup"]["remaining_sandboxes"], 0)
                    self.assertEqual(raw["cleanup"]["remaining_snapshots"], 0)
                    self.assertFalse(raw["cleanup"]["pending_operations"])
                    self.assertEqual(self.ctx.t.run_created, 0, "family bank cannot consume its caller's budget")
                    self.assertEqual(self.ctx.sandboxes, [])
                    self.assertEqual(set(self.platform.disks), {protected})
                    self.assertNotIn(protected, self.platform.deleted)
                    self.assertEqual(sentinel.read_bytes(), b"unrelated family consumer state")
                    self.assertEqual(evidence["passed"], 0)
                    self.assertFalse(evidence["complete"])
                    self.assertTrue(evidence["cleanup_verified"])
                    self.assertFalse(run.worker_errors)
                    if cancelled:
                        self.assertEqual([(row["case_id"], row["status"], row["failure_category"]) for row in rows],
                                         [(ids[0], "fail", "create_contract")])
                        self.assertEqual(raw["coverage"]["completed"], 1)
                        self.assertEqual(evidence["observed"], 1)
                        self.assertEqual(evidence["failed"], 1)
                        self.assertEqual(evidence["unproven"], evidence["defined"] - 1)
                        self.assertTrue(run.stop.is_set())
                    else:
                        self.assertEqual({row["case_id"] for row in rows}, set(ids))
                        self.assertEqual(Counter(row["status"] for row in rows), {"fail": 1, "skip": 2})
                        self.assertEqual({row["failure_category"] for row in rows}, {"create_contract", "prerequisite"})
                        self.assertEqual(raw["coverage"]["completed"], 3)
                        self.assertEqual(evidence["failed"], 1)
                        self.assertEqual(evidence["unproven"], evidence["defined"] - 1)
                    persisted = json.loads(Path(run.rd.path("dynamic-cases.json")).read_text())
                    self.assertEqual(persisted["results"], rows)
                    self.assertEqual(persisted["cleanup"], raw["cleanup"])
                finally:
                    self.platform.cancel_on_create = None
                    run.rd.close()

    def test_related_recipes_share_guests_without_spending_the_callers_budget(self):
        ids = [self.case(family)["case_id"] for family in ("mutations", "transactions", "execution", "pipeline", "history")]
        ids.append(self.case("snapshots", journey="stop_start")["case_id"])
        original = dynamic.OwnedFixture

        def local_fixture(*args, **kwargs):
            fixture = original(*args, **kwargs)
            fixture.root = self.platform.root  # Local adapter maps this namespace into each guest's separate real disk.
            return fixture

        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root), \
                patch.object(dynamic, "OwnedFixture", side_effect=local_fixture):
            request = {"target": "lane", "duration_s": 30, "warmup_s": 0, "reps": 3,
                       "load": [], "workflows": [], "checks": [], "case_sandbox_budget": 4,
                       "dynamic_cases": {"selection": "explicit", "case_ids": ids,
                           "case_set_id": dynamic.CASE_SET_ID, "case_set_sha256": dynamic.bank_sha256(),
                           "family_concurrency": 3, "per_case_s": 20, "cleanup_s": 3, "request_timeout_s": 30}}
            run = eng.Run(request, "dynamic-shared-groups")
            run.t_run0 = time.time()
            run.run_clock0 = time.perf_counter()
            try:
                run._dynamic_loop(self.ctx, run.t_run0 + 30)
                raw = run.dynamic_cases
                self.assertFalse(run.worker_errors)
                self.assertEqual({row["case_id"] for row in raw["results"]}, set(ids))
                self.assertTrue(all(row["status"] == "pass" and row["oracle_verified"] for row in raw["results"]), raw["results"])
                self.assertEqual(raw["coverage"]["creates_reserved"], 4, "three reusable guests plus one historical branch")
                self.assertEqual(raw["cleanup"]["status"], "pass")
                self.assertEqual((raw["cleanup"]["remaining_sandboxes"], raw["cleanup"]["remaining_snapshots"]), (0, 0))
                self.assertFalse(raw["cleanup"]["pending_operations"])
                self.assertEqual(self.ctx.t.run_created, 0)
                self.assertEqual(self.ctx.sandboxes, [])
                self.assertEqual(self.platform.disks, {})
            finally:
                run.rd.close()

    def test_private_adapter_reserves_real_context_budget_before_any_request(self):
        self.ctx.t.budget_sandboxes = 0
        self.fixture.guard = dynamic.Guard(time.monotonic() + 600, request_timeout=300)
        with self.assertRaises(Skip):
            self.fixture.bound.create()
        self.assertFalse(self.platform.traces)
        self.assertEqual(self.ctx.created, 0)
        self.assertEqual(self.ctx.reserved, 0)

    def test_budget_and_missing_guest_prerequisites_never_pass(self):
        self.ctx.t.budget_sandboxes = 0
        result = self.run_one(self.case("ranges"))
        self.assertEqual(result["status"], "skip")
        self.assertFalse(result["oracle_verified"])
        self.assertEqual(self.platform.traces, [])
        self.assertEqual(self.ctx.t.budget_sandboxes, 0)

    def test_missing_python_and_production_target_cannot_certify_cases(self):
        self.platform.fault = "python"
        result = self.run_one(self.case("ranges"))
        self.assertEqual(result["status"], "error", result)
        self.assertEqual(result["failure_category"], "guest_execution")
        self.assertFalse(result["oracle_verified"])
        self.assertFalse(self.fixture.owned)
        self.platform.fault = None
        self.ctx.t.api = "https://api.platinum.dev"
        before = len(self.platform.traces)
        result = self.run_one(self.case("ranges"))
        self.assertEqual(result["status"], "skip")
        self.assertFalse(result["executed"])
        self.assertEqual(len(self.platform.traces), before)

    def test_unknown_altered_or_duplicate_cases_rejected_before_mutation(self):
        row = self.case("ranges")
        altered = copy.deepcopy(row)
        altered["params"]["size"] += 1
        with self.assertRaises(ValueError):
            self.run_one(altered)
        with self.assertRaises(ValueError):
            dynamic.run_cases(self.ctx, [row["case_id"], row["case_id"]])
        with self.assertRaises(ValueError):
            dynamic.run_cases(self.ctx, ["unknown"])
        self.assertEqual(self.platform.traces, [])

    def test_only_owned_resources_are_deleted_and_cleanup_failure_invalidates_pass(self):
        unrelated = self.platform.new_box()
        self.ctx.sandboxes.append(unrelated)
        row = self.case("ranges")
        self.platform.fault = "cleanup"
        result = dynamic.run_cases(self.ctx, [row["case_id"]], fixture=self.fixture,
                                   cleanup_s=1, per_case_s=15)
        self.assertEqual(result["results"][0]["status"], "error", result)
        self.assertEqual(result["results"][0]["failure_category"], "cleanup")
        self.assertFalse(result["results"][0]["oracle_verified"])
        self.assertEqual(result["results"][0]["oracle_outcome"], "pass")
        self.assertEqual(result["coverage"]["passing"], 0)
        self.assertGreater(result["results"][0]["metrics"]["verified_checkpoints"], 0)
        # The per-case oracle and root cleanup succeeded before final owned
        # guest deletion failed; neither is final passing qualification.
        self.assertEqual(result["results"][0]["cleanup"]["status"], "pass")
        self.assertNotIn(unrelated, self.platform.deleted)
        self.assertIn(unrelated, self.ctx.sandboxes)
        self.platform.fault = None
        cleanup = self.fixture.close()
        self.assertEqual(cleanup["status"], "pass")
        self.assertEqual(self.ctx.sandboxes, [unrelated])
        self.assertEqual(result["results"][0]["status"], "error")
        self.assertFalse(result["results"][0]["oracle_verified"])
        self.assertEqual(result["results"][0]["oracle_outcome"], "pass")

    def test_per_case_cleanup_failure_retains_prior_oracle_outcome(self):
        original = self.ctx._req

        def reject_root_cleanup(method, path, *args, **kwargs):
            if method == "POST" and path.endswith("/exec"):
                body = args[0] if args else {}
                if "print(json.dumps(not os.path.lexists(root)))" in str(body):
                    self.platform.fault = "cleanup"
                    return 503, {"code": "offline-cleanup-rejected"}, {}
            return original(method, path, *args, **kwargs)

        with patch.object(self.ctx, "_req", side_effect=reject_root_cleanup):
            result = self.run_one(self.case("ranges"))
        self.assertEqual(result["status"], "error", result)
        self.assertEqual(result["failure_category"], "cleanup")
        self.assertEqual(result["oracle_outcome"], "pass")
        self.assertFalse(result["oracle_verified"])
        self.assertEqual(result["cleanup"]["status"], "error")
        self.platform.fault = None
        self.fixture.close()
        self.assertEqual(result["status"], "error")

    def test_acknowledged_snapshot_delete_with_inventory_residue_revokes_passing_credit(self):
        self.platform.fault = "snapshot_delete_noop"
        result = dynamic.run_case(self.ctx, self.case("snapshots", journey="restore"), self.fixture,
                                  deadline=time.monotonic() + 15, cleanup_s=0.3)
        self.assertEqual(result["status"], "error", result)
        self.assertEqual(result["failure_category"], "cleanup")
        self.assertEqual(result["oracle_outcome"], "pass")
        self.assertFalse(result["oracle_verified"])
        self.assertIn("snapshot", result["cleanup"]["failure_categories"])
        self.assertEqual(result["cleanup"]["remaining_snapshots"], 1)
        self.assertTrue(self.platform.deleted_snapshots)
        self.assertEqual(set(self.fixture.snapshots), set(self.platform.snaps))
        self.platform.fault = None
        self.assertEqual(self.fixture.close()["status"], "pass")
        self.assertFalse(self.fixture.owned)
        self.assertFalse(self.fixture.snapshots)
        self.assertFalse(self.platform.disks)
        self.assertFalse(self.platform.snaps)

    def test_oracle_failure_is_not_reclassified_as_prior_pass_by_failed_final_cleanup(self):
        original = self.platform.dispatch

        def corrupt_then_reject_cleanup(method, url, data):
            if method == "DELETE":
                self.platform.fault = "cleanup"
            return original(method, url, data)

        self.platform.fault = "bytes"
        with patch.object(self.platform, "dispatch", side_effect=corrupt_then_reject_cleanup):
            result = dynamic.run_cases(self.ctx, [self.case("ranges")["case_id"]],
                                       fixture=self.fixture, cleanup_s=1, per_case_s=15)
        row = result["results"][0]
        self.assertEqual(row["status"], "fail", result)
        self.assertEqual(row["oracle_outcome"], "fail")
        self.assertFalse(row["oracle_verified"])
        self.assertEqual(result["cleanup"]["status"], "error")
        self.assertEqual(result["coverage"]["passing"], 0)
        self.platform.fault = None
        self.assertEqual(self.fixture.close()["status"], "pass")

    def test_native_operation_response_windows_exceed_server_wait_without_blanket_timeouts(self):
        self.window_patch.stop()
        row = self.case("snapshots", journey="fork")
        with patch.object(self.ctx, "req", wraps=self.ctx.req) as requests:
            result = dynamic.run_case(self.ctx, row, self.fixture,
                                      deadline=time.monotonic() + 600, cleanup_s=3)
        self.assert_pass(result)
        fork_calls = [call for call in requests.call_args_list
                      if call.args[0] == "POST" and call.args[1].endswith("/fork")]
        self.assertEqual(len(fork_calls), 1)
        self.assertGreater(fork_calls[0].kwargs["timeout"], 180)
        ordinary = [call for call in requests.call_args_list
                    if call.args[0] == "GET" or call.args[1].endswith("/exec")]
        self.assertTrue(ordinary)
        self.assertTrue(all(call.kwargs["timeout"] <= 30 for call in ordinary))
        self.assertGreater(result["metrics"]["request_elapsed_ms"], 0)

    def test_side_effect_requires_response_and_cleanup_budget_before_dispatch(self):
        row = self.case("snapshots", journey="fork")
        self.window_patch.stop()
        result = dynamic.run_case(self.ctx, row, self.fixture,
                                  deadline=time.monotonic() + 179, cleanup_s=1)
        self.assertEqual(result["status"], "error", result)
        self.assertEqual(result["failure_category"], "operation_budget")
        self.assertFalse(self.platform.traces)
        self.assertFalse(self.fixture.pending)

    def test_lost_committed_responses_reconcile_exact_owned_resources_without_retry(self):
        unrelated = self.platform.new_box(name="unrelated", metadata={"forkedFrom": "sbx_someone_else"})
        for operation in ("create", "snapshot", "fork", "clone"):
            with self.subTest(operation=operation):
                fixture = dynamic.OwnedFixture(self.ctx, cleanup_s=2)
                self.addCleanup(fixture.close)
                self.platform.root = fixture.root
                before_serial = self.platform.serial
                original = self.ctx._req
                lost = []
                born = []

                def drop(method, path, *args, **kwargs):
                    actual = original(method, path, *args, **kwargs)
                    match = path == "/v1/sandboxes" if operation == "create" else path.endswith("/" + operation)
                    if method == "POST" and match and not lost:
                        lost.append(path)
                        return 0, {"error": "offline response lost after commit"}, actual[2]
                    return actual

                descriptor = self.case("ranges") if operation == "create" else self.case(
                    "snapshots", journey={"snapshot": "restore", "fork": "fork", "clone": "clone"}[operation])
                with patch.object(self.ctx, "_req", side_effect=drop), patch(
                        "core.BORN_HOOK", side_effect=lambda ctx, sid: born.append(sid)):
                    result = dynamic.run_cases(self.ctx, [descriptor["case_id"]], fixture=fixture,
                                               per_case_s=15, cleanup_s=2)
                self.assertEqual(len(lost), 1)
                self.assertEqual(result["results"][0]["status"], "error", result)
                self.assertFalse(result["results"][0]["oracle_verified"])
                self.assertEqual(result["cleanup"]["status"], "error" if operation == "snapshot" else "pass", result)
                self.assertEqual(bool(fixture.pending), operation == "snapshot")
                self.assertFalse(fixture.owned)
                self.assertEqual(set(self.platform.disks), {unrelated})
                self.assertNotIn(unrelated, self.platform.deleted)
                self.assertEqual(len(set(born)), self.platform.serial - before_serial)

    def test_empty_inventory_does_not_prove_unknown_post_never_committed(self):
        self.fixture.mutation_admission = dynamic.MutationAdmission(8)
        original = self.ctx._req
        attempts = []

        def unknown(method, path, *args, **kwargs):
            if method == "POST" and path == "/v1/sandboxes":
                attempts.append(path)
                return 0, {"error": "offline acceptance unknown"}, 0
            return original(method, path, *args, **kwargs)

        with patch.object(self.ctx, "_req", side_effect=unknown):
            result = dynamic.run_cases(self.ctx, [self.case("ranges")["case_id"]], fixture=self.fixture,
                                       per_case_s=15, cleanup_s=0.2)
        self.assertEqual(len(attempts), 1)  # No blind create retry.
        self.assertEqual(result["cleanup"]["status"], "error")
        self.assertEqual(len(result["cleanup"]["pending_operations"]), 1)
        self.assertEqual(result["cleanup"]["remaining_sandboxes"], 0)
        self.assertFalse(result["results"][0]["oracle_verified"])

    def test_http_wrong_existing_sandbox_ids_never_adopt_mutate_notify_or_delete_protected_guest(self):
        protected = self.platform.new_box(name="protected", metadata={"forkedFrom": "sbx_unrelated"})
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"independent protected client state")
        for operation in ("create", "fork", "clone"):
            with self.subTest(operation=operation):
                fixture = dynamic.OwnedFixture(self.ctx, cleanup_s=2)
                self.addCleanup(fixture.close)
                self.platform.root = fixture.root
                self.platform.wrong_ids = {operation: protected}
                descriptor = self.case("ranges") if operation == "create" else self.case(
                    "snapshots", journey=operation)
                second = self.case("execution")["case_id"]
                before = len(self.platform.traces)
                born = []
                with patch("core.BORN_HOOK", side_effect=lambda ctx, sid: born.append(sid)):
                    result = dynamic.run_cases(self.ctx, [descriptor["case_id"], second], fixture=fixture,
                                               per_case_s=15, cleanup_s=2)
                self.assertEqual(result["results"][0]["status"], "fail", result)
                self.assertEqual(result["results"][0]["failure_category"], "ownership_response_identity")
                self.assertFalse(result["results"][0]["oracle_verified"])
                self.assertEqual(result["results"][0]["oracle_outcome"], "fail")
                self.assertEqual(result["coverage"]["missing_case_ids"], [second])
                self.assertEqual(result["coverage"]["stop_reason"], "fixture_quarantined")
                self.assertEqual(result["cleanup"]["status"], "pass", result)
                self.assertEqual(set(self.platform.disks), {protected})  # Actual A was discovered/deleted.
                self.assertEqual(sentinel.read_bytes(), b"independent protected client state")
                self.assertNotIn(protected, self.ctx.sandboxes)
                self.assertNotIn(protected, born)
                self.assertNotIn(protected, self.platform.deleted)
                self.assertFalse(any(method != "GET" and f"/sandboxes/{protected}" in path
                                     for method, path, _, _ in self.platform.traces[before:]))
                self.platform.wrong_ids = {}

    def test_http_wrong_snapshot_ids_never_restore_or_delete_foreign_snapshot(self):
        protected = self.platform.new_box(name="protected-snapshot")
        Path(self.platform.disks[protected], "sentinel").write_bytes(b"protected snapshot bytes")
        code, snapshot, _ = self.ctx.req("POST", f"/v1/sandboxes/{protected}/snapshot", {})
        self.assertEqual(code, 202)
        foreign = snapshot["id"]
        for operation in ("snapshot", "fork_snapshot", "clone_snapshot"):
            with self.subTest(operation=operation):
                fixture = dynamic.OwnedFixture(self.ctx, cleanup_s=2)
                self.addCleanup(fixture.close)
                self.platform.root = fixture.root
                self.platform.wrong_ids = {operation: foreign}
                journey = {"snapshot": "restore", "fork_snapshot": "fork", "clone_snapshot": "clone"}[operation]
                before = len(self.platform.traces)
                result = dynamic.run_cases(self.ctx, [self.case("snapshots", journey=journey)["case_id"]],
                                           fixture=fixture, per_case_s=15, cleanup_s=2)
                self.assertEqual(result["results"][0]["status"], "fail", result)
                self.assertIn(result["results"][0]["failure_category"],
                              ("ownership_response_identity", "snapshot_response_identity"))
                self.assertEqual(result["cleanup"]["status"], "pass", result)
                self.assertEqual(result["results"][0]["oracle_outcome"], "fail")
                self.assertIn((protected, foreign), self.platform.snaps)
                self.assertNotIn(foreign, [snap for _, snap in self.platform.restored_snapshots])
                self.assertNotIn(foreign, [snap for _, snap in self.platform.deleted_snapshots])
                self.assertEqual(set(self.platform.disks), {protected})
                self.assertFalse(any(foreign in path and method in ("POST", "DELETE")
                                     for method, path, _, _ in self.platform.traces[before:]))
                self.platform.wrong_ids = {}

    def test_unknown_restore_mutation_quarantines_and_stops_bank_before_reused_root(self):
        original = self.ctx._req
        lost = []

        def drop_restore(method, path, *args, **kwargs):
            actual = original(method, path, *args, **kwargs)
            if method == "POST" and path.endswith("/restore") and not lost:
                lost.append(path)
                return 0, {"error": "offline restore completion unknown"}, actual[2]
            return actual

        ids = [self.case("snapshots", journey="restore")["case_id"],
               self.case("snapshots", journey="stop_start")["case_id"]]
        with patch.object(self.ctx, "_req", side_effect=drop_restore):
            result = dynamic.run_cases(self.ctx, ids, fixture=self.fixture, per_case_s=15, cleanup_s=0.5)
        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(result["results"][0]["status"], "error")
        self.assertEqual(result["coverage"]["missing_case_ids"], ids[1:])
        self.assertTrue(result["cleanup"]["quarantined"])
        self.assertEqual(result["cleanup"]["status"], "error")
        self.assertTrue(any(op["kind"] == "mutation:restore" for op in result["cleanup"]["pending_operations"]))

    def test_wrong_preexisting_child_with_matching_lineage_is_not_new_ownership(self):
        self.assert_pass(self.run_one(self.case("snapshots", journey="stop_start")))
        source = self.fixture.slots["snapshots"]
        self.platform.disks[source].mkdir(exist_ok=True)
        protected = self.platform.new_box(source=self.platform.disks[source], name="old-child",
                                          metadata={"forkedFrom": source, "snapshotId": "snap_old"})
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"old child must remain untouched")
        self.platform.wrong_ids = {"fork": protected}
        born = []
        with patch("core.BORN_HOOK", side_effect=lambda ctx, sid: born.append(sid)):
            result = dynamic.run_cases(self.ctx, [self.case("snapshots", journey="fork")["case_id"]],
                                       fixture=self.fixture, per_case_s=15, cleanup_s=2)
        self.assertEqual(result["results"][0]["status"], "fail", result)
        self.assertEqual(result["results"][0]["failure_category"], "ownership_response_identity")
        self.assertEqual(result["cleanup"]["status"], "pass")
        self.assertEqual(set(self.platform.disks), {protected})
        self.assertNotIn(protected, born)
        self.assertNotIn(protected, self.platform.deleted)
        self.assertEqual(sentinel.read_bytes(), b"old child must remain untouched")

    def test_wrong_restore_identity_never_notifies_foreign_guest_and_quarantines_source(self):
        protected = self.platform.new_box(name="restore-protected")
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"protected restore guest")
        self.platform.wrong_ids = {"restore": protected}
        born = []
        with patch("core.BORN_HOOK", side_effect=lambda ctx, sid: born.append(sid)):
            result = dynamic.run_cases(self.ctx, [self.case("snapshots", journey="restore")["case_id"]],
                                       fixture=self.fixture, per_case_s=15, cleanup_s=0.5)
        self.assertEqual(result["results"][0]["status"], "fail", result)
        self.assertEqual(result["results"][0]["failure_category"], "ownership_response_identity")
        self.assertTrue(result["cleanup"]["quarantined"])
        self.assertNotIn(protected, born)
        self.assertNotIn(protected, self.platform.deleted)
        self.assertEqual(set(self.platform.disks), {protected})
        self.assertEqual(sentinel.read_bytes(), b"protected restore guest")

    def test_supplied_fixture_uses_invocation_cleanup_and_request_caps(self):
        self.assert_pass(self.run_one(self.case("ranges")))
        self.fixture.cleanup_s, self.fixture.request_timeout = 120, 300
        self.platform.fault = "cleanup"
        with patch.object(self.ctx, "req", wraps=self.ctx.req) as requests:
            result = dynamic.run_cases(self.ctx, [], fixture=self.fixture,
                                       cleanup_s=0.2, request_timeout=0.05)
        self.assertEqual(self.fixture.cleanup_s, 0.2)
        self.assertEqual(self.fixture.request_timeout, 0.05)
        self.assertEqual(result["cleanup"]["status"], "error")
        self.assertTrue(requests.call_args_list)
        self.assertTrue(all(call.kwargs["timeout"] <= 0.05 for call in requests.call_args_list))
        self.platform.fault = None
        self.fixture.cleanup_s, self.fixture.request_timeout = 3, 30

    def test_result_records_exclude_credentials_and_payload_bodies(self):
        row = self.run_one(self.case("execution", env="shell_literal", io="unicode"))
        self.assert_pass(row)
        serialized = json.dumps(row)
        self.assertNotIn(self.ctx.t.key, serialized)
        self.assertNotIn("$HOME", serialized)
        self.assertNotIn("stdout", serialized)
        self.assertEqual(row["definition_sha256"], self.case("execution", env="shell_literal", io="unicode")["definition_sha256"])


class LocalPlatformLifetimeTests(unittest.TestCase):
    def test_delete_accepts_owned_backing_directories_already_removed_by_case_cleanup(self):
        platform = LocalPlatform()
        self.addCleanup(platform.close)
        ctx = Ctx(Target("offline", f"http://127.0.0.1:{platform.server.server_port}",
                         "not-a-credential"), "already-cleaned-backing")
        sid, _ = ctx.create()
        code, result, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {})
        self.assertEqual(code, 202)
        snap = result["id"]
        shutil.rmtree(platform.snaps[(sid, snap)])
        self.assertEqual(ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")[0], 204)
        shutil.rmtree(platform.disks[sid])
        self.assertEqual(ctx.delete(sid), 204)
        self.assertFalse(platform.disks)
        self.assertFalse(platform.snaps)

    def test_real_backing_deletion_error_retains_ownership_and_does_not_acknowledge_success(self):
        platform = LocalPlatform()
        self.addCleanup(platform.close)
        ctx = Ctx(Target("offline", f"http://127.0.0.1:{platform.server.server_port}",
                         "not-a-credential"), "failed-backing-delete")
        sid, _ = ctx.create()
        directory = platform.disks[sid]
        shutil.rmtree(directory)
        directory.write_bytes(b"unexpected-backing-type")
        self.assertEqual(ctx.delete(sid), 500)
        self.assertIn(sid, platform.disks)
        self.assertEqual(directory.read_bytes(), b"unexpected-backing-type")

    def test_snapshot_delete_reclaims_files_without_deleting_source(self):
        platform = LocalPlatform()
        self.addCleanup(platform.close)
        platform.root = "/root"
        ctx = Ctx(Target("offline", f"http://127.0.0.1:{platform.server.server_port}",
                         "not-a-credential"), "snapshot-delete-files")
        sid, _ = ctx.create()
        ctx.exec(sid, "printf retained-source > /root/data")
        code, result, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {})
        self.assertEqual(code, 202)
        snap = result["id"]
        directory = platform.snaps[(sid, snap)]
        self.assertEqual(ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")[0], 204)
        self.assertFalse(directory.exists())
        self.assertEqual((platform.disks[sid] / "data").read_bytes(), b"retained-source")

    def test_sandbox_delete_reclaims_owned_files_without_following_external_links(self):
        platform = LocalPlatform()
        self.addCleanup(platform.close)
        ctx = Ctx(Target("offline", f"http://127.0.0.1:{platform.server.server_port}",
                         "not-a-credential"), "sandbox-delete-files")
        sid, _ = ctx.create()
        directory = platform.disks[sid]
        protected = platform.disks[platform.new_box()]
        (protected / "sentinel").write_bytes(b"independent-owned-state")
        (directory / "external").symlink_to(protected, target_is_directory=True)
        self.assertEqual(ctx.delete(sid), 204)
        self.assertFalse(directory.exists())
        self.assertEqual((protected / "sentinel").read_bytes(), b"independent-owned-state")

    def test_close_drains_request_users_before_removing_owned_files(self):
        platform = LocalPlatform()
        owned = Path(platform.tmp.name) / "request-owned"
        owned.write_text("fixture-alive")
        entered, release = threading.Event(), threading.Event()
        closing, closed = threading.Event(), threading.Event()
        responses, errors = [], []
        original_dispatch = platform.dispatch
        original_close = platform.server.server_close

        def dispatch(method, url, data):
            if urlsplit(url).path == "/fixture-owned":
                entered.set()
                if not release.wait(5):
                    raise TimeoutError("request fixture was not released")
                return 200, {"data": owned.read_text()}, {}
            return original_dispatch(method, url, data)

        def server_close():
            closing.set()
            original_close()

        def request():
            try:
                with urllib.request.urlopen(
                        f"http://127.0.0.1:{platform.server.server_port}/fixture-owned", timeout=5) as response:
                    responses.append((response.status, json.load(response)))
            except Exception as exc:
                errors.append(exc)

        def close():
            try:
                platform.close()
            except Exception as exc:
                errors.append(exc)
            finally:
                closed.set()

        platform.dispatch = dispatch
        platform.server.server_close = server_close
        client = threading.Thread(target=request, daemon=True)
        closer = threading.Thread(target=close, daemon=True)
        try:
            client.start()
            self.assertTrue(entered.wait(3), "request did not reach its owned file")
            closer.start()
            self.assertTrue(closing.wait(3), "server did not enter request-worker drain")
            # Let a broken non-draining close finish while the request remains
            # blocked. This is a lifecycle barrier, not a latency assertion.
            closed.wait(1)
        finally:
            release.set()
            if client.ident is not None:
                client.join(5)
            if closer.ident is not None:
                closer.join(5)
            else:
                platform.close()
        self.assertFalse(client.is_alive())
        self.assertFalse(closer.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(responses, [(200, {"data": "fixture-alive"})])
        self.assertFalse(owned.exists())


class ContextCreationBudgetTests(unittest.TestCase):
    def test_parallel_creates_cannot_exceed_one_checks_budget_or_spend_another_checks(self):
        platform = LocalPlatform()
        self.addCleanup(platform.close)
        target = Target("offline", f"http://127.0.0.1:{platform.server.server_port}",
                        "not-a-credential", budget_sandboxes=1)
        ctx = Ctx(target, "parallel-budget")

        def cleanup():
            for sid in list(platform.disks):
                self.assertEqual(ctx.delete(sid), 204)
            self.assertFalse(platform.disks)

        self.addCleanup(cleanup)
        first_reserved, second_started, second_at_target = (threading.Event() for _ in range(3))
        second_finished = threading.Event()
        reserve = target.reserve

        def pause_first_run_reservation(n=1):
            if not first_reserved.is_set():
                reserve(n)
                first_reserved.set()
                if not second_started.wait(3):
                    raise TimeoutError("second creator did not start")
                # Give the competing creator the critical check/count interval.
                # A corrected per-check transaction keeps it out of Target.reserve.
                if second_at_target.wait(0.25) and not second_finished.wait(3):
                    raise TimeoutError("competing create did not finish")
            else:
                second_at_target.set()
                reserve(n)

        def create(index):
            if index:
                if not first_reserved.wait(3):
                    raise TimeoutError("first creator did not reserve")
                second_started.set()
            try:
                return ctx.create(wait=False)[0]
            except Skip:
                return None
            finally:
                if index:
                    second_finished.set()

        with patch.object(target, "reserve", side_effect=pause_first_run_reservation):
            created = g.parallel(2, create)
        self.assertIsNotNone(created[0])
        self.assertIsNone(created[1])
        self.assertEqual(set(platform.disks), {created[0]})
        self.assertEqual(ctx.sandboxes, [created[0]])
        self.assertEqual(ctx.created, 1)
        self.assertEqual([method for method, *_ in platform.traces], ["POST"])

        # The cap belongs to this check, not every check sharing the Target.
        other = Ctx(target, "independent-budget")
        second, _ = other.create(wait=False)
        self.assertNotEqual(second, created[0])
        self.assertEqual(set(platform.disks), {created[0], second})
        with self.assertRaises(Skip):
            ctx.create(wait=False)
        self.assertEqual([method for method, *_ in platform.traces], ["POST", "POST"])


if __name__ == "__main__":
    unittest.main()

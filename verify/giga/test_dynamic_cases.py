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
import tempfile
import threading
import time
import unittest
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

import dynamic_cases as dynamic
import loadlab_engine as eng
import loadlab_metrics as metrics
from core import Ctx, Skip, Target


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

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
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
            shutil.copytree(source, destination)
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
            shutil.copytree(self.disks[sid], dest)
            self.snaps[(sid, snap)] = dest
            return 202, {"id": self.wrong_ids.get("snapshot", snap)}, {}
        if operation == "snapshots":
            if method == "DELETE":
                self.deleted_snapshots.append((sid, parts[4]))
                if self.fault != "snapshot_delete_noop":
                    self.snaps.pop((sid, parts[4]), None)
                return 204, b"", {}
            return 200, [{"id": snap, "sandboxId": box} for box, snap in self.snaps if box == sid], {}
        if operation == "restore":
            snap = body["snapshot_id"]
            self.restored_snapshots.append((sid, snap))
            if self.fault != "restore":
                shutil.rmtree(self.disks[sid])
                shutil.copytree(self.snaps[(sid, snap)], self.disks[sid])
            return 200, {"id": self.wrong_ids.get("restore", sid), "snapshot_id": snap}, {}
        if operation in ("fork", "clone"):
            snap = body.get("snapshot_id")
            if operation == "fork":
                self.snapshot_serial += 1
                snap = "snap_local_" + str(self.snapshot_serial)
                destination = Path(self.tmp.name, snap)
                shutil.copytree(self.disks[sid], destination)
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


if __name__ == "__main__":
    unittest.main()

"""Offline oracle falsification, not evidence of a live lifecycle/load run.

Guest snippets use real local files/fsync/links, logical sparse extents, rename
and unlink/recreation. Only transport is replaced; corruption must fail even
when all aliases agree. Local tree copies falsify rollback/isolation oracles,
not Platinum lifecycle behavior or physical sparse allocation.
"""
import hashlib
import http.server
import json
import copy
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import checks_wf_files as files
import core
import dynamic_cases as dynamic
from core import Ctx, Fail, Skip, Target


class LocalGuest(Ctx):
    def __init__(self):
        super().__init__(Target("fixture", "http://127.0.0.1:1", "fixture",
                                meta={"file_workflow_isolated": True}), "offline")

    def exec(self, sid, cmd, timeout_ms=30000, check_rc=True):
        args = shlex.split(cmd)
        if args[:2] != ["python3", "-c"]:
            raise AssertionError(f"unexpected local command {args[:2]}")
        result = subprocess.run([sys.executable, *args[1:]], capture_output=True, text=True,
                                timeout=timeout_ms / 1000)
        if check_rc and result.returncode:
            raise Fail(f"local guest exit {result.returncode}: {result.stderr}")
        return result.stdout, result.returncode, 0


def local_put(ctx, sid, path, data, mode=None, **kwargs):
    Path(path).write_bytes(data)
    if mode is not None:
        os.chmod(path, int(mode, 8))
    return {}, 0


def local_get(ctx, sid, path, **kwargs):
    try:
        return 200, Path(path).read_bytes(), {}, 0
    except FileNotFoundError:
        return 404, b"missing", {}, 0

def copy_fixture(source, destination):
    """A local snapshot copy preserving modes, symlinks and hardlink groups."""
    inodes = {}

    def copy_file(src, dst):
        st = os.stat(src)
        key = (st.st_dev, st.st_ino)
        if key in inodes:
            os.link(inodes[key], dst)
            return dst
        inodes[key] = dst
        return shutil.copy2(src, dst)

    return shutil.copytree(source, destination, symlinks=True, copy_function=copy_file)



class FileOracleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.put = patch.object(files, "_put", side_effect=local_put)
        self.get = patch.object(files, "_get", side_effect=local_get)
        self.put.start()
        self.get.start()
        self.addCleanup(self.put.stop)
        self.addCleanup(self.get.stop)
        self.ctx = LocalGuest()
        with patch.object(files.secrets, "token_hex", return_value="0123456789abcdef01234567"):
            self.root, self.original = files._seed(self.ctx, "source", self.tmp.name)

    def test_real_mutation_scripts_keep_client_expectations_and_hardlinks(self):
        before = copy.deepcopy(self.original)
        changed = files._mutate(self.ctx, "source", self.root, self.original, "parent")
        self.assertEqual(self.original, before)
        self.assertNotEqual(changed["notes.txt"]["data"], before["notes.txt"]["data"])
        self.assertEqual(len(changed["binary.bin"]["data"]), files.BINARY_SIZE + 2049)
        self.assertEqual(changed["binary.bin"]["data"][:files.BINARY_SIZE], before["binary.bin"]["data"])
        self.assertEqual(changed["binary.hard"]["data"], changed["binary.bin"]["data"])
        self.assertEqual(changed["relative-link"]["target"], "parent-only.txt")
        self.assertEqual(changed["sparse.bin"]["data"][:8192], before["sparse.bin"]["data"][:8192])
        self.assertEqual(len(changed["sparse.bin"]["data"]), files.SPARSE_SIZE)
        self.assertNotEqual(changed["sparse.bin"]["data"], before["sparse.bin"]["data"])
        self.assertNotIn("deleted.txt", changed)
        self.assertNotIn("nested", changed)
        self.assertIn("parent-renamed/层 one/深/-λ file.txt", changed)
        self.assertNotEqual(changed["recreated.txt"]["data"], before["recreated.txt"]["data"])
        self.assertFalse(Path(self.root, "atomic.tmp").exists())
        files._verify(self.ctx, "source", self.root, changed, "offline_after_mutation")

    def test_equal_corruption_in_both_hardlink_names_is_not_its_own_oracle(self):
        expected = self.original["binary.bin"]["data"]
        corrupt = bytearray(expected)
        corrupt[65536] ^= 0x80
        Path(self.root, "binary.bin").write_bytes(corrupt)
        self.assertEqual(Path(self.root, "binary.bin").read_bytes(), Path(self.root, "binary.hard").read_bytes())
        with self.assertRaisesRegex(Fail, "SEVERITY-1 state loss:.*wrong bytes at offset 65536"):
            files._verify(self.ctx, "source", self.root, self.original, "corrupt_both_aliases")
        self.assertEqual(self.original["binary.bin"]["data"], expected)
        self.assertEqual(self.ctx.metrics["state_loss"], 1)

    def test_identical_bytes_do_not_hide_a_broken_hardlink(self):
        path = Path(self.root, "binary.hard")
        data = path.read_bytes()
        path.unlink()
        path.write_bytes(data)
        path.chmod(0o600)
        with self.assertRaisesRegex(Fail, "no longer shares an inode"):
            files._verify(self.ctx, "source", self.root, self.original, "broken_link")

    def test_same_bytes_do_not_hide_repointed_symlink(self):
        path = Path(self.root, "relative-link")
        path.unlink()
        path.symlink_to("binary.hard")
        with self.assertRaisesRegex(Fail, "target.*binary.hard.*binary.bin"):
            files._verify(self.ctx, "source", self.root, self.original, "repointed")

    def test_empty_file_wrong_bytes_and_foreign_paths_cannot_pass(self):
        Path(self.root, "empty").write_bytes(b"not empty")
        with self.assertRaisesRegex(Fail, "empty: size 9 wanted 0"):
            files._verify(self.ctx, "source", self.root, self.original, "nonempty")
        Path(self.root, "empty").write_bytes(b"")
        Path(self.root, "child-only.txt").write_bytes(b"cross-branch leak")
        with self.assertRaisesRegex(Fail, "unexpected paths.*child-only.txt"):
            files._verify(self.ctx, "source", self.root, self.original, "leak")

    def test_missing_mode_is_a_clear_difference_not_an_oracle_exception(self):
        actual = files._inventory(self.ctx, "source", self.root)
        del actual["notes.txt"]["mode"]
        differences = files._metadata_differences(self.original, actual)
        self.assertTrue(any("notes.txt: mode None wanted 0o640" in d for d in differences))

    def test_corrupt_read_cannot_hide_behind_correct_guest_metadata(self):
        def corrupt_get(ctx, sid, path, **kwargs):
            status, data, headers, ms = local_get(ctx, sid, path, **kwargs)
            return status, bytes(b ^ 1 for b in data), headers, ms
        with patch.object(files, "_get", side_effect=corrupt_get):
            with self.assertRaisesRegex(Fail, "wrong bytes at offset 0"):
                files._verify(self.ctx, "source", self.root, self.original, "wrong_http_read")

    def test_sparse_zero_holes_extents_and_eof_have_a_client_oracle(self):
        path = Path(self.root, "sparse.bin")
        expected = self.original["sparse.bin"]["data"]
        self.assertEqual(len(expected), files.SPARSE_SIZE)
        self.assertEqual(expected[:4093], bytes(4093))
        self.assertEqual(expected[8192:96 * 1024], bytes(96 * 1024 - 8192))
        self.assertEqual(expected[-34:], bytes(34))
        for offset in (0, 4093, 8192, files.SPARSE_SIZE - 100, files.SPARSE_SIZE - 1):
            with self.subTest(offset=offset):
                corrupt = bytearray(expected)
                corrupt[offset] ^= 0x80
                path.write_bytes(corrupt)
                with self.assertRaisesRegex(Fail, f"wrong bytes at offset {offset}"):
                    files._verify(self.ctx, "source", self.root, self.original, "sparse_corruption")
                path.write_bytes(expected)
        with path.open("ab") as f:
            f.write(b"\0")
        with self.assertRaisesRegex(Fail, "sparse.bin: size"):
            files._verify(self.ctx, "source", self.root, self.original, "sparse_wrong_eof")

    def test_missing_file_and_executable_mode_are_real_oracle_failures(self):
        path = Path(self.root, "run.sh")
        path.chmod(0o644)
        with self.assertRaisesRegex(Fail, "run.sh: mode"):
            files._verify(self.ctx, "source", self.root, self.original, "lost_executable")
        path.chmod(0o755)
        path.unlink()
        with self.assertRaisesRegex(Fail, "missing paths.*run.sh"):
            files._verify(self.ctx, "source", self.root, self.original, "missing")
        self.assertEqual(self.ctx.metrics["missing_path_failures"], 1)

    def test_each_durable_boundary_exposes_expected_bytes_and_absences(self):
        verify = files._verify
        checkpoints = {}

        def observe(ctx, sid, root, manifest, stage, **kwargs):
            verify(ctx, sid, root, manifest, stage, **kwargs)
            checkpoints[stage] = copy.deepcopy(manifest)

        old_notes_inode = Path(self.root, "notes.txt").stat().st_ino
        binary_inode = Path(self.root, "binary.bin").stat().st_ino
        with patch.object(files, "_verify", side_effect=observe):
            changed = files._mutate(self.ctx, "source", self.root, self.original, "parent")
        self.assertEqual(len(checkpoints), 9)
        replaced = checkpoints["parent_atomic_replace_fsync"]
        self.assertIn(b"atomic replacement", replaced["notes.txt"]["data"])
        self.assertNotEqual(Path(self.root, "notes.txt").stat().st_ino, old_notes_inode)
        self.assertEqual(Path(self.root, "binary.bin").stat().st_ino, binary_inode)
        self.assertEqual(Path(self.root, "binary.hard").stat().st_ino, binary_inode)
        renamed = checkpoints["parent_nested_rename_fsync"]
        self.assertNotIn("nested", renamed)
        self.assertIn("nested/层 one/深/-λ file.txt", renamed[""]["absent"])
        unlinked = checkpoints["parent_unlink_fsync"]
        self.assertNotIn("deleted.txt", unlinked)
        self.assertNotIn("recreated.txt", unlinked)
        self.assertIn("recreated.txt", unlinked[""]["absent"])
        self.assertNotIn("recreated.txt", changed[""]["absent"])
        self.assertIn("deleted.txt", changed[""]["absent"])
        verify(self.ctx, "source", self.root, changed, "all_boundaries")

    def test_stale_rename_unlink_recreation_and_atomic_bytes_are_detected(self):
        changed = files._mutate(self.ctx, "source", self.root, self.original, "parent")
        renamed = Path(self.root, "parent-renamed")
        renamed.rename(Path(self.root, "nested"))
        with self.assertRaisesRegex(Fail, "missing paths|unexpected paths"):
            files._verify(self.ctx, "source", self.root, changed, "stale_rename")
        Path(self.root, "nested").rename(renamed)
        deleted = Path(self.root, "deleted.txt")
        deleted.write_bytes(self.original["deleted.txt"]["data"])
        with self.assertRaisesRegex(Fail, "unexpected paths.*deleted.txt"):
            files._verify(self.ctx, "source", self.root, changed, "resurrected_unlink")
        deleted.unlink()
        sparse = Path(self.root, "sparse.bin")
        sparse.write_bytes(self.original["sparse.bin"]["data"])
        with self.assertRaisesRegex(Fail, f"wrong bytes at offset {96 * 1024 + 7}"):
            files._verify(self.ctx, "source", self.root, changed, "stale_sparse_extent")
        sparse.write_bytes(changed["sparse.bin"]["data"])
        for name in ("recreated.txt", "notes.txt"):
            with self.subTest(name=name):
                path = Path(self.root, name)
                expected = path.read_bytes()
                stale = bytes([expected[0] ^ 0x80]) + expected[1:]
                path.write_bytes(stale)
                with self.assertRaisesRegex(Fail, "wrong bytes at offset 0"):
                    files._verify(self.ctx, "source", self.root, changed, "stale_same_size")
                path.write_bytes(expected)
                path.write_bytes(self.original[name]["data"])
                with self.assertRaisesRegex(Fail, "size|wrong bytes"):
                    files._verify(self.ctx, "source", self.root, changed, "old_incarnation")
                path.write_bytes(expected)
        files._verify(self.ctx, "source", self.root, changed, "repaired")

    def test_local_snapshot_rollback_rejects_stale_contents_and_new_paths(self):
        saved = Path(self.tmp.name, "snapshot")
        copy_fixture(self.root, saved)
        changed = files._mutate(self.ctx, "source", self.root, self.original, "source")
        with self.assertRaisesRegex(Fail, "missing paths|unexpected paths"):
            files._verify(self.ctx, "source", self.root, self.original, "unrestored_snapshot")
        shutil.rmtree(self.root)
        copy_fixture(saved, self.root)
        files._verify(self.ctx, "source", self.root, self.original, "local_rollback",
                      absent=set(changed) - set(self.original))
        notes = Path(self.root, "notes.txt")
        expected = notes.read_bytes()
        notes.write_bytes(bytes([expected[0] ^ 0x80]) + expected[1:])
        with self.assertRaisesRegex(Fail, "wrong bytes at offset 0"):
            files._verify(self.ctx, "source", self.root, self.original, "stale_snapshot_bytes")
        notes.write_bytes(expected)
        Path(self.root, "source-only.txt").write_bytes(changed["source-only.txt"]["data"])
        with self.assertRaisesRegex(Fail, "unexpected paths.*source-only.txt"):
            files._verify(self.ctx, "source", self.root, self.original, "rollback_leak")

    def test_local_parent_child_copies_diverge_and_cross_branch_paths_fail(self):
        child_root = str(Path(self.tmp.name, "child"))
        copy_fixture(self.root, child_root)
        child_original = copy.deepcopy(self.original)
        # Absolute fixture links are branch-local in a guest; map that namespace
        # explicitly when the two offline guests share one host filesystem.
        absolute = Path(child_root, "absolute-link")
        absolute.unlink()
        absolute.symlink_to(child_root + "/notes.txt")
        child_original["absolute-link"]["target"] = child_root + "/notes.txt"
        parent = files._mutate(self.ctx, "parent", self.root, self.original, "parent")
        files._verify(self.ctx, "child", child_root, child_original, "unchanged_child",
                      absent=set(parent) - set(child_original))
        child = files._mutate(self.ctx, "child", child_root, child_original, "child")
        files._verify(self.ctx, "parent", self.root, parent, "unchanged_parent",
                      absent=set(child) - set(parent))
        leaked = Path(self.root, "child-only.txt")
        leaked.write_bytes(child["child-only.txt"]["data"])
        with self.assertRaisesRegex(Fail, "unexpected paths.*child-only.txt"):
            files._verify(self.ctx, "parent", self.root, parent, "branch_leak")

    def test_metrics_credit_only_fully_successful_checkpoint_comparisons(self):
        names = ("verified_checkpoints", "verified_logical_bytes", "verified_file_reads",
                 "verified_path_comparisons", "verified_absence_comparisons")
        baseline = {name: self.ctx.metrics[name] for name in names}
        reads = [entry["data"] for entry in self.original.values() if entry["kind"] == "file"]
        reads += [self.original["binary.bin"]["data"], self.original["notes.txt"]["data"]]
        files._verify(self.ctx, "source", self.root, self.original, "successful_metrics")
        expected = (1, sum(map(len, reads)), len(reads),
                    len(self.original) + len(self.original[""]["absent"]), len(self.original[""]["absent"]))
        for name, amount in zip(names, expected):
            self.assertEqual(self.ctx.metrics[name] - baseline[name], amount)
        baseline = {name: self.ctx.metrics[name] for name in names}
        with Path(self.root, "sparse.bin").open("r+b") as f:
            f.seek(200000)
            f.write(b"x")
        with self.assertRaisesRegex(Fail, "wrong bytes"):
            files._verify(self.ctx, "source", self.root, self.original, "partial_checkpoint")
        self.assertEqual({name: self.ctx.metrics[name] for name in names}, baseline)
        self.assertEqual(self.ctx.metrics["verification_failures"], 1)
        self.assertEqual(self.ctx.metrics["byte_mismatches"], 1)

    def test_transport_failure_is_not_data_loss_or_successful_verification(self):
        baseline = dict(self.ctx.metrics)
        self.ctx.metric("state_loss", 0)

        def overloaded_get(ctx, sid, path, **kwargs):
            if path.endswith("/sparse.bin"):
                return 503, b"overloaded", {}, 0
            return local_get(ctx, sid, path, **kwargs)

        with patch.object(files, "_get", side_effect=overloaded_get):
            with self.assertRaisesRegex(Fail, "HTTP 503"):
                files._verify(self.ctx, "source", self.root, self.original, "slow_transport")
        self.assertEqual(self.ctx.metrics["state_loss"], 0)
        self.assertEqual(self.ctx.metrics["verification_failures"], 1)
        self.assertEqual(self.ctx.metrics["read_failures"], 1)
        for name, value in baseline.items():
            if name.startswith("verified_"):
                self.assertEqual(self.ctx.metrics[name], value)
        with patch.object(files, "_get", side_effect=TimeoutError("read deadline")):
            with self.assertRaisesRegex(TimeoutError, "read deadline"):
                files._verify(self.ctx, "source", self.root, self.original, "timeout")
        self.assertEqual(self.ctx.metrics["state_loss"], 0)
        self.assertEqual(self.ctx.metrics["verification_failures"], 2)
        self.assertEqual(self.ctx.metrics["read_failures"], 2)
        for name, value in baseline.items():
            if name.startswith("verified_"):
                self.assertEqual(self.ctx.metrics[name], value)

    def test_inventory_transport_failure_is_not_path_loss(self):
        baseline = self.ctx.metrics["verified_checkpoints"]
        self.ctx.metric("state_loss", 0)
        with patch.object(self.ctx, "exec", side_effect=Fail("exec transport unavailable")):
            with self.assertRaisesRegex(Fail, "exec transport unavailable"):
                files._verify(self.ctx, "source", self.root, self.original, "inventory_unavailable")
        self.assertEqual(self.ctx.metrics["state_loss"], 0)
        self.assertEqual(self.ctx.metrics["verification_failures"], 1)
        self.assertEqual(self.ctx.metrics["inventory_failures"], 1)
        self.assertEqual(self.ctx.metrics["verified_checkpoints"], baseline)

class AtomicHTTPFixture:
    """Real loopback HTTP and local atomic replacement; no Platinum lifecycle claim."""

    def __init__(self, fault=None, coordinate=False, write_hold_s=0):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.root.chmod(0o750)
        self.path = self.root / "atomic.bin"
        self.patterns = files._atomic_patterns("offline-atomic")
        self.path.write_bytes(self.patterns[0])
        self.path.chmod(0o640)
        self.fault = fault
        self.coordinate = coordinate
        self.write_hold_s = write_hold_s
        self.condition = threading.Condition()
        self.active_write = False
        self.write_reads = 0
        self.read_calls = 0
        self.write_calls = 0
        self.native_calls = []
        self.closed = threading.Event()
        self.write_committed = threading.Event()
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, status, data, content_type="application/octet-stream"):
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # A fault-injected client timeout deliberately closes the socket.

            def do_POST(self):
                parts = urlsplit(self.path).path.strip("/").split("/")
                if len(parts) != 4 or parts[:2] != ["v1", "sandboxes"] or not parts[2].startswith("native-") or parts[3] != "exec":
                    self.reply(400, b"outside native contention fixture")
                    return
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                result = subprocess.run(shlex.split(body["cmd"]), capture_output=True, text=True, timeout=5)
                with fixture.condition:
                    fixture.native_calls.append(parts[2])
                self.reply(200, json.dumps({"result": {"exit_code": result.returncode,
                           "stdout": result.stdout, "stderr": result.stderr}}).encode(), "application/json")

            def do_PUT(self):
                data = self.rfile.read(int(self.headers["Content-Length"]))
                if urlsplit(self.path).path != "/v1/sandboxes/source/files/atomic":
                    self.reply(400, b"not an atomic endpoint")
                    return
                with fixture.condition:
                    fixture.write_calls += 1
                if fixture.fault == "write_http":
                    self.reply(503, b'{"code":"busy"}', "application/json")
                    return
                fd, tmp = tempfile.mkstemp(prefix=".atomic-", dir=fixture.root)
                try:
                    with os.fdopen(fd, "wb") as output:
                        output.write(data)
                        output.flush()
                        os.fchmod(output.fileno(), 0o640)
                        os.fsync(output.fileno())
                    os.replace(tmp, fixture.path)
                    fixture.write_committed.set()
                finally:
                    if os.path.exists(tmp):
                        os.unlink(tmp)
                if fixture.fault == "write_after_commit_http":
                    self.reply(503, b'{"code":"ack_lost"}', "application/json")
                    return
                if fixture.fault == "write_timeout":
                    fixture.closed.wait(0.2)
                # Independent response latency, never a wait for reader progress:
                # a contention detector must not manufacture reader/write scheduling.
                if fixture.write_hold_s:
                    fixture.closed.wait(fixture.write_hold_s)
                with fixture.condition:
                    fixture.active_write = True
                    fixture.write_reads = 0
                    fixture.condition.notify_all()
                    if fixture.coordinate:
                        fixture.condition.wait_for(lambda: fixture.write_reads >= 2 or fixture.closed.is_set(),
                                                   timeout=0.5)
                    fixture.active_write = False
                body = {"ok": True, "atomic": fixture.fault != "false_ack", "size": len(data), "mode": "640"}
                self.reply(200, json.dumps(body).encode(), "application/json")

            def do_GET(self):
                query = parse_qs(urlsplit(self.path).query)
                if query.get("path") != [str(fixture.path)]:
                    self.reply(400, b"outside fixture")
                    return
                with fixture.condition:
                    fixture.read_calls += 1
                    if fixture.coordinate:
                        fixture.condition.wait_for(lambda: fixture.active_write or fixture.write_calls >= 8
                                                   or fixture.closed.is_set(), timeout=0.5)
                    fixture.write_reads += 1
                    fixture.condition.notify_all()
                fault = fixture.fault
                if fault == "read_http":
                    self.reply(503, b'{"code":"busy"}', "application/json")
                    return
                if fault == "read_proxy404":
                    self.reply(404, b'{"error":"vsock proxy: connection reset"}', "application/json")
                    return
                if fault == "disconnect":
                    self.close_connection = True
                    return
                if fault == "timeout":
                    fixture.closed.wait(0.2)
                data = fixture.path.read_bytes()
                a, b = fixture.patterns
                if fault == "mixed":
                    data = a[:len(a) // 2] + b[len(a) // 2:]
                elif fault == "partial":
                    data = data[:len(data) // 2]
                elif fault == "empty":
                    data = b""
                elif fault == "unexpected":
                    value = next(value for value in range(256) if value not in (a[0], b[0]))
                    data = bytes([value]) + a[1:]
                elif fault == "stale":
                    data = a
                self.reply(200, data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        self.ctx = LocalGuest()
        self.ctx.t.api = f"http://127.0.0.1:{self.server.server_port}"
        self.ctx.metric("state_loss", 0)
        for name in files.ATOMIC_COUNTERS:
            self.ctx.metric(name, 0)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.closed.set()
        with self.condition:
            self.condition.notify_all()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.tmp.cleanup()

    def workers(self, **kwargs):
        return files._atomic_workers(self.ctx, "source", str(self.path), self.patterns,
                                     write_limit=8, reads_per_reader=24, duration=kwargs.pop("duration", 2),
                                     request_timeout=kwargs.pop("request_timeout", 0.8), **kwargs)

    def manifest(self):
        return {"": {"kind": "dir", "mode": 0o750},
                "atomic.bin": {"kind": "file", "mode": 0o640, "data": self.patterns[0]}}


class AtomicVisibilityTests(unittest.TestCase):
    def test_real_loopback_replacements_require_positive_overlap_and_both_patterns(self):
        with AtomicHTTPFixture(coordinate=True) as fixture:
            # Every write here must succeed, and each is an fsync plus a wait of up
            # to 0.5 s for readers: 0.8 s per request timed out on a loaded CI
            # lane (main 40a7425f, 2026-10-20). The client's own bounds are 8/30 s.
            files._atomic_evaluate(fixture.ctx, "source", *fixture.workers(request_timeout=5, duration=20))
            metrics = fixture.ctx.metrics
            self.assertEqual(metrics["atomic_write_successes"], 8)
            self.assertGreaterEqual(metrics["atomic_overlap_writes"], 4)
            self.assertGreaterEqual(metrics["atomic_overlap_reads"], 8)
            self.assertGreater(metrics["atomic_overlap_ms"], 0)
            self.assertGreaterEqual(metrics["atomic_pattern_a_reads"], 2)
            self.assertGreaterEqual(metrics["atomic_pattern_b_reads"], 2)
            self.assertEqual(metrics["atomic_violations"], 0)
            self.assertEqual(metrics["atomic_workers_joined"], 3)
            self.assertEqual(fixture.path.read_bytes(), fixture.patterns[0])

    def test_default_atomic_workers_offer_real_overlap_with_five_native_budget_consumers(self):
        """Positive falsifier: fast readers must not burn their budget in admission gaps."""
        with AtomicHTTPFixture(write_hold_s=0.02) as fixture:
            admission = dynamic.MutationAdmission(8)
            cancel, release = threading.Event(), threading.Barrier(6)
            deadline = time.monotonic() + 30
            fixture.ctx._case_guard = dynamic.Guard(deadline, cancel, request_timeout=8)
            fixture.ctx._case_mutation_admission = admission
            native, expected, failures = [], {}, []

            def consume(index):
                try:
                    release.wait(timeout=5)
                    owned = native[index]
                    path = fixture.root / f"native-{index}.bin"
                    for sequence in range(12):
                        data = hashlib.sha256(f"native-{index}:{sequence}".encode()).digest()
                        source = ("import hashlib,json,os\n"
                                  f"data=bytes.fromhex({data.hex()!r})\n"
                                  f"with open({str(path)!r},'wb') as output:\n"
                                  " output.write(data); output.flush(); os.fsync(output.fileno())\n"
                                  "print(json.dumps({'sha256':hashlib.sha256(data).hexdigest()}))")
                        command = shlex.join([sys.executable, "-c", source])
                        code, body, _ = owned.bound.req(
                            "POST", f"/v1/sandboxes/native-{index}/exec", {"cmd": command})
                        if code != 200 or body.get("result", {}).get("exit_code") != 0:
                            raise AssertionError(f"native mutation unavailable: {code}, {body}")
                        observed = json.loads(body["result"]["stdout"])
                        if observed != {"sha256": hashlib.sha256(data).hexdigest()}:
                            raise AssertionError("native subprocess did not acknowledge its exact bytes")
                        expected[index] = data
                except Exception as error:
                    failures.append(f"native-{index}: {type(error).__name__}: {error}")

            for index in range(5):
                ctx = Ctx(fixture.ctx.t, f"native-overlap-{index}")
                owned = dynamic.OwnedFixture(ctx, request_timeout=8, cleanup_s=2,
                                             mutation_admission=admission)
                owned.guard = dynamic.Guard(deadline, cancel, request_timeout=8)
                native.append(owned)
            threads = [threading.Thread(target=consume, args=(index,), name=f"native-overlap-{index}")
                       for index in range(5)]
            try:
                for thread in threads:
                    thread.start()
                release.wait(timeout=5)
                # Deliberately use every production default: 24 writes,
                # 96 reads per reader, 30 seconds and 8-second request bounds.
                writes, reads, errors = files._atomic_workers(
                    fixture.ctx, "source", str(fixture.path), fixture.patterns)
                for thread in threads:
                    thread.join(timeout=max(0, deadline - time.monotonic()))
                self.assertFalse(any(thread.is_alive() for thread in threads))
                self.assertFalse(failures)
                self.assertFalse(errors)
                self.assertEqual(len(fixture.native_calls), 60)
                self.assertEqual((len(writes), len(reads)), (24, 192))
                self.assertEqual((fixture.write_calls, fixture.read_calls), (24, 192))
                self.assertEqual([owned.metrics["operations"] for owned in native], [12] * 5)
                for index, data in expected.items():
                    self.assertEqual((fixture.root / f"native-{index}.bin").read_bytes(), data)
                # No server-side reader coordination or admission-only interval
                # can satisfy these unchanged wire-overlap/pattern requirements.
                files._atomic_evaluate(fixture.ctx, "source", writes, reads, errors)
                metrics = fixture.ctx.metrics
                self.assertGreaterEqual(metrics["atomic_overlap_reads"], 8)
                self.assertGreaterEqual(metrics["atomic_overlap_writes"], 4)
                self.assertGreaterEqual(metrics["atomic_pattern_a_reads"], 2)
                self.assertGreaterEqual(metrics["atomic_pattern_b_reads"], 2)
                self.assertGreater(metrics["atomic_overlap_ms"], 0)
                self.assertEqual(metrics["atomic_violations"], 0)
                self.assertEqual(metrics["atomic_workers_joined"], 3)
            finally:
                cancel.set()
                for thread in threads:
                    if thread.ident is not None:
                        thread.join(timeout=10)
                for owned in native:
                    self.assertEqual(owned.close()["status"], "pass")

    def test_dispatch_notification_cannot_credit_serialized_reads_as_write_overlap(self):
        with AtomicHTTPFixture() as fixture:
            reads, writes = [], []

            def notification():
                code, body, _, _ = files._get(
                    fixture.ctx, "source", str(fixture.path), attempts=1, _observe=reads.append)
                self.assertEqual((code, body), (200, fixture.patterns[0]))

            files._atomic_put(
                fixture.ctx, "source", str(fixture.path), fixture.patterns[1],
                _observe=writes.append, _on_dispatch=notification)
            self.assertEqual((fixture.read_calls, fixture.write_calls), (1, 1))
            self.assertEqual((len(reads), len(writes)), (1, 1))
            self.assertLessEqual(reads[0]["end"], writes[0]["start"])
            self.assertEqual(fixture.path.read_bytes(), fixture.patterns[1])

    def test_admission_only_wait_cannot_supply_atomic_http_overlap_or_extra_attempts(self):
        with AtomicHTTPFixture() as fixture:
            admission = dynamic.MutationAdmission(0.5)
            fixture.ctx._case_guard = dynamic.Guard(time.monotonic() + 6, request_timeout=5)
            fixture.ctx._case_mutation_admission = admission
            admission.admit(fixture.ctx._case_guard)
            writes, reads, errors = files._atomic_workers(
                fixture.ctx, "source", str(fixture.path), fixture.patterns,
                write_limit=1, reads_per_reader=4, duration=5, request_timeout=3)
            self.assertFalse(errors)
            self.assertEqual((len(writes), len(reads)), (1, 8))
            self.assertTrue(all(row["start"] >= writes[0]["start"] for row in reads))
            self.assertGreater(writes[0]["wall_ms"], 1500)
            self.assertGreater(writes[0]["wall_ms"],
                               (writes[0]["end"] - writes[0]["start"]) * 1000 + 1500)
            with self.assertRaisesRegex(Fail, "insufficient real overlap"):
                files._atomic_evaluate(fixture.ctx, "source", writes, reads, errors)
            io_ms = (writes[0]["end"] - writes[0]["start"]) * 1000
            self.assertLessEqual(fixture.ctx.metrics["atomic_overlap_writes"], 1)
            self.assertLessEqual(fixture.ctx.metrics["atomic_overlap_ms"], io_ms)
            self.assertLess(fixture.ctx.metrics["atomic_overlap_ms"], writes[0]["wall_ms"] - 1500)
            self.assertEqual(fixture.ctx.metrics["atomic_write_attempts"], fixture.write_calls)
            self.assertEqual(fixture.ctx.metrics["atomic_read_attempts"], fixture.read_calls)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)
            self.assertGreater(fixture.ctx.timings["atomic_write"][0], 1500)

    def test_atomic_queue_deadline_never_becomes_a_write_attempt_or_overlap(self):
        with AtomicHTTPFixture() as fixture:
            admission = dynamic.MutationAdmission(8)
            admission.admit(dynamic.Guard(time.monotonic() + 5))
            fixture.ctx._case_guard = dynamic.Guard(time.monotonic() + 0.04)
            fixture.ctx._case_mutation_admission = admission
            writes, reads, errors = files._atomic_workers(
                fixture.ctx, "source", str(fixture.path), fixture.patterns,
                write_limit=1, reads_per_reader=4, duration=2, request_timeout=1)
            self.assertEqual(writes, [])
            self.assertEqual(fixture.write_calls, 0)
            self.assertEqual(reads, [])
            self.assertEqual(fixture.read_calls, 0)
            self.assertTrue(errors)
            with self.assertRaisesRegex(Fail, "atomic visibility not proved"):
                files._atomic_evaluate(fixture.ctx, "source", writes, reads, errors)
            self.assertEqual(fixture.ctx.metrics["atomic_write_attempts"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_overlap_ms"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_read_attempts"], fixture.read_calls)
            self.assertEqual(fixture.ctx.metrics["atomic_workers_joined"], 3)
            self.assertEqual(fixture.path.read_bytes(), fixture.patterns[0])
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)

    def test_coordinator_cancel_is_nonpassing_incomplete_not_a_contract_failure(self):
        with AtomicHTTPFixture() as fixture:
            stopped = threading.Event()
            put = files._atomic_put

            def put_then_stop(*args, **kwargs):
                result = put(*args, **kwargs)
                stopped.set()
                return result

            def interrupted_oracle(ctx):
                for name in files.ATOMIC_COUNTERS:
                    ctx.metric(name, 0)
                ctx._case_guard = dynamic.Guard(time.monotonic() + 10, stopped)
                with patch.object(files, "_atomic_put", side_effect=put_then_stop):
                    traces = files._atomic_workers(
                        ctx, "source", str(fixture.path), fixture.patterns,
                        write_limit=8, reads_per_reader=24, duration=2, request_timeout=0.8)
                files._atomic_evaluate(ctx, "source", *traces)

            check = core.Check("fixture.atomic.cancel", interrupted_oracle, "files", "correctness", "light")
            result = core.run_check(check, fixture.ctx.t, "offline-cancel", stop=stopped)
            self.assertEqual(result["status"], "error")
            self.assertEqual(result["metrics"]["atomic_worker_failures"], 0)
            self.assertGreaterEqual(result["metrics"]["atomic_worker_cancellations"], 1)
            self.assertEqual(result["metrics"]["atomic_violations"], 0)
            self.assertEqual(result["metrics"]["atomic_concurrency_failures"], 0)
            self.assertEqual(result["metrics"]["atomic_workers_joined"], 3)
            self.assertEqual(result["metrics"]["atomic_write_attempts"], 1)
            self.assertEqual(fixture.write_calls, 1)
            self.assertEqual(result["metrics"]["atomic_read_attempts"], fixture.read_calls)
            self.assertEqual(fixture.path.read_bytes(), fixture.patterns[1])

    def test_coordinator_cancel_never_hides_observed_corruption_http_or_worker_faults(self):
        for fault, counter, state_loss in (
                ("mixed", "atomic_mixed_reads", 1),
                ("read_http", "atomic_http_failures", 0),
                ("worker", "atomic_worker_failures", 0)):
            with self.subTest(fault=fault), AtomicHTTPFixture(fault) as fixture:
                fixture.ctx.stop = threading.Event()
                fixture.ctx._case_guard = dynamic.Guard(time.monotonic() + 10, fixture.ctx.stop)
                get = files._get

                def get_then_stop(*args, **kwargs):
                    try:
                        result = get(*args, **kwargs)
                        if fault == "worker":
                            raise RuntimeError("fixture decoder failed after HTTP")
                        return result
                    finally:
                        fixture.ctx.stop.set()

                with patch.object(files, "_get", side_effect=get_then_stop):
                    traces = fixture.workers()
                self.assertTrue(fixture.ctx.stop.is_set())
                with self.assertRaises(Fail):
                    files._atomic_evaluate(fixture.ctx, "source", *traces)
                self.assertGreaterEqual(fixture.ctx.metrics[counter], 1)
                self.assertEqual(fixture.ctx.metrics["state_loss"], state_loss)
                self.assertEqual(fixture.ctx.metrics["atomic_workers_joined"], 3)

    def test_coordinator_stop_after_complete_wire_overlap_still_cannot_pass(self):
        with AtomicHTTPFixture(coordinate=True) as fixture:
            traces = fixture.workers(request_timeout=5, duration=20)
            fixture.ctx.stop = threading.Event()
            fixture.ctx.stop.set()
            with self.assertRaises(dynamic.Incomplete) as interrupted:
                files._atomic_evaluate(fixture.ctx, "source", *traces)
            self.assertEqual(interrupted.exception.category, "cancelled")
            self.assertEqual(fixture.ctx.metrics["atomic_write_successes"], 8)
            self.assertGreaterEqual(fixture.ctx.metrics["atomic_overlap_reads"], 8)
            self.assertGreaterEqual(fixture.ctx.metrics["atomic_overlap_writes"], 4)
            self.assertEqual(fixture.ctx.metrics["atomic_violations"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_worker_failures"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_worker_cancellations"], 0)

    def test_every_torn_partial_empty_or_unexpected_http_body_fails_the_client_oracle(self):
        for fault in ("mixed", "partial", "empty", "unexpected"):
            with self.subTest(fault=fault), AtomicHTTPFixture(fault, coordinate=True) as fixture:
                with self.assertRaisesRegex(Fail, "SEVERITY-1 state loss:.*" + fault):
                    files._atomic_evaluate(fixture.ctx, "source", *fixture.workers())
                self.assertGreaterEqual(fixture.ctx.metrics["atomic_" + fault + "_reads"], 1)
                self.assertGreaterEqual(fixture.ctx.metrics["atomic_violations"], 1)
                self.assertEqual(fixture.ctx.metrics["state_loss"], 1)
                self.assertEqual(fixture.ctx.metrics["atomic_http_failures"], 0)
                self.assertEqual(fixture.ctx.metrics["atomic_workers_joined"], 3)

    def test_stale_complete_pattern_after_acknowledgement_is_not_a_legal_old_inode(self):
        with AtomicHTTPFixture("stale") as fixture:
            start = time.monotonic()
            files._atomic_put(fixture.ctx, "source", str(fixture.path), fixture.patterns[1])
            end = time.monotonic()
            read_start = time.monotonic()
            _, data, _, _ = files._get(fixture.ctx, "source", str(fixture.path), attempts=1, raise_transport=True)
            kind, pattern = files._atomic_read_kind(data, fixture.patterns)
            reads = [{"start": read_start, "end": time.monotonic(), "kind": kind, "pattern": pattern, "status": 200}]
            writes = [{"start": start, "end": end, "kind": "valid", "pattern": 1, "status": 200}]
            self.assertEqual(fixture.path.read_bytes(), fixture.patterns[1])
            with self.assertRaisesRegex(Fail, "stale complete pattern A"):
                files._atomic_evaluate(fixture.ctx, "source", writes, reads)
            self.assertEqual(fixture.ctx.metrics["atomic_stale_reads"], 1)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 1)

    def test_legal_old_body_during_replace_is_not_misclassified_as_stale(self):
        with AtomicHTTPFixture() as fixture:
            writes = [{"start": 1, "end": 3, "kind": "valid", "pattern": 1, "status": 200}]
            reads = [{"start": 2, "end": 4, "kind": "valid", "pattern": 0, "status": 200}]
            with self.assertRaisesRegex(Fail, "insufficient real overlap"):
                files._atomic_evaluate(fixture.ctx, "source", writes, reads)
            self.assertEqual(fixture.ctx.metrics["atomic_valid_reads"], 1)
            self.assertEqual(fixture.ctx.metrics["atomic_stale_reads"], 0)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)

    def test_thread_start_or_sequential_positive_reads_cannot_substitute_for_real_overlap(self):
        for read_count in (0, 1, 12):
            with self.subTest(read_count=read_count), AtomicHTTPFixture() as fixture:
                writes = [{"start": 1, "end": 2, "kind": "valid", "pattern": 1, "status": 200},
                          {"start": 20, "end": 21, "kind": "valid", "pattern": 0, "status": 200}]
                reads = [{"start": 3 + i, "end": 3.5 + i, "kind": "valid", "pattern": 1, "status": 200}
                         for i in range(read_count)]
                with self.assertRaisesRegex(Fail, "insufficient real overlap"):
                    files._atomic_evaluate(fixture.ctx, "source", writes, reads)
                self.assertEqual(fixture.ctx.metrics["atomic_overlap_reads"], 0)
                self.assertEqual(fixture.ctx.metrics["atomic_concurrency_failures"], 1)
                self.assertEqual(fixture.ctx.metrics["state_loss"], 0)

    def test_many_overlapping_reads_of_only_one_complete_pattern_are_insufficient(self):
        with AtomicHTTPFixture() as fixture:
            writes, reads = [], []
            for index in range(4):
                begin = index * 3
                writes.append({"start": begin, "end": begin + 2, "kind": "valid",
                               "pattern": (index + 1) % 2, "status": 200})
                reads += [{"start": begin + 0.2, "end": begin + 1, "kind": "valid", "pattern": 0, "status": 200},
                          {"start": begin + 0.3, "end": begin + 1.1, "kind": "valid", "pattern": 0, "status": 200}]
            with self.assertRaisesRegex(Fail, "A/B=8/0"):
                files._atomic_evaluate(fixture.ctx, "source", writes, reads)
            self.assertEqual(fixture.ctx.metrics["atomic_overlap_reads"], 8)
            self.assertEqual(fixture.ctx.metrics["atomic_overlap_writes"], 4)
            self.assertEqual(fixture.ctx.metrics["atomic_violations"], 0)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)

    def test_http_request_failures_are_not_corruption_and_are_not_retried_away(self):
        for fault, operation in (("read_http", "read"), ("write_http", "write")):
            with self.subTest(fault=fault), AtomicHTTPFixture(fault) as fixture:
                with self.assertRaisesRegex(Fail, operation + " http HTTPError"):
                    files._atomic_evaluate(fixture.ctx, "source", *fixture.workers())
                self.assertGreaterEqual(fixture.ctx.metrics["atomic_" + operation + "_failures"], 1)
                self.assertGreaterEqual(fixture.ctx.metrics["atomic_http_failures"], 1)
                self.assertEqual(fixture.ctx.metrics["atomic_violations"], 0)
                self.assertEqual(fixture.ctx.metrics["state_loss"], 0)
                self.assertEqual(fixture.ctx.metrics["atomic_workers_joined"], 3)
                # One attempt per worker operation, rather than five hidden 503 requests.
                self.assertLessEqual(fixture.write_calls if operation == "write" else fixture.read_calls,
                                     1 if operation == "write" else 2)
                self.assertEqual(len(fixture.ctx.timings["atomic_" + operation]),
                                 fixture.ctx.metrics["atomic_" + operation + "_attempts"])
                self.assertEqual(len(fixture.ctx.timings["atomic_" + operation + "_http"]),
                                 fixture.ctx.metrics["atomic_" + operation + "_failures"])

    def test_real_connection_loss_is_transport_failure_not_corruption(self):
        with AtomicHTTPFixture("disconnect") as fixture:
            with self.assertRaisesRegex(Fail, "read transport RemoteDisconnected"):
                files._atomic_evaluate(fixture.ctx, "source", *fixture.workers())
            self.assertGreaterEqual(fixture.ctx.metrics["atomic_transport_failures"], 1)
            self.assertEqual(fixture.ctx.metrics["atomic_http_failures"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_violations"], 0)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_workers_joined"], 3)

    def test_real_socket_deadline_is_typed_unavailability_not_data_loss(self):
        with AtomicHTTPFixture("timeout") as fixture:
            with self.assertRaisesRegex(Fail, "read timeout"):
                files._atomic_evaluate(fixture.ctx, "source", *fixture.workers(request_timeout=0.03))
            self.assertGreaterEqual(fixture.ctx.metrics["atomic_timeouts"], 1)
            self.assertTrue(all(ms > 0 for ms in fixture.ctx.timings["atomic_read_timeout"]))
            self.assertEqual(fixture.ctx.metrics["atomic_violations"], 0)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_workers_joined"], 3)

    def test_lost_write_acknowledgement_cannot_turn_a_complete_new_body_into_data_loss(self):
        for fault in ("write_after_commit_http", "write_timeout"):
            with self.subTest(fault=fault), AtomicHTTPFixture(fault) as fixture:
                start = time.monotonic()
                try:
                    files._atomic_put(fixture.ctx, "source", str(fixture.path), fixture.patterns[1], timeout=0.03)
                except files.FileRequestFailure as error:
                    write = {"start": start, "end": time.monotonic(), "kind": "request_failure", "pattern": 1,
                             "status": error.http_status, "error_kind": error.request_error_kind,
                             "error_type": error.request_error_type, "detail": str(error)}
                else:
                    self.fail("the real committed write must have an unavailable acknowledgement")
                # The client deadline can expire before the fixture finishes fsync.
                # Observe the injected commit before testing its lost acknowledgement.
                self.assertTrue(fixture.write_committed.wait(5.0), "fault fixture did not commit its replacement")
                read_start = time.monotonic()
                _, data, _, _ = files._get(fixture.ctx, "source", str(fixture.path), attempts=1, raise_transport=True)
                kind, pattern = files._atomic_read_kind(data, fixture.patterns)
                read = {"start": read_start, "end": time.monotonic(), "kind": kind, "pattern": pattern, "status": 200}
                self.assertEqual(data, fixture.patterns[1])
                with self.assertRaisesRegex(Fail, "atomic visibility not proved: write (http|timeout)"):
                    files._atomic_evaluate(fixture.ctx, "source", [write], [read])
                self.assertEqual(fixture.ctx.metrics["atomic_valid_reads"], 1)
                self.assertEqual(fixture.ctx.metrics["atomic_stale_reads"], 0)
                self.assertEqual(fixture.ctx.metrics["atomic_violations"], 0)
                self.assertEqual(fixture.ctx.metrics["state_loss"], 0)

    def test_success_http_with_false_atomic_acknowledgement_cannot_pass(self):
        with AtomicHTTPFixture("false_ack") as fixture:
            with self.assertRaisesRegex(Fail, "write response AtomicAcknowledgement"):
                files._atomic_evaluate(fixture.ctx, "source", *fixture.workers())
            self.assertEqual(fixture.ctx.metrics["atomic_response_failures"], 1)
            self.assertEqual(fixture.ctx.metrics["atomic_write_successes"], 0)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)

    def test_started_worker_is_joined_when_a_later_thread_cannot_start(self):
        ctx = LocalGuest()
        start = threading.Thread.start
        attempts = 0

        def fail_second(thread):
            nonlocal attempts
            attempts += 1
            if attempts == 2:
                raise RuntimeError("thread start fault")
            start(thread)

        with patch.object(files.threading.Thread, "start", new=fail_second):
            with self.assertRaisesRegex(RuntimeError, "thread start fault"):
                files._atomic_workers(ctx, "source", "/unused", files._atomic_patterns("join"))
        self.assertEqual(ctx.metrics["atomic_workers_joined"], 1)
        self.assertFalse(any(thread.name.startswith("giga-atomic-") for thread in threading.enumerate()))

    def test_exact_final_body_and_metadata_survive_independent_local_retention_checkpoint(self):
        with AtomicHTTPFixture() as fixture:
            final = hashlib.shake_256(b"exact-final").digest(files.ATOMIC_SIZE)

            def reconstruct_from_local_storage(*args):
                # Reopen/copy/replace actual local bytes. This is an oracle
                # checkpoint, not a mocked assertion of Platinum stop/start.
                saved = fixture.root / "retained.tmp"
                shutil.copy2(fixture.path, saved)
                with saved.open("rb") as retained:
                    os.fsync(retained.fileno())
                os.replace(saved, fixture.path)

            with patch.object(files, "_cycle", side_effect=reconstruct_from_local_storage):
                files._atomic_finish(fixture.ctx, "source", str(fixture.root), fixture.manifest(), final)
            self.assertEqual(fixture.path.read_bytes(), final)
            self.assertEqual(fixture.ctx.metrics["atomic_final_checkpoints"], 2)
            self.assertEqual(fixture.ctx.metrics["verified_file_reads"], 2)
            self.assertEqual(fixture.ctx.metrics["verified_logical_bytes"], len(final) * 2)

    def test_final_retention_rejects_stale_bytes_wrong_mode_or_missing_path(self):
        for fault in ("stale", "mode", "missing"):
            with self.subTest(fault=fault), AtomicHTTPFixture() as fixture:
                final = hashlib.shake_256(b"exact-final").digest(files.ATOMIC_SIZE)

                def corrupt_after_stop_start(*args):
                    if fault == "stale":
                        fixture.path.write_bytes(fixture.patterns[0])
                    elif fault == "mode":
                        fixture.path.chmod(0o600)
                    else:
                        fixture.path.unlink()

                with patch.object(files, "_cycle", side_effect=corrupt_after_stop_start):
                    with self.assertRaisesRegex(Fail, "SEVERITY-1 state loss:.*atomic_final_after_restart"):
                        files._atomic_finish(fixture.ctx, "source", str(fixture.root), fixture.manifest(), final)
                self.assertEqual(fixture.ctx.metrics["atomic_final_checkpoints"], 1)
                self.assertEqual(fixture.ctx.metrics["state_loss"], 1)

    def test_final_verification_http_failure_does_not_claim_data_loss_or_retention(self):
        with AtomicHTTPFixture("read_http") as fixture:
            final = hashlib.shake_256(b"exact-final").digest(files.ATOMIC_SIZE)
            with self.assertRaisesRegex(Fail, "atomic_final_before_restart: GET.*HTTP 503"):
                files._atomic_finish(fixture.ctx, "source", str(fixture.root), fixture.manifest(), final)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)
            self.assertEqual(fixture.ctx.metrics["atomic_final_checkpoints"], 0)
            self.assertEqual(fixture.ctx.metrics["read_failures"], 1)
            self.assertEqual(fixture.path.read_bytes(), final)

    def test_file_service_404_after_present_inventory_is_not_proven_data_loss(self):
        with AtomicHTTPFixture("read_proxy404") as fixture:
            final = hashlib.shake_256(b"final-proxy-404").digest(files.ATOMIC_SIZE)
            with self.assertRaises(files.FileRequestFailure) as error:
                files._atomic_finish(fixture.ctx, "source", str(fixture.root), fixture.manifest(), final)
            self.assertEqual(error.exception.http_status, 404)
            self.assertEqual(fixture.path.read_bytes(), final)
            self.assertEqual(fixture.ctx.metrics["state_loss"], 0)
            self.assertEqual(fixture.ctx.metrics["read_failures"], 1)
            self.assertEqual(fixture.ctx.metrics.get("missing_path_failures", 0), 0)
            self.assertEqual(fixture.ctx.metrics["atomic_final_checkpoints"], 0)




class WorkflowValidityTests(unittest.TestCase):
    def test_explicit_isolation_never_allows_production(self):
        for api in ("https://api.platinum.dev", "https://us-east.api.platinum.dev"):
            with self.subTest(api=api):
                ctx = Ctx(Target("fixture", api, "fixture", meta={"file_workflow_isolated": True}), "offline")
                with self.assertRaises(Skip), patch.object(ctx, "req") as req:
                    with files._resources(ctx, 1):
                        self.fail("must not enter a production workflow")
                req.assert_not_called()

    def test_dev_requires_the_qa_key_not_just_a_development_url(self):
        ctx = Ctx(Target("dev", "https://api-dev.platinum.dev", "personal"), "offline")
        with patch.dict(os.environ, {"PT_QA_API_KEY": "dedicated-qa"}):
            with self.assertRaises(Skip):
                files._preflight(ctx)
            ctx.t.key = "dedicated-qa"
            files._preflight(ctx)

    def test_skip_after_setup_becomes_failure_and_cleanup_is_asserted(self):
        ctx = LocalGuest()
        with patch.object(ctx, "delete", return_value=204) as delete, \
             patch.object(ctx, "req", return_value=(404, {}, 0)):
            with self.assertRaisesRegex(Fail, "workflow incomplete after setup"):
                with files._resources(ctx, 1):
                    ctx.sandboxes.append("sbx_owned")
                    raise Skip("late unavailable feature")
        delete.assert_called_once_with("sbx_owned")
        self.assertEqual(ctx.sandboxes, [])
        self.assertEqual(ctx.metrics["cleanup_api_verified"], 1)

    def test_cleanup_failure_keeps_original_state_loss_evidence(self):
        ctx = LocalGuest()
        with patch.object(ctx, "delete", return_value=503):
            with self.assertRaisesRegex(Fail, "SEVERITY-1 original bytes missing; cleanup failed: sandbox sbx_owned: DELETE HTTP 503"):
                with files._resources(ctx, 1):
                    ctx.sandboxes.append("sbx_owned")
                    raise Fail("SEVERITY-1 original bytes missing")
        self.assertEqual(ctx.sandboxes, ["sbx_owned"])
        self.assertEqual(ctx.metrics["cleanup_api_verified"], 0)

    def test_bad_snapshot_list_cannot_claim_cleanup_disappearance(self):
        ctx = LocalGuest()
        with patch.object(ctx, "req", return_value=(503, {"error": "overloaded"}, 0)):
            with self.assertRaisesRegex(Fail, "snapshot list -> HTTP 503"):
                files._snapshot_list(ctx, "sbx_owned", "snap_owned", present=False)


if __name__ == "__main__":
    unittest.main()

"""Offline oracle falsification, not evidence of a live lifecycle/load run.

Guest snippets use real local files/fsync/links, logical sparse extents, rename
and unlink/recreation. Only transport is replaced; corruption must fail even
when all aliases agree. Local tree copies falsify rollback/isolation oracles,
not Platinum lifecycle behavior or physical sparse allocation.
"""
import copy
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import checks_wf_files as files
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

"""Offline oracle falsification, not evidence of a live lifecycle/load run.

Guest snippets use real local files/fsync/links. Only HTTP transport is replaced;
intentional byte/metadata corruption must fail even when all aliases agree.
"""
import copy
import os
import shlex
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

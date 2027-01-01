"""Local tests for checks_ci_buildkite: where it finds bun and the scaler, and what it proves without them.
They do not replace the live check."""
import os
import stat
import tempfile
import unittest
from unittest.mock import Mock, patch

import checks_ci_buildkite as c
import gutil as g
from core import REGISTRY, Fail, Skip


def write_bun(d: str, body: bytes) -> str:
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, "bun")
    with open(p, "wb") as f:
        f.write(body)
    os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
    return p


GOOD_BUN = b'#!/bin/sh\n[ "$2" = --help ] && echo "platinum-buildkite-scaler - one runner VM per job"\nexit 0\n'


def live_api(ctx, path):
    """The live API's verdicts as the rig measured them (11 refused, the rest accepted)."""
    return "refused" if path in c.REFUSED else "accepted"


class CachePathsMatchApi(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.empty = os.path.join(self.tmp.name, "empty")
        os.makedirs(self.empty)
        self.ctx = Mock()

    def run_check(self, env, api=live_api, dirs=None):
        scaler_calls = []

        def scaler_verdict(bun, cli, ctx, path):
            scaler_calls.append((bun, cli, path))
            return ("refused", "error: --cache") if path in c.REFUSED else ("accepted", "")
        with patch.dict(os.environ, env), patch.object(c, "api_verdict", side_effect=api) as api_mock, \
                patch.object(c, "scaler_verdict", side_effect=scaler_verdict), \
                patch.object(g, "tool_dirs", return_value=dirs if dirs is not None else [], create=True):
            c.cache_paths_match_api(self.ctx)
        return api_mock, scaler_calls

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["ci_buildkite.cache_paths_match_api"].kind, "correctness")
        self.assertEqual(REGISTRY["ci_buildkite.cache_paths_match_api"].cost, "light")

    def test_bun_off_path_in_bun_install_runs_the_scaler_half(self):
        bun = write_bun(os.path.join(self.tmp.name, "bi", "bin"), GOOD_BUN)
        _, calls = self.run_check({"PATH": self.empty, "BUN_INSTALL": os.path.dirname(os.path.dirname(bun))},
                                  dirs=[os.path.dirname(bun)])
        self.assertTrue(calls and all(b == bun for b, _, _ in calls), calls)

    def test_no_bun_anywhere_still_holds_the_live_api_to_the_table(self):
        # The lane, 2026-12-05 12:47Z (PR 4036 at 70d89d925): skipped with "no bun on PATH", wall 0 ms.
        api, calls = self.run_check({"PATH": self.empty}, dirs=[self.empty])
        self.assertEqual(calls, [])
        probed = [a.args[1] for a in api.call_args_list]
        for p in c.REFUSED + c.ACCEPTED:
            self.assertIn(p, probed)
        self.ctx.metric.assert_any_call("ci_buildkite_scaler_half_ran", 0)

    def test_a_bun_the_box_cannot_exec_is_not_an_error(self):
        bun = write_bun(os.path.join(self.tmp.name, "nx", "bin"), b"\x7fELF-not-really")
        _, calls = self.run_check({"PATH": os.path.dirname(bun)}, dirs=[self.empty])
        self.assertEqual(calls, [])
        self.assertIn("cannot start", " ".join(str(a) for a in self.ctx.note.call_args_list))

    def test_without_the_scaler_an_api_that_accepts_a_protected_path_fails(self):
        def api(ctx, path):
            return "accepted" if path == "/var/lib/docker" else live_api(ctx, path)
        with self.assertRaises(Fail) as e:
            self.run_check({"PATH": self.empty}, api=api, dirs=[self.empty])
        self.assertIn("/var/lib/docker", str(e.exception))

    def test_a_target_without_volumes_is_still_a_skip(self):
        def api(ctx, path):
            raise Skip("volumes are not available to this key on the target: HTTP 404 volumes are not enabled")
        with self.assertRaises(Skip):
            self.run_check({"PATH": self.empty}, api=api, dirs=[self.empty])

    def test_a_scaler_stage_that_cannot_start_is_a_skip(self):
        bun = write_bun(os.path.join(self.tmp.name, "nx2", "bin"), b"\x7fELF-not-really")
        ctx = Mock(); ctx.t.api = "http://127.0.0.1:9"; ctx.t.key = "pt_test"
        with self.assertRaises(Skip):
            c.scaler_verdict(bun, os.path.join(self.tmp.name, "cli.ts"), ctx, "/cache/deps")


if __name__ == "__main__":
    unittest.main()

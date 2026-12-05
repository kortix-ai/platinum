"""Local tests for checks_ci_gitlab: where the check finds bun and the executor. They do not replace the live check."""
import os
import pathlib
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import checks_ci_gitlab as c
import gutil as g
from core import REGISTRY, Skip

# What the executor prints for each refused case; one log matches every case's pattern.
REFUSED = "the API refused this job's OIDC token; PLATINUM_JOB_CACHES is not set; {project} needs a verified project"


def fake_bun(d: str) -> str:
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, "bun")
    with open(p, "w") as f:
        f.write("#!/bin/sh\nexit 0\n")
    os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
    return p


class RefusesBeforeVmFindsBun(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.empty = os.path.join(self.tmp.name, "empty-path")
        os.makedirs(self.empty)

    def run_check(self, env, trees=()):
        ctx = Mock(); ctx.t.api = "http://127.0.0.1:9"; ctx.t.key = "pt_test"; ctx.run_id = "t-1"
        calls = []

        def stage(*args):
            calls.append(args)
            return subprocess.CompletedProcess(args, c.BUILD_FAIL, "", REFUSED)
        with patch.dict(os.environ, env), patch.object(c, "stage", side_effect=stage), \
                patch.object(c, "lane_trees", return_value=list(trees), create=True):
            c.refuses_before_vm(ctx)
        return calls

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["ci_gitlab.refuses_before_vm"].kind, "correctness")
        self.assertEqual(REGISTRY["ci_gitlab.refuses_before_vm"].cost, "light")

    def test_bun_off_path_in_bun_install_runs_the_check(self):
        # The lane, 2026-12-05 (PR 4038 at 3db4fe01f): giga skipped this check with "no bun on PATH".
        bun = fake_bun(os.path.join(self.tmp.name, "bun-install", "bin"))
        calls = self.run_check({"PATH": self.empty, "BUN_INSTALL": os.path.dirname(os.path.dirname(bun))})
        self.assertEqual(len(calls), 3)                      # one prepare per case, no cleanup
        self.assertTrue(all(a[0] == bun for a in calls), calls)

    def test_bun_off_path_in_home_dot_bun_runs_the_check(self):
        home = os.path.join(self.tmp.name, "home")
        bun = fake_bun(os.path.join(home, ".bun", "bin"))
        env = {"PATH": self.empty, "HOME": home}
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("BUN_INSTALL", None)
            calls = self.run_check(env)
        self.assertEqual(calls[0][0], bun)

    def test_no_bun_anywhere_skips_and_names_where_it_looked(self):
        with patch.object(g, "tool_dirs", return_value=[self.empty]), self.assertRaises(Skip) as e:
            self.run_check({"PATH": self.empty})
        self.assertIn(self.empty, str(e.exception))

    def test_a_giga_copy_outside_the_checkout_finds_the_executor_under_giga_repo(self):
        bun = fake_bun(os.path.join(self.tmp.name, "b", "bin"))
        with patch.object(g, "REPO", pathlib.Path(self.empty)):
            calls = self.run_check({"PATH": os.path.dirname(bun), "GIGA_REPO": str(pathlib.Path(__file__).resolve().parents[2])})
        self.assertTrue(calls[0][1].endswith(os.path.join("packages", "ci-gitlab", "src", "cli.ts")), calls[0])

    def test_on_the_lane_the_executor_comes_from_the_rolled_tree(self):
        # The lane's giga is verify/giga alone; lane-roll.sh keeps the served commit's tree while giga runs.
        bun = fake_bun(os.path.join(self.tmp.name, "b", "bin"))
        tree = os.path.join(self.tmp.name, "lane-roll", "0123456789ab", "tree")
        cli = os.path.join(tree, "packages", "ci-gitlab", "src", "cli.ts")
        os.makedirs(os.path.dirname(cli)); open(cli, "w").close()
        with patch.object(g, "REPO", pathlib.Path(self.empty)), patch.dict(os.environ, {"GIGA_REPO": "", "PT_REPO": ""}), \
                patch.object(pathlib.Path, "cwd", return_value=pathlib.Path(self.empty)):
            calls = self.run_check({"PATH": os.path.dirname(bun)}, trees=[tree])
        self.assertEqual(calls[0][1], cli)

    def test_lane_trees_follows_the_served_source_version(self):
        ctx = Mock()
        with patch.object(g, "raw", return_value=(200, b'{"sourceVersion":"git:0123456789ab"}')):
            self.assertEqual(c.lane_trees(ctx), [os.path.join(c.LANE_ROLL, "0123456789ab", "tree")])
        for answer in [(200, b'{"sourceVersion":"git:../../etc"}'), (404, b""), (200, b"not json")]:
            with patch.object(g, "raw", return_value=answer):
                self.assertEqual(c.lane_trees(ctx), [], answer)


class FindTool(unittest.TestCase):
    def test_path_wins_over_the_extra_dirs(self):
        with tempfile.TemporaryDirectory() as d:
            on_path, extra = fake_bun(os.path.join(d, "p")), fake_bun(os.path.join(d, "x", "bin"))
            with patch.dict(os.environ, {"PATH": os.path.dirname(on_path), "BUN_INSTALL": os.path.dirname(os.path.dirname(extra))}):
                self.assertEqual(g.find_tool("bun"), on_path)

    def test_a_non_executable_file_is_not_a_tool(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "bin"))
            open(os.path.join(d, "bin", "bun"), "w").close()
            with patch.dict(os.environ, {"PATH": d, "BUN_INSTALL": d}), patch.object(g, "tool_dirs", return_value=[os.path.join(d, "bin")]):
                self.assertIsNone(g.find_tool("bun"))

    def test_the_extra_dirs_cover_the_lane_layouts(self):
        with patch.dict(os.environ, {"BUN_INSTALL": "/x/bun", "HOME": "/home/u"}):
            dirs = g.tool_dirs()
        for d in ("/x/bun/bin", "/home/u/.bun/bin", "/root/.bun/bin", "/usr/local/bin"):
            self.assertIn(d, dirs)
        self.assertLess(dirs.index("/x/bun/bin"), dirs.index("/usr/local/bin"))


if __name__ == "__main__":
    unittest.main()

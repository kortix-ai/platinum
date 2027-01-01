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
from core import REGISTRY, Fail, Skip

# What the executor prints for each refused case; one log matches every case's pattern.
REFUSED = "the API refused this job's OIDC token; PLATINUM_JOB_CACHES is not set; {project} needs a verified project"


def fake_bun(d: str) -> str:
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, "bun")
    with open(p, "w") as f:
        f.write('#!/bin/sh\n[ "$2" = version ] && echo "platinum-gitlab-executor 0.1.0"\nexit 0\n')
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

    def test_a_bun_the_box_cannot_exec_is_a_skip_not_an_error(self):
        # Lane 6550c394d (07:51Z, a61851f02): the check was ERROR in 4 ms once bun was found. An exec failure of the
        # runtime (here: no shebang, ENOEXEC) is the box's problem, so it must be a Skip that says so.
        d = os.path.join(self.tmp.name, "nx", "bin"); os.makedirs(d)
        bun = os.path.join(d, "bun")
        with open(bun, "wb") as f:
            f.write(b"\x7fELF-not-really")
        os.chmod(bun, 0o755)
        ctx = Mock(); ctx.t.api = "http://127.0.0.1:9"; ctx.t.key = "pt_test"; ctx.run_id = "t-1"
        with patch.dict(os.environ, {"PATH": d}), patch.object(c, "lane_trees", return_value=[], create=True), \
                self.assertRaises(Skip) as e:
            c.refuses_before_vm(ctx)
        self.assertIn(bun, str(e.exception))

    def test_an_executor_that_does_not_start_is_a_skip_with_its_output(self):
        d = os.path.join(self.tmp.name, "bad", "bin"); os.makedirs(d)
        bun = os.path.join(d, "bun")
        with open(bun, "w") as f:
            f.write("#!/bin/sh\necho 'error: Cannot find module ./main.ts' >&2\nexit 1\n")
        os.chmod(bun, 0o755)
        with patch.object(c, "stage") as stage, self.assertRaises(Skip) as e:
            self.run_check({"PATH": d})
        self.assertIn("Cannot find module", str(e.exception))
        stage.assert_not_called()


class RefusedTokenGetsNoVm(unittest.TestCase):
    def run_check(self, exchange, create):
        ctx = Mock(); ctx.t.template = "pt-base"; ctx.run_id = "t-1"; ctx.calls = []
        answers = {"/v1/auth/oidc/exchange": exchange, "/v1/sandboxes": create}
        with patch.object(g, "raw", side_effect=lambda _c, m, path, **kw: answers[path]) as raw:
            c.refused_token_gets_no_vm(ctx)
        return ctx, raw

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["ci_gitlab.refused_token_gets_no_vm"].kind, "correctness")
        self.assertEqual(REGISTRY["ci_gitlab.refused_token_gets_no_vm"].cost, "light")

    def test_refused_exchange_and_refused_create_pass_without_the_shared_key(self):
        ctx, raw = self.run_check((401, b'{"error":"no trust admits this issuer"}'), (401, b'{"error":"unauthorized"}'))
        self.assertTrue(all(call.kwargs.get("auth") is False for call in raw.call_args_list))
        self.assertTrue(raw.call_args_list[1].kwargs["headers"]["Authorization"].startswith("Bearer ey"))
        ctx.adopt.assert_not_called()

    def test_an_exchange_that_mints_a_key_fails(self):
        with self.assertRaises(Fail):
            self.run_check((200, b'{"api_key":"pt_live_abc"}'), (401, b""))

    def test_a_server_error_is_not_a_refusal(self):
        with self.assertRaises(Fail):
            self.run_check((500, b'{"error":"OIDC exchange failed"}'), (401, b""))

    def test_a_create_with_the_token_fails_and_the_vm_is_adopted_for_cleanup(self):
        ctx = Mock(); ctx.t.template = "pt-base"; ctx.run_id = "t-1"; ctx.calls = []
        answers = {"/v1/auth/oidc/exchange": (401, b"{}"), "/v1/sandboxes": (201, b'{"id":"sbx_abc"}')}
        with patch.object(g, "raw", side_effect=lambda _c, m, path, **kw: answers[path]), self.assertRaises(Fail):
            c.refused_token_gets_no_vm(ctx)
        ctx.adopt.assert_called_once_with("sbx_abc")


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

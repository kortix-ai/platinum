"""Offline oracles for cli.runner_disks and cli.runner_usage on a target without Runners (the load lane): the CLI must
say so, as cli.runner_runs asserts, instead of the check skipping. A skip of a feature's check fails the pre-prod gate's
feature accounting (2026-12-25, 73201f615: both of these skipped with 503 runners_unconfigured)."""
import contextlib
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_cli_runner_disks as rd
import checks_cli_runner_usage as ru
from core import Fail

OFF = (503, {"error": "Runners is not configured on this deployment", "code": "runners_unconfigured"}, 5)
CLI_SAYS = "✗ (503) Runners is not configured on this deployment [runners_unconfigured]\n"


class Ctx:
    def __init__(self, answer):
        self.answer, self.metrics, self.notes = answer, {}, []

    def req(self, method, path, body=None, **kw):
        return self.answer

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, s):
        self.notes.append(s)


def run(mod, fn, answer, rc=1, stdout="", stderr=CLI_SAYS):
    ctx, calls = Ctx(answer), []

    def pt(*args, codes=(0,)):
        calls.append(args)
        if rc not in codes:
            raise Fail(f"pt runner {' '.join(args)} exited {rc}, not {codes}")
        return subprocess.CompletedProcess(args, rc, stdout, stderr)

    with patch.object(mod, "pt_runner", lambda c: contextlib.nullcontext(pt)):
        getattr(mod, fn)(ctx)
    return ctx, calls


class DisksRunnersOff(unittest.TestCase):
    def test_the_cli_names_the_reason_and_the_check_passes(self):
        ctx, calls = run(rd, "runner_disks", OFF)
        self.assertEqual(calls, [("disks", "ls")])
        self.assertEqual(ctx.metrics["cli_runner_disks_listed"], 0)
        self.assertIn("[runners_unconfigured]", ctx.notes[0])

    def test_a_cli_that_exits_0_fails(self):
        with self.assertRaisesRegex(Fail, "exited 0"):
            run(rd, "runner_disks", OFF, rc=0, stdout="no disks\n", stderr="")

    def test_a_cli_that_prints_a_table_fails(self):
        with self.assertRaisesRegex(Fail, "does not say so"):
            run(rd, "runner_disks", OFF, stdout="ID  SIZE\n")

    def test_another_api_error_is_not_off(self):
        with self.assertRaisesRegex(Fail, "-> 500"):
            run(rd, "runner_disks", (500, {"error": "boom", "code": "internal"}, 5))


class UsageRunnersOff(unittest.TestCase):
    def test_the_cli_names_the_reason_and_the_check_passes(self):
        ctx, calls = run(ru, "runner_usage", OFF)
        self.assertEqual(calls, [("usage", "--range", "1d")])
        self.assertEqual(ctx.metrics["cli_runner_usage_jobs"], 0)
        self.assertEqual(ctx.metrics["cli_runner_repos_listed"], 0)
        self.assertIn("[runners_unconfigured]", ctx.notes[0])

    def test_a_cli_without_the_api_code_fails(self):
        with self.assertRaisesRegex(Fail, "does not say so"):
            run(ru, "runner_usage", OFF, stderr="✗ something went wrong\n")

    def test_a_404_without_runners_counts_as_off_too(self):
        ctx, _ = run(ru, "runner_usage", (404, {"error": "not found", "code": "not_found"}, 5),
                     stderr="✗ (404) not found [not_found]\n")
        self.assertEqual(ctx.metrics["cli_runner_usage_jobs"], 0)


if __name__ == "__main__":
    unittest.main()

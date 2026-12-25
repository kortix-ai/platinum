"""Offline oracles for cli.runner_runs on a target without Runners (the load lane): the CLI must say so.
The stderr below is what this revision's CLI printed against a stub answering 503 runners_unconfigured."""
import contextlib
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_cli_runner_runs as rr
from core import Fail, Skip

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


def run(answer, rc=1, stdout="", stderr=CLI_SAYS):
    ctx, calls = Ctx(answer), []

    def pt(*args, codes=(0,)):
        calls.append(args)
        if rc not in codes:
            raise Fail(f"pt runner {' '.join(args)} exited {rc}, not {codes}")
        return subprocess.CompletedProcess(args, rc, stdout, stderr)

    with patch.object(rr, "pt_runner", lambda c: contextlib.nullcontext(pt)):
        rr.runner_runs(ctx)
    return ctx, calls


class RunnersOff(unittest.TestCase):
    def test_the_cli_names_the_reason_and_the_check_passes(self):
        ctx, calls = run(OFF)
        self.assertEqual(calls, [("runs", "--range", "7d", "--limit", "20")])
        self.assertEqual(ctx.metrics["cli_runner_runs_listed"], 0)
        self.assertIn("[runners_unconfigured]", ctx.notes[0])

    def test_a_cli_that_exits_0_fails(self):
        with self.assertRaisesRegex(Fail, "exited 0"):
            run(OFF, rc=0, stdout="no runs\n", stderr="")

    def test_a_cli_that_prints_a_table_fails(self):
        with self.assertRaisesRegex(Fail, "does not say so"):
            run(OFF, stdout="ID  REPO\n")

    def test_a_cli_without_the_api_code_fails(self):
        with self.assertRaisesRegex(Fail, "does not say so"):
            run(OFF, stderr="✗ something went wrong\n")

    def test_a_404_without_runners_counts_as_off_too(self):
        ctx, _ = run((404, {"error": "not found", "code": "not_found"}, 5),
                     stderr="✗ (404) not found [not_found]\n")
        self.assertEqual(ctx.metrics["cli_runner_runs_listed"], 0)

    def test_another_api_error_is_not_off(self):
        with self.assertRaisesRegex(Fail, "-> 500"):
            run((500, {"error": "boom", "code": "internal"}, 5))


if __name__ == "__main__":
    unittest.main()

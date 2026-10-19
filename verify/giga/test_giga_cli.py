"""The CLI must not signal success for a broken or unexecuted load check."""
import contextlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import core
import giga


class RunVerdictTests(unittest.TestCase):
    def run_check(self, fn, *, kind="perf", selected="load.probe", cost="heavy"):
        check = core.Check("load.probe", fn, "load", kind, cost)
        target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=("light", "heavy"))
        args = SimpleNamespace(target="fixture", max_sandboxes=None, only=None, category=None,
                               check=selected, cost=None, label=None, out=None, sha="fixture",
                               rerun_of=None, parallel=1, series=None)
        with patch.object(giga, "load_checks", return_value={check.id: check}), \
             patch.object(core.Target, "load", return_value=target), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return giga.cmd_run(args)

    def test_load_correctness_failure_is_nonzero_even_when_kind_is_perf(self):
        def corrupt(_ctx):
            raise core.Fail("file bytes changed under load")
        self.assertEqual(self.run_check(corrupt), 1)

    def test_load_runtime_error_is_nonzero(self):
        def broken(_ctx):
            raise RuntimeError("sampler stopped")
        self.assertEqual(self.run_check(broken), 1)

    def test_explicit_skipped_check_is_not_success(self):
        def unavailable(_ctx):
            raise core.Skip("no isolated load lane")
        self.assertEqual(self.run_check(unavailable), 2)

    def test_unknown_selection_cannot_succeed_without_running(self):
        self.assertEqual(self.run_check(lambda _ctx: None, selected="load.typo"), 2)

    def test_explicit_cost_exclusion_cannot_silently_drop_work(self):
        self.assertEqual(self.run_check(lambda _ctx: None, cost="destructive"), 2)

    def test_executed_success_is_success(self):
        def correct(ctx):
            ctx.metric("verified_bytes", 4096)
        self.assertEqual(self.run_check(correct), 0)


if __name__ == "__main__":
    unittest.main()

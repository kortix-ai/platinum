"""Local oracle tests for browsers.survive's kill step; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_browsers as b
from core import Fail


def fake_ctx(kills):
    """A ctx whose exec answers each `kill -9 <pid>` from `kills` (pid -> (stdout, rc)) and enforces check_rc
    like core.Ctx.exec; the browser is back at once, and cdp-url answers 503 so the check stops right after the
    kill step with a known failure."""
    ctx = Mock()
    calls = []

    def exec_(sid, cmd, timeout_ms=60000, check_rc=True):
        calls.append(cmd)
        if cmd.startswith("kill -9 "):
            out, rc = kills[cmd.split()[2]]
        else:
            out, rc = "999", 0
        if check_rc and rc != 0:
            raise Fail(f"exec {cmd[:60]!r} exit {rc}: stdout='None' stderr={out!r}")
        return out, rc, 5.0

    def req(method, path, body=None, timeout=None):
        if method == "GET":
            return 200, {"status": "running"}, 5.0
        if path.endswith("/cdp-url"):
            return 503, {"error": "stop here"}, 5.0
        return 200, {}, 5.0

    ctx.exec.side_effect = exec_
    ctx.req.side_effect = req
    return ctx, calls


class SurviveKill(unittest.TestCase):
    def run_survive(self, kills, pids):
        ctx, calls = fake_ctx(kills)
        with patch.object(b, "_create_watched", return_value=("brw_1", "sbx_1", None)), \
             patch.object(b, "_one_pid", side_effect=pids), \
             patch.object(b, "_record_browser_log"), patch.object(b.time, "sleep"):
            with self.assertRaises(Fail) as e:
                b._survive(ctx)
        return str(e.exception), calls

    def test_a_chromium_that_restarted_between_the_pid_read_and_the_kill_is_killed_again(self):
        # e6f178ef5 gate, 2026-12-15: "exec 'kill -9 284' exit 1: ... kill: No such process".
        msg, calls = self.run_survive({"284": ("sh: 1: kill: No such process\n", 1), "301": ("", 0)}, ["284", "301"])
        self.assertIn("cdp-url after the restart -> 503", msg)   # got past the kill step
        self.assertIn("kill -9 301 2>&1", calls)

    def test_any_other_kill_failure_still_fails(self):
        msg, _ = self.run_survive({"284": ("sh: 1: kill: Operation not permitted\n", 1)}, ["284"])
        self.assertIn("kill -9 284 exit 1", msg)

    def test_five_vanished_pids_fail(self):
        gone = ("sh: 1: kill: No such process\n", 1)
        msg, _ = self.run_survive({p: gone for p in "12345"}, list("12345"))
        self.assertIn("changed under every one of 5 kill attempts", msg)


if __name__ == "__main__":
    unittest.main()

"""Offline oracles for runners.job_log_tail where Runners is off (the load lane)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_runners as cr
from core import Fail

OFF = (503, {"error": "runners are not configured on this deployment", "code": "runners_unconfigured"})


class Ctx:
    def __init__(self, logs):
        self.logs, self.metrics, self.notes, self.asked = logs, {}, [], []

    def req(self, method, path, body=None, **kw):
        self.asked.append(path)
        if path.startswith("/v1/runners/runs"):
            return (*OFF, 5)
        return (*self.logs(path), 5)

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, s):
        self.notes.append(s)


class RunnersOff(unittest.TestCase):
    def test_every_log_read_answers_the_same_refusal(self):
        ctx = Ctx(lambda p: OFF)
        cr.runners_job_log_tail(ctx)
        self.assertEqual(ctx.metrics["runner_log_route_off"], 1)
        self.assertIn("/v1/runners/jobs/1/logs?tail=1", ctx.asked)

    def test_a_tail_read_that_gets_past_the_switch_fails(self):
        with self.assertRaisesRegex(Fail, r"\?tail=yes -> 400 bad_request"):
            cr.runners_job_log_tail(Ctx(lambda p: (400, {"code": "bad_request"}) if p.endswith("?tail=yes") else OFF))

    def test_a_500_fails(self):
        with self.assertRaisesRegex(Fail, "-> 500"):
            cr.runners_job_log_tail(Ctx(lambda p: (500, {"code": "internal"}) if "tail=1" in p else OFF))


if __name__ == "__main__":
    unittest.main()

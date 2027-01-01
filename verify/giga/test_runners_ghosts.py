"""Local tests for checks_runners.runners_no_ghost_queued_jobs; they do not replace the live check."""
import datetime
import unittest
from unittest.mock import Mock

import checks_runners as c
from core import REGISTRY, Fail


def iso(seconds_ago):
    t = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=seconds_ago)
    return t.isoformat().replace("+00:00", "Z")


def fake_ctx(code, body):
    ctx = Mock()
    ctx.req.return_value = (code, body, 1)
    return ctx


class NoGhostQueuedJobs(unittest.TestCase):
    def test_registered_light_correctness(self):
        chk = REGISTRY["runners.no_ghost_queued_jobs"]
        self.assertEqual((chk.kind, chk.cost), ("correctness", "light"))

    def test_a_job_queued_past_the_limit_fails(self):
        rows = [{"kind": "job", "id": "9", "status": "queued", "created_at": iso(25 * 3600)},
                {"kind": "job", "id": "10", "status": "queued", "created_at": iso(60)}]
        self.assertRaisesRegex(Fail, r"1 runner job\(s\) still queued.*\['9'\]", c.runners_no_ghost_queued_jobs, fake_ctx(200, {"rows": rows}))

    def test_young_queued_jobs_pass(self):
        ctx = fake_ctx(200, {"rows": [{"kind": "job", "id": "10", "status": "queued", "created_at": iso(23 * 3600)}]})
        c.runners_no_ghost_queued_jobs(ctx)
        ctx.metric.assert_any_call("runner_jobs_queued_past_24h", 0)

    def test_unconfigured_and_switched_off_contracts(self):
        c.runners_no_ghost_queued_jobs(fake_ctx(503, {"code": "runners_unconfigured"}))
        c.runners_no_ghost_queued_jobs(fake_ctx(404, {"code": "not_found"}))
        self.assertRaises(Fail, c.runners_no_ghost_queued_jobs, fake_ctx(503, {"code": "other"}))


if __name__ == "__main__":
    unittest.main()

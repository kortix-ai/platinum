"""concurrency.burst_20_admitted_or_refused_cleanly: a burst the org's budget refused whole with 429s is raced
again after the refill; every other rule still fails as before (checks_concurrency.burst_20)."""
import unittest
from types import SimpleNamespace
from unittest import mock

import checks_concurrency as concurrency
from core import Fail

ID = lambda i: (201, {"id": f"sbx_{i}"}, {})
BUDGET = (429, {"error": "too many write requests for this org (20/s sustained)", "code": "rate_limited", "bucket": "org_mutation"}, {})
POOL = (429, {"error": "org resource pool exhausted", "code": "pool_exceeded"}, {})
NO_ROOM = (503, {"error": "no host has room", "code": "no_capacity"}, {})


class FakeCtx:
    """Answers each create from a list of rounds (20 answers each), records what the check saw."""

    def __init__(self, rounds):
        self.rounds, self.calls, self.notes, self.metrics, self.adopted, self.reserved = [list(r) for r in rounds], 0, [], {}, [], []
        self.t, self.run_id = SimpleNamespace(template="tpl", shape=(1, 512, 2)), "run"

    def reserve(self, n):
        self.reserved.append(n)

    def req(self, method, path, body=None, **kw):
        assert (method, path) == ("POST", "/v1/sandboxes") and kw["retry_503"] is False and kw["retry_429"] is False
        self.calls += 1
        return self.rounds[0].pop(0)

    def note(self, msg):
        self.notes.append(msg)
        self.rounds.pop(0)

    def metric(self, name, value):
        self.metrics[name] = value

    def adopt(self, sid):
        self.adopted.append(sid)


def run(rounds):
    ctx = FakeCtx(rounds)
    with mock.patch.object(concurrency.time, "sleep") as sleep, mock.patch.object(concurrency.g, "parallel", lambda n, fn: [fn(i) for i in range(n)]):
        try:
            concurrency.burst_20(ctx)
            return ctx, sleep, None
        except Fail as e:
            return ctx, sleep, e


class BurstBudgetTests(unittest.TestCase):
    def test_a_burst_that_reached_the_create_path_is_judged_at_once(self):
        ctx, sleep, err = run([[ID(i) for i in range(8)] + [BUDGET] * 12])
        self.assertIsNone(err)
        self.assertEqual((ctx.calls, ctx.metrics["admitted"], ctx.metrics["refused"], ctx.notes), (20, 8, 12, []))
        self.assertEqual(ctx.metrics["refusals"], {"429 rate_limited/org_mutation": 12})
        self.assertEqual((len(ctx.adopted), ctx.reserved), (8, [20]))
        sleep.assert_not_called()

    def test_a_burst_refused_whole_by_the_budget_is_raced_again_after_the_refill(self):
        # Staging gate ca3144aac (lane, 2026-11-19 23:58:49): all 20 429 in 355 ms, "nothing admitted".
        ctx, sleep, err = run([[BUDGET] * 10 + [POOL] * 10, [ID(i) for i in range(5)] + [BUDGET] * 15])
        self.assertIsNone(err)
        self.assertEqual((ctx.calls, ctx.metrics["admitted"], len(ctx.notes), ctx.reserved), (40, 5, 1, [20]))
        self.assertIn("pool_exceeded", ctx.notes[0])
        sleep.assert_called_once_with(concurrency.BURST_BUDGET_REFILL_S)

    def test_three_bursts_refused_whole_still_fail_and_name_the_limiter(self):
        ctx, sleep, err = run([[BUDGET] * 20] * concurrency.BURST_BUDGET_ROUNDS)
        self.assertIn("nothing admitted", str(err))
        self.assertIn("org_mutation", str(err))
        self.assertIn("after 3 rounds", str(err))
        self.assertEqual((ctx.calls, sleep.call_count, ctx.adopted), (60, 2, []))

    def test_a_burst_refused_whole_with_503_is_not_raced_again(self):
        ctx, sleep, err = run([[NO_ROOM] * 20])
        self.assertIn("nothing admitted", str(err))
        self.assertEqual(ctx.calls, 20)
        sleep.assert_not_called()

    def test_an_answer_without_a_machine_code_still_fails_at_once(self):
        for bad in ((500, {"error": "boom"}, {}), (429, "text", {}), (400, {"code": "bad_request"}, {})):
            ctx, sleep, err = run([[ID(0)] + [BUDGET] * 18 + [bad]])
            self.assertIn("other", str(err))
            self.assertEqual(ctx.calls, 20)
            sleep.assert_not_called()


if __name__ == "__main__":
    unittest.main()

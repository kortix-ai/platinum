"""concurrency.parallel_stop_one_sandbox: a round the org mutation budget refused whole is raced again; every
other rule still fails as before (checks_concurrency.parallel_stop)."""
import unittest
from unittest import mock

import checks_concurrency as concurrency
from core import Fail


class FakeCtx:
    """Answers each stop from a list of rounds (5 codes each), records what the check saw."""

    def __init__(self, rounds):
        self.rounds, self.calls, self.notes, self.metrics, self.waited = [list(r) for r in rounds], 0, [], {}, []

    def create(self):
        return "sbx_test", {}

    def req(self, method, path, body=None, **kw):
        assert (method, path) == ("POST", "/v1/sandboxes/sbx_test/stop") and kw == {"retry_503": False, "retry_429": False}
        self.calls += 1
        return self.rounds[0].pop(), {}

    def note(self, msg):
        self.notes.append(msg)
        self.rounds.pop(0)

    def metric(self, name, value):
        self.metrics[name] = value

    def wait_state(self, sid, states, timeout):
        self.waited.append((sid, states))


def run(rounds):
    ctx = FakeCtx(rounds)
    with mock.patch.object(concurrency.time, "sleep") as sleep, mock.patch.object(concurrency.g, "parallel", lambda n, fn: [fn(i) for i in range(n)]):
        try:
            concurrency.parallel_stop(ctx)
            return ctx, sleep, None
        except Fail as e:
            return ctx, sleep, e


class ParallelStopTests(unittest.TestCase):
    def test_a_round_that_reached_the_stop_path_is_judged_at_once(self):
        ctx, sleep, err = run([[200, 409, 409, 429, 429]])
        self.assertIsNone(err)
        self.assertEqual((ctx.calls, ctx.metrics["codes"], ctx.notes), (5, [200, 409, 409, 429, 429], []))
        self.assertEqual(ctx.waited, [("sbx_test", {"stopped"})])
        sleep.assert_not_called()

    def test_a_round_refused_whole_by_the_budget_is_raced_again_after_the_refill(self):
        # The lane, 2026-11-15 (#3414 on 7635ba5e8): [429, 429, 429, 429, 429] failed the check.
        ctx, sleep, err = run([[429] * 5, [200, 409, 409, 409, 409]])
        self.assertIsNone(err)
        self.assertEqual((ctx.calls, ctx.metrics["codes"], len(ctx.notes)), (10, [200, 409, 409, 409, 409], 1))
        sleep.assert_called_once_with(concurrency.STOP_BUDGET_REFILL_S)

    def test_three_rounds_refused_whole_still_fail(self):
        ctx, sleep, err = run([[429] * 5] * concurrency.STOP_BUDGET_ROUNDS)
        self.assertIn("after 3 rounds", str(err))
        self.assertEqual((ctx.calls, sleep.call_count, ctx.waited), (15, 2, []))

    def test_a_5xx_or_another_4xx_still_fails_and_is_not_retried(self):
        for bad in (500, 400):
            ctx, sleep, err = run([[200, 409, 409, 409, bad]])
            self.assertIn(f"parallel stop codes", str(err))
            self.assertEqual((ctx.calls, ctx.waited), (5, []))
            sleep.assert_not_called()

    def test_no_stop_taking_is_still_a_failure(self):
        ctx, _, err = run([[409, 409, 409, 429, 429]])
        self.assertIsNotNone(err)
        self.assertEqual(ctx.calls, 5)


if __name__ == "__main__":
    unittest.main()

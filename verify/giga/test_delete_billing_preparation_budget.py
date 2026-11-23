"""sandbox.delete_billing_preparation_burst: a DELETE burst the org's budget refused whole with 429s is raced
again after the refill; every other rule still fails as before
(checks_delete_billing_preparation.delete_billing_preparation_burst)."""
import unittest
from unittest import mock

import checks_delete_billing_preparation as dbp
from core import Fail

SID, PEER = "sbx_burst", "sbx_peer"


class FakeCtx:
    """Answers each DELETE of the burst from a list of rounds (20 codes each); the reads after it follow
    after_get / after_start."""

    def __init__(self, rounds, after_get=404, after_start=404):
        self.rounds = [list(r) for r in rounds]
        self.after_get, self.after_start = after_get, after_start
        self.deletes, self.notes, self.metrics, self.creates, self.deleted = 0, [], {}, 0, []

    def create(self):
        self.creates += 1
        return (SID if self.creates == 1 else PEER), {}

    def exec(self, sid, cmd):
        return None

    def req(self, method, path, body=None, **kw):
        if method == "DELETE":
            assert path == f"/v1/sandboxes/{SID}" and kw["retry_503"] is False and kw["retry_429"] is False
            self.deletes += 1
            return self.rounds[0].pop(0), {}, {}
        if method == "POST":
            return self.after_start, {}, {}
        return self.after_get, {}, {}

    def note(self, msg):
        self.notes.append(msg)
        self.rounds.pop(0)

    def metric(self, name, value):
        self.metrics[name] = value

    def delete(self, sid):
        self.deleted.append(sid)


def run(rounds, **kw):
    ctx = FakeCtx(rounds, **kw)
    with mock.patch.object(dbp.time, "sleep") as sleep:
        try:
            dbp.delete_billing_preparation_burst(ctx)
            err = None
        except Fail as e:
            err = str(e)
    return ctx, sleep, err


class DeleteBillingPreparationBudget(unittest.TestCase):
    def test_a_burst_that_reached_the_delete_path_is_judged_at_once(self):
        ctx, sleep, err = run([[202] + [404] * 19])
        self.assertIsNone(err)
        self.assertEqual(ctx.deletes, 20)
        sleep.assert_not_called()
        self.assertEqual(ctx.metrics["delete_burst_rounds"], 1)
        self.assertEqual(ctx.deleted, [PEER])

    def test_a_round_refused_whole_by_the_budget_is_raced_again(self):
        # Release gate 9d9906302 (2026-11-23): all 20 answered 429.
        ctx, sleep, err = run([[429] * 20, [202] + [429] * 5 + [404] * 14])
        self.assertIsNone(err)
        self.assertEqual(ctx.deletes, 40)
        sleep.assert_called_once_with(dbp.BURST_BUDGET_REFILL_S)
        self.assertEqual(ctx.metrics["delete_burst_rounds"], 2)
        self.assertIn("all 20 refused with 429", ctx.notes[0])
        self.assertEqual(ctx.deleted, [PEER])   # the peer still proves the pool progresses

    def test_every_round_refused_whole_still_fails(self):
        ctx, sleep, err = run([[429] * 20] * dbp.BURST_BUDGET_ROUNDS)
        self.assertIn("did not complete cleanly", err)
        self.assertIn(f"after {dbp.BURST_BUDGET_ROUNDS} rounds", err)
        self.assertEqual(sleep.call_count, dbp.BURST_BUDGET_ROUNDS - 1)

    def test_a_server_error_in_the_burst_still_fails_at_once(self):
        ctx, sleep, err = run([[202] + [500] + [404] * 18])
        self.assertIn("did not complete cleanly", err)
        sleep.assert_not_called()

    def test_a_tombstone_that_reappears_still_fails(self):
        ctx, sleep, err = run([[202] + [404] * 19], after_get=200)
        self.assertIn("tombstone reappeared", err)

    def test_a_terminal_sandbox_that_accepts_start_still_fails(self):
        ctx, sleep, err = run([[202] + [404] * 19], after_start=202)
        self.assertIn("accepted START", err)


if __name__ == "__main__":
    unittest.main()

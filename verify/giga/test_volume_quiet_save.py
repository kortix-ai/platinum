"""Local tests for volume.quiet_save's verdict against fake saves and writes: a slow save fails it, a save slowed by
the client's own 429 pauses is made again, and a run that could judge none fails. They do not replace the live check."""
import time
import unittest
from unittest.mock import patch

import checks_volume_quiet_save as qs
from core import Ctx, Fail, Target


class QuietSave(unittest.TestCase):
    def run_check(self, save_ms, limited=0, put=None):
        ctx = Ctx(Target(name="t", api="https://api.example", key="k", allow=("light",)), "t")
        files, left = {}, [limited]   # how many of the saves meet a 429, and then take far too long

        def save(ctx, v, up):
            files.update({(v, p): d for p, d in up.items()})
            if len(up) == 1:
                time.sleep(0.01)   # the writers run meanwhile
                if "quiet_save_alone" in ctx.timings and len(ctx.timings["quiet_save_alone"]) == 3 and left[0]:
                    left[0] -= 1
                    ctx.rate_limited[0] += 1
                    return 10 * qs.LIMIT_MS
            return save_ms

        def must_put(ctx, v, path, data):
            files[(v, path)] = data
            return {"commit_id": "vc"}

        with patch.object(qs, "_save", save), patch.object(qs, "must_put", put or must_put), \
                patch.object(qs, "get", lambda ctx, v, p: (200, files[(v, p)], {})), patch.object(qs, "PAUSE_S", 0.001):
            return ctx, qs._quiet_save(ctx, "quiet", ["b1", "b2"])

    def test_fast_saves_pass_and_are_timed(self):
        ctx, said = self.run_check(300)
        self.assertEqual(len(ctx.timings["quiet_save_busy"]), qs.SAVES)
        self.assertIn("saves landed beside", said)

    def test_a_slow_save_fails(self):
        with self.assertRaisesRegex(Fail, "saves took"):
            self.run_check(qs.LIMIT_MS)

    def test_a_save_slowed_by_429_pauses_is_made_again(self):
        ctx, _ = self.run_check(300, limited=3)
        self.assertEqual(ctx.timings["quiet_save_busy"], [300] * qs.SAVES)
        self.assertEqual(len(ctx.notes), 3)

    def test_a_run_that_could_judge_no_save_fails(self):
        with self.assertRaisesRegex(Fail, "was not measured"):
            self.run_check(300, limited=1000)

    def test_a_busy_write_that_fails_fails_the_check(self):
        def refuse(*_):
            raise Fail("PUT -> 503")
        with self.assertRaises(Fail), patch.object(qs.threading.Barrier, "wait", side_effect=qs.threading.BrokenBarrierError):
            self.run_check(300, put=refuse)


if __name__ == "__main__":
    unittest.main()

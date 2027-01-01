"""Local tests for checks_concurrency.capacity_returns' helpers; they do not replace the live check."""
import unittest

import checks_concurrency as c


class FakeClock:
    def __init__(self):
        self.t = 0.0

    def time(self):
        return self.t

    def sleep(self, s):
        self.t += s


class StableValue(unittest.TestCase):
    def run_reads(self, values, **kw):
        it, clk = iter(values), FakeClock()
        return c.stable_value(lambda: next(it), sleep=clk.sleep, clock=clk.time, **kw)

    def test_settles_on_three_equal_reads(self):
        # 876e15ca8 gate: the heavy phase's boxes still leaving, then the lane settles at 70.
        self.assertEqual(self.run_reads([62, 70, 74, 70, 70, 70]), 70)

    def test_a_quiet_fleet_answers_at_once(self):
        self.assertEqual(self.run_reads([70, 70, 70]), 70)

    def test_never_settles_within_the_limit(self):
        self.assertIsNone(self.run_reads([62, 70] * 50, limit=30))

    def test_zero_allocated_is_a_value(self):
        self.assertEqual(self.run_reads([0, 0, 0]), 0)


class Released(unittest.TestCase):
    def test_back_at_or_under_base(self):
        self.assertTrue(c.released(66, 70, 86, 16))   # the 13 earlier gates: 70 -> 86 -> 66

    def test_a_box_that_came_back_does_not_hold_the_check(self):
        # base 62 read mid-churn; an 8-vCPU box is allocated again; our 16 vCPU are released.
        self.assertTrue(c.released(70, 62, 86, 16))

    def test_our_boxes_still_held(self):
        self.assertFalse(c.released(80, 70, 86, 16))

    def test_unknown_own_cpu_needs_the_base(self):
        self.assertFalse(c.released(70, 62, 86, 0))


if __name__ == "__main__":
    unittest.main()

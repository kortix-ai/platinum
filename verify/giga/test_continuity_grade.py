"""Unit tests for the continuity grades (checks_continuity.grade_rep / grade_cell) and the Load Lab
summary that uses them. No platform is touched.  Run: cd verify/giga && python3 -m unittest test_continuity_grade"""
import os
import tempfile
import unittest

import checks_continuity as cc

OK, SLOW, BROKE, NA = "✓", "~", "✗", "—"

# Load Lab run ll-20261018T144111-84c1, W12 (auto-sleep and wake): one wake took 63 s.
W12_BASE = {"idle_to_autostop": 70100.0, "wake_on_edge_request": 604.0}
W12_REPS = [
    {"status": "pass", "steps": {"idle_to_autostop": 70140, "wake_on_edge_request": 62635, "_wall": 135241}},
    {"status": "pass", "steps": {"idle_to_autostop": 80097, "wake_on_edge_request": 590, "_wall": 83055}},
    {"status": "pass", "steps": {"idle_to_autostop": 70087, "wake_on_edge_request": 578, "_wall": 73040}},
]


def cell(*grades):
    return cc.grade_cell([{"grade": g} for g in grades])


class GradeCell(unittest.TestCase):
    def test_one_slow_repetition_makes_the_cell_slower(self):
        self.assertEqual(cell(SLOW, OK, OK), SLOW)
        self.assertEqual(cell(OK, OK, SLOW), SLOW)

    def test_majority_slow_is_still_slower(self):
        self.assertEqual(cell(SLOW, OK, SLOW), SLOW)   # W1 in the same run

    def test_any_interruption_wins(self):
        self.assertEqual(cell(OK, SLOW, BROKE), BROKE)
        self.assertEqual(cell(BROKE, OK, OK), BROKE)

    def test_all_within_budget_kept_working(self):
        self.assertEqual(cell(OK, OK, OK), OK)

    def test_skipped_repetitions_do_not_count(self):
        self.assertEqual(cell(NA, OK, OK), OK)
        self.assertEqual(cell(NA, SLOW), SLOW)
        self.assertEqual(cell(NA, NA), NA)
        self.assertEqual(cc.grade_cell([]), NA)


class GradeRep(unittest.TestCase):
    def test_w12_slow_wake_is_over_its_budget(self):
        g, why, sev = cc.grade_rep("W12", W12_REPS[0], W12_BASE)
        self.assertEqual(g, SLOW)
        self.assertIsNone(sev)
        self.assertTrue(any(w.startswith("wake_on_edge_request 62635 ms vs C0 604 ms") for w in why), why)

    def test_w12_cell_from_its_repetitions(self):
        graded = [dict(zip(("grade", "why"), cc.grade_rep("W12", r, W12_BASE)[:2])) for r in W12_REPS]
        self.assertEqual([x["grade"] for x in graded], [SLOW, OK, OK])
        self.assertEqual(cc.grade_cell(graded), SLOW)

    def test_noise_floor_keeps_small_steps_ok(self):
        # 2.5× but only 60 ms over: under SLACK_MS, so not slower
        g, _, _ = cc.grade_rep("W12", {"status": "pass", "steps": {"wake_on_edge_request": 100}}, {"wake_on_edge_request": 40})
        self.assertEqual(g, OK)

    def test_no_baseline_grades_on_interruption_only(self):
        g, why, _ = cc.grade_rep("W12", W12_REPS[0], {})
        self.assertEqual(g, OK)
        self.assertEqual(why, [])

    def test_failed_repetition_is_broken(self):
        g, why, _ = cc.grade_rep("W12", {"status": "fail", "detail": "wake: 502"}, W12_BASE)
        self.assertEqual((g, why), (BROKE, ["wake: 502"]))


class LoadLabSummary(unittest.TestCase):
    """The engine's summary: the grade must agree with the reasons it prints beside it."""

    def test_w12_summary_grades_slower_with_its_reason(self):
        import loadlab_engine as le
        with tempfile.TemporaryDirectory() as d:
            old = le.ROOT
            le.ROOT = d
            try:
                run = le.Run({"target": "twin", "label": "t", "workflows": ["W1", "W12"], "checks": [],
                              "load": [], "reps": 3, "duration_s": 60, "warmup_s": 0}, "ll-test-w12")
                run.ep_reps = {"W12": [dict(r) for r in W12_REPS],
                               "W1": [{"status": "pass", "steps": {"start": 300}}] * 3}
                s = run._summary(cc, {"W12": W12_BASE, "W1": {"start": 290.0}}, {}, {}, {"leaked": 0}, None)
            finally:
                le.ROOT = old
                for fh in (run.rd._series, run.rd._events):
                    fh.close()
        self.assertEqual(s["grades"]["W12"], SLOW)
        self.assertEqual(s["rep_grades"]["W12"], [SLOW, OK, OK])
        self.assertTrue(any("wake_on_edge_request" in w for w in s["why"]["W12"]))
        self.assertEqual(s["grades"]["W1"], OK)
        self.assertNotIn("W1", s["why"])
        # a ✓ never carries an over-budget reason
        for row, g in s["grades"].items():
            if g == OK:
                self.assertFalse(any(" vs C0 " in w for w in s["why"].get(row, [])), (row, s["why"].get(row)))


if __name__ == "__main__":
    unittest.main()

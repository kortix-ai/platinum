"""Offline oracles for db.zombie_evidence_candidate's verdict on bun test's summary."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_db_zombie_evidence as z

# The lane's output for gate 7f1ab1233 (the suite after #4924: 5 tests), which the pinned "4 pass" failed.
LANE = """(pass) the long-lived db-wake LISTEN connection is outside the pool prefix the reaper owns [0.04ms]

 5 pass
 0 fail
 23 expect() calls
Ran 5 tests across 1 file. [233.00ms]
"""


class Verdict(unittest.TestCase):
    def test_the_lane_output_of_a_green_five_test_suite_passes(self):
        self.assertTrue(z.suite_passed(LANE, 0, 5))

    def test_a_missing_test_fails(self):
        self.assertFalse(z.suite_passed(LANE.replace(" 5 pass", " 4 pass"), 0, 5))

    def test_a_failure_fails(self):
        self.assertFalse(z.suite_passed(LANE.replace(" 0 fail", " 1 fail"), 1, 5))

    def test_no_assertions_fails(self):
        self.assertFalse(z.suite_passed(LANE.replace(" 23 expect() calls", " 0 expect() calls"), 0, 5))

    def test_a_nonzero_exit_fails(self):
        self.assertFalse(z.suite_passed(LANE, 1, 5))

    def test_tests_are_counted_from_the_file(self):
        self.assertEqual(z.tests_in("test('a', () => {})\n  test('b', () => {})\nit('c', () => {})\n// test( not this\n"), 3)

    def test_the_candidate_suite_in_this_tree_is_counted(self):
        src = Path(__file__).resolve().parents[2] / "apps/api/src/db/zombieBackends.test.ts"
        self.assertEqual(z.tests_in(src.read_text()), 5)


if __name__ == "__main__":
    unittest.main()

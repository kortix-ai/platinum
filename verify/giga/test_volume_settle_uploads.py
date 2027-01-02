"""volume.settle_uploads's verdict on a save: only a count between what it certainly stored and its blocks is settled."""
import unittest

from checks_volume_settle_uploads import MIB, NEW, judge

WHOLE = 20 * MIB


class Judge(unittest.TestCase):
    def test_a_settled_save_counts_at_least_its_new_bytes(self):
        self.assertEqual(judge((5 * MIB, 0), (5 * MIB + NEW + 30_000, 0), WHOLE), "settled")
        self.assertEqual(judge((0, 7), (NEW, 7), WHOLE), "settled")

    def test_a_negative_zero_or_too_small_growth_is_not_success(self):
        for grew in (-3 * MIB, 0, 12_000, NEW - 1):
            self.assertEqual(judge((4 * MIB, 0), (4 * MIB + grew, 0), WHOLE), "low")

    def test_a_sweep_between_the_reads_proves_nothing(self):
        for stored in (0, 2 * MIB, 5 * MIB, 30 * MIB):
            self.assertEqual(judge((4 * MIB, 0), (stored, 2 * MIB), WHOLE), "swept")

    def test_an_unsettled_save_stays_whole(self):
        self.assertEqual(judge((0, 0), (WHOLE, 0), WHOLE), "whole")
        self.assertEqual(judge((0, 0), (WHOLE // 4, 0), WHOLE), "whole")


if __name__ == "__main__":
    unittest.main()

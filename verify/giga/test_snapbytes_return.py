"""Local oracle tests for checks_snapbytes.freed_memory_verdict; they do not replace the live check."""
import unittest

import checks_snapbytes as c
from core import REGISTRY


class FreedMemoryVerdict(unittest.TestCase):
    def test_registered_as_heavy_correctness(self):
        self.assertEqual(REGISTRY["snapshot.freed_memory_returns_to_host"].kind, "correctness")
        self.assertEqual(REGISTRY["snapshot.freed_memory_returns_to_host"].cost, "heavy")

    def test_returned_memory_passes(self):
        self.assertIsNone(c.freed_memory_verdict(480, 610, 2048))

    def test_kept_memory_fails_with_the_numbers(self):
        why = c.freed_memory_verdict(480, 2540, 2048)
        self.assertIn("2060 MiB", why)
        self.assertIn("480 -> 2540", why)

    def test_a_missing_sample_fails(self):
        self.assertIn("null", c.freed_memory_verdict(None, 600, 2048))


if __name__ == "__main__":
    unittest.main()

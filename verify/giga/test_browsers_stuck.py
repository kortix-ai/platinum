"""Local tests for checks_browsers' stuck-browser and large-capture checks; they do not replace the live checks."""
import re
import unittest

import checks_browsers as c
from core import REGISTRY


class StuckAndLargeCapture(unittest.TestCase):
    def test_are_serial_heavy_correctness_checks(self):
        for name in ("browsers.recovers_when_stuck", "browsers.large_screenshot"):
            spec = REGISTRY[name]
            self.assertTrue(spec.serial, name)
            self.assertEqual((spec.kind, spec.cost), ("correctness", "heavy"), name)

    def test_the_page_is_exactly_as_tall_as_the_prod_capture(self):
        heights = [int(h) for h in re.findall(r"height:(\d+)px", c._tall_page())]
        self.assertEqual(sum(heights), c.SHOT_H)
        self.assertEqual((c.SHOT_W * c.SHOT_DPR, c.SHOT_H * c.SHOT_DPR), (2560, 62406))

    def test_outcomes(self):
        self.assertEqual(c._shot_outcome({"data": "iVBOR"}, False), "png")
        self.assertEqual(c._shot_outcome({"error": {"code": -32000}}, False), "error")
        self.assertEqual(c._shot_outcome(None, True), "closed")
        self.assertEqual(c._shot_outcome(None, False), "hang")


if __name__ == "__main__":
    unittest.main()

"""Local tests for checks_browsers_watch_starved; they do not replace the live check."""
import os
import unittest

import checks_browsers_watch_starved as c
from core import REGISTRY

IMAGE_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "image.ts")


class WatchStarvedCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.watch_holds_late_proxy", REGISTRY)
        self.assertTrue(REGISTRY["browsers.watch_holds_late_proxy"].serial)

    def test_the_held_line_is_the_watch_s(self):
        """The line the check greps for is the one the watch says (image.ts WATCH_SH)."""
        self.assertIn(c.HELD + " (cpu some", open(IMAGE_TS).read())

    def test_late_longer_than_six_asks(self):
        # Six 5 s asks with no answer (the old watch's restart) fit inside the late window, and the load outlasts it.
        self.assertGreater(c.LATE_S, 6 * 5)
        self.assertGreater(c.LOAD_S, c.LATE_S + 30)

    def test_threshold_is_the_watch_s(self):
        self.assertIn(f"const WATCH_HOLD_CPU_SOME = {c.STARVED_SOME};", open(IMAGE_TS).read())

    def test_verdict(self):
        self.assertIsNone(c.verdict("812", "812", 1, "Chrome/155.0"))
        self.assertIsNone(c.verdict("812", "812", 1, None))
        self.assertIn("restarted the late proxy", c.verdict("812", "990", 1, "Chrome/155.0"))
        self.assertIn("no line", c.verdict("812", "812", 0, "Chrome/155.0"))
        self.assertIn("does not answer", c.verdict("812", "812", 1, ""))
        self.assertIn("no CDP proxy", c.verdict("812", None, 1, None))


if __name__ == "__main__":
    unittest.main()

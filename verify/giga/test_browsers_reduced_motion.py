"""Local tests for checks_browsers_reduced_motion; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_reduced_motion as c
from core import REGISTRY

IMAGE_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "image.ts")
CONFIG_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "config.ts")
STILL = {"reduce": True, "running": 0}


class ReducedMotionCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.reduced_motion", REGISTRY)
        self.assertTrue(REGISTRY["browsers.reduced_motion"].serial)

    def test_env_and_override_are_the_apis(self):
        """The env line the check reads is image.ts's, and the override it sets is one the admin PATCH takes."""
        self.assertEqual(c.ENV, re.search(r"export const REDUCED_MOTION_ENV = '([^']+)'", open(IMAGE_TS).read()).group(1) + "=1")
        src = open(CONFIG_TS).read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn(f"'{c.GRANT}'", patch)

    def test_on(self):
        self.assertIsNone(c.verdict(True, STILL, STILL))
        self.assertIn("after Playwright's own emulateMedia", c.verdict(True, {"reduce": False, "running": 1}, STILL))
        self.assertIn("after Playwright's own emulateMedia", c.verdict(True, {"reduce": True, "running": 1}, STILL))
        self.assertIn("connection went", c.verdict(True, STILL, {"reduce": False, "running": 1}))
        self.assertIn("no reads on the second connection", c.verdict(True, STILL, None))
        self.assertIn("no reads", c.verdict(False, None, None))

    def test_off(self):
        self.assertIsNone(c.verdict(False, {"reduce": False, "running": 1}, None))
        self.assertIn("without reduced motion", c.verdict(False, STILL, STILL))
        # A page whose animation never ran proves nothing either way.
        self.assertIn("without reduced motion", c.verdict(False, {"reduce": False, "running": 0}, None))

    def test_the_page_moves_only_where_it_may(self):
        self.assertIn("prefers-reduced-motion%3A%20no-preference", c.PAGE)
        self.assertIn("infinite", c.PAGE)


if __name__ == "__main__":
    unittest.main()

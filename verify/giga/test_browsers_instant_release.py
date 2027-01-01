"""Local tests for checks_browsers_instant_release; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_instant_release as c
from core import REGISTRY
from giga import SERIAL_POOL_SAFE

CONFIG_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "config.ts")


class InstantReleaseCheck(unittest.TestCase):
    def test_registered_alone(self):
        """Serial and never pooled: the org-wide override changes every other check's DELETE answers."""
        self.assertIn("browsers.instant_release", REGISTRY)
        self.assertTrue(REGISTRY["browsers.instant_release"].serial)
        self.assertNotIn("browsers.instant_release", SERIAL_POOL_SAFE)

    def test_override_is_the_apis(self):
        src = open(CONFIG_TS).read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn("'browserInstantRelease'", patch)

    def test_verdict(self):
        self.assertIsNone(c.verdict(True, [{"status": "deleting"}, {"status": "deleting"}]))
        self.assertIsNone(c.verdict(False, [{"status": "deleted"}]))
        self.assertIn("not 'deleting'", c.verdict(True, [{"status": "deleting"}, {"status": "deleted"}]))
        self.assertIn("not 'deleted'", c.verdict(False, [{"status": "deleting"}]))
        self.assertEqual(c.verdict(True, []), "no DELETE answered")

    def test_p50(self):
        self.assertEqual(c.p50([30, 10, 20]), 20)
        self.assertIsNone(c.p50([]))


if __name__ == "__main__":
    unittest.main()

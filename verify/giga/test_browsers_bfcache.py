"""Local tests for checks_browsers_bfcache; they do not replace the live check."""
import os
import re
import subprocess
import unittest

import checks_browsers_bfcache as c
from core import REGISTRY

SRC = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src")
FIRST = {"url": c.FIRST, "ready": "complete", "webdriver": False}


class BfcacheCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.bfcache", REGISTRY)
        self.assertTrue(REGISTRY["browsers.bfcache"].serial)

    def test_switch_and_grant_are_the_apis(self):
        """The switch is image.ts's, and the grant is an override the admin PATCH takes."""
        image = open(os.path.join(SRC, "browsers", "image.ts")).read()
        self.assertIn(f"export const BFCACHE_OFF_SWITCH = '{c.SWITCH}';", image)
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", open(os.path.join(SRC, "config.ts")).read(), re.S).group(1)
        self.assertIn(f"'{c.GRANT}'", patch)

    def test_switch_verdicts(self):
        on, off = "main\n", f"{c.SWITCH}\nmain\n"
        self.assertIsNone(c.switch_verdict("on", True, on))
        self.assertIsNone(c.switch_verdict("off", False, off))
        self.assertIn("runs with", c.switch_verdict("on", True, off))
        self.assertIn("runs without", c.switch_verdict("off", False, on))
        for want in (True, False):
            self.assertIn("no Chromium", c.switch_verdict("x", want, ""))

    def test_back_verdicts(self):
        restored = {**FIRST, "mark": "kept", "nav": "navigate"}
        reloaded = {**FIRST, "mark": None, "nav": "back_forward"}
        self.assertIsNone(c.back_verdict("on", True, restored, 1))
        self.assertIsNone(c.back_verdict("off", False, reloaded, 0))
        self.assertIn("was not a restore", c.back_verdict("on", True, reloaded, 0))
        self.assertIn("was not a restore", c.back_verdict("on", True, restored, 0))
        self.assertIn("with the cache off", c.back_verdict("off", False, restored, 1))
        self.assertIn("read", c.back_verdict("on", True, {**restored, "url": c.SECOND}, 1))
        self.assertIn("webdriver", c.back_verdict("on", True, {**restored, "webdriver": True}, 1))
        self.assertIn("read None", c.back_verdict("on", True, None, 0))

    def test_guest_command_is_valid_sh(self):
        self.assertEqual(subprocess.run(["sh", "-n", "-c", c.GUEST]).returncode, 0)


if __name__ == "__main__":
    unittest.main()

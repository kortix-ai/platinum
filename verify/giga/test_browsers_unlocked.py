"""Local tests for checks_browsers_unlocked; they do not replace the live check."""
import os
import re
import subprocess
import unittest

import checks_browsers_unlocked as c
from core import REGISTRY

IMAGE_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "image.ts")
CONFIG_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "config.ts")
ON = "--disable-features=AcceptCHFrame,Translate,IsolateOrigins,site-per-process\n--disable-site-isolation-trials\nmain\n"
OFF = "--disable-features=AcceptCHFrame,Translate\nmain\n"


class UnlockedCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.unlocked", REGISTRY)
        self.assertTrue(REGISTRY["browsers.unlocked"].serial)

    def test_switches_and_override_are_the_apis(self):
        """The switches the check wants are image.ts's, and the override is one the admin PATCH takes."""
        src = open(IMAGE_TS).read()
        m = re.search(r"export const UNLOCKED_SWITCHES = \{ add: \['([^']+)'\], disableFeatures: \[([^\]]*)\] \}", src)
        self.assertEqual(m.group(1), c.SWITCH)
        self.assertEqual(tuple(re.findall(r"'([^']+)'", m.group(2))), c.FEATURES)
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", open(CONFIG_TS).read(), re.S).group(1)
        self.assertIn("'browserUnlocked'", patch)

    def test_verdicts(self):
        self.assertIsNone(c.verdict("full", True, ON))
        self.assertIsNone(c.verdict("restricted", False, OFF))
        self.assertIn("without site isolation off", c.verdict("full", True, OFF))
        self.assertIn("without site isolation off", c.verdict("full", True, "--disable-site-isolation-trials\nmain\n"))
        self.assertIn("must not have", c.verdict("restricted", False, ON))
        self.assertIn("must not have", c.verdict("restricted", False, "--disable-features=A,site-per-process\nmain\n"))
        for want in (True, False):
            self.assertIn("no Chromium", c.verdict("x", want, ""))

    def test_load_refusal(self):
        self.assertIsNone(c.load_refused(409, {"code": "browser_unlocked", "error": "x"}))
        self.assertIn("-> 200", c.load_refused(200, {"id": "bpf_1"}))
        self.assertIn("-> 409", c.load_refused(409, {"code": "browser_not_running"}))
        # The code is the API's (browsers/unlocked.ts BROWSER_UNLOCKED).
        unl = open(os.path.join(os.path.dirname(IMAGE_TS), "unlocked.ts")).read()
        self.assertIn("export const BROWSER_UNLOCKED = 'browser_unlocked';", unl)

    def test_guest_command_is_valid_sh(self):
        self.assertEqual(subprocess.run(["sh", "-n", "-c", c.GUEST]).returncode, 0)


if __name__ == "__main__":
    unittest.main()

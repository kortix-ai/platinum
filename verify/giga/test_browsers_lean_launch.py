"""Local tests for checks_browsers_lean_launch; they do not replace the live check."""
import os
import re
import subprocess
import unittest

import checks_browsers_lean_launch as c
from core import REGISTRY

IMAGE_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "image.ts")
CONFIG_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "config.ts")
BASE = ["AcceptCHFrame", "Translate"]


class LeanLaunchCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.lean_launch", REGISTRY)
        self.assertTrue(REGISTRY["browsers.lean_launch"].serial)

    def test_features_and_override_are_the_apis(self):
        """The features the check wants are image.ts's, and the override is one the admin PATCH takes."""
        m = re.search(r"export const LEAN_DISABLED_FEATURES = \[([^\]]*)\]", open(IMAGE_TS).read())
        self.assertEqual(tuple(re.findall(r"'([^']+)'", m.group(1))), c.FEATURES)
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", open(CONFIG_TS).read(), re.S).group(1)
        self.assertIn("'browserLeanLaunch'", patch)

    def test_on(self):
        self.assertIsNone(c.verdict(True, BASE + list(c.FEATURES), 0, 0, "pt lean"))
        self.assertIn("lacks WebUIOmniboxAimPopup", c.verdict(True, BASE + ["WebUIOmniboxPopup"], 0, 0, "pt lean"))
        self.assertIn("still runs", c.verdict(True, BASE + list(c.FEATURES), 1, 0, "pt lean"))
        self.assertIn("still runs", c.verdict(True, BASE + list(c.FEATURES), 0, 2, "pt lean"))
        self.assertIn("did not load", c.verdict(True, BASE + list(c.FEATURES), 0, 0, None))
        self.assertIn("Media Router", c.verdict(True, BASE + list(c.FEATURES) + ["MediaRouter"], 0, 0, "pt lean"))

    def test_off(self):
        self.assertIsNone(c.verdict(False, BASE, 1, 2, "pt lean"))
        self.assertIn("has its features off", c.verdict(False, BASE + ["WebUIOmniboxPopup"], 1, 2, "pt lean"))
        self.assertIn("cannot tell", c.verdict(False, BASE, 0, 0, "pt lean"))

    def test_a_guest_that_said_nothing_proves_nothing(self):
        for on in (True, False):
            self.assertIn("did not say", c.verdict(on, None, 0, 0, "pt lean"))
            self.assertIn("did not say", c.verdict(on, BASE, None, 0, "pt lean"))

    def test_parse_reads_the_guest_lines(self):
        out = "main\n--disable-features=A,WebUIOmniboxPopup,WebUIOmniboxAimPopup\nwebui 0\npopup 0\n"
        self.assertEqual(c.parse(out), (["A", "WebUIOmniboxPopup", "WebUIOmniboxAimPopup"], 0, 0))
        self.assertEqual(c.parse("webui 1\npopup 2\n"), (None, 1, 2))

    def test_guest_command_is_valid_sh(self):
        self.assertEqual(subprocess.run(["sh", "-n", "-c", c.GUEST]).returncode, 0)
        import tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
            f.write(c.GUEST.split("'")[1])
        try:
            self.assertEqual(subprocess.run(["node", "--check", f.name], capture_output=True).returncode, 0)
        finally:
            os.unlink(f.name)


if __name__ == "__main__":
    unittest.main()

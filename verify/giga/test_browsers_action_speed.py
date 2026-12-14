"""Local tests for checks_browsers_action_speed; they do not replace the live check."""
import base64
import os
import re
import unittest

import checks_browsers_action_speed as c
from core import REGISTRY

IMAGE_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "image.ts")
CONFIG_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "config.ts")

b64 = lambda s: base64.b64encode(s).decode()
FAST, SLOW = b64(b"\x89PNG fast"), b64(b"\x89PNG default, smaller")


class ActionSpeedCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.action_speed", REGISTRY)
        self.assertTrue(REGISTRY["browsers.action_speed"].serial)

    def test_env_and_override_are_the_apis(self):
        """The env line the check reads is image.ts's, and the override it sets is one the admin PATCH takes."""
        self.assertEqual(c.ENV, re.search(r"export const ACTION_SPEED_ENV = '([^']+)'", open(IMAGE_TS).read()).group(1) + "=1")
        src = open(CONFIG_TS).read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn("'browserActionSpeed'", patch)

    def test_on(self):
        self.assertIsNone(c.verdict(True, FAST, FAST, SLOW, 0))
        self.assertIn("not the fast one", c.verdict(True, SLOW, FAST, SLOW, 0))
        self.assertIn("different pixels", c.verdict(True, FAST, FAST, SLOW, 12))
        self.assertIn("different pixels", c.verdict(True, FAST, FAST, SLOW, -1))
        self.assertIn("different pixels", c.verdict(True, FAST, FAST, SLOW, None))

    def test_off(self):
        self.assertIsNone(c.verdict(False, SLOW, FAST, SLOW, 0))
        self.assertIn("not the default", c.verdict(False, FAST, FAST, SLOW, 0))

    def test_a_page_that_shows_no_difference_proves_nothing(self):
        for on in (True, False):
            self.assertIn("same bytes", c.verdict(on, SLOW, SLOW, SLOW, 0))
            self.assertIn("empty", c.verdict(on, "", FAST, SLOW, 0))


def told(*order):
    """contexts_order's result for contexts told in `order` ('' the main world), each running code in the page."""
    return {"told": [[n, n == "", 10 * i] for i, n in enumerate(order)], "runs": {"main": "pt contexts", c.WORLD: "pt contexts"}}


class ActionSpeedContextsCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.action_speed_contexts", REGISTRY)
        self.assertTrue(REGISTRY["browsers.action_speed_contexts"].serial)

    def test_on_the_named_world_comes_first(self):
        self.assertIsNone(c.contexts_verdict(True, told(c.WORLD, "")))
        self.assertIn("want ['giga_util', '']", c.contexts_verdict(True, told("", c.WORLD)))

    def test_off_the_main_world_comes_first(self):
        self.assertIsNone(c.contexts_verdict(False, told("", c.WORLD)))
        self.assertIn("without action speed", c.contexts_verdict(False, told(c.WORLD, "")))

    def test_each_context_once_and_usable(self):
        for on in (True, False):
            self.assertIn("told once each", c.contexts_verdict(on, told(c.WORLD)))
            self.assertIn("told once each", c.contexts_verdict(on, told(c.WORLD, "", c.WORLD)))
            bad = told(c.WORLD, "") if on else told("", c.WORLD)
            bad["runs"]["main"] = None
            self.assertIn("does not run code", c.contexts_verdict(on, bad))

    def test_the_busy_page_parses_and_names_its_heading(self):
        import urllib.parse
        html = urllib.parse.unquote(c.BUSY_PAGE.split(",", 1)[1])
        self.assertIn("<title>pt contexts</title>", html)
        self.assertIn("id=h", html)


if __name__ == "__main__":
    unittest.main()

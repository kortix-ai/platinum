"""Local tests for checks_browsers_live_origins; they do not replace the live checks."""
import unittest
from unittest.mock import Mock

import checks_browsers_live_origins as c
from core import REGISTRY


class LiveOriginsChecks(unittest.TestCase):
    def test_registered(self):
        for name, cost in (("browsers.live_origins_contract", "light"), ("browsers.live_allowed_origins", "heavy")):
            self.assertIn(name, REGISTRY)
            self.assertTrue(REGISTRY[name].serial)
            self.assertEqual(REGISTRY[name].cost, cost)

    def test_allowed_is_an_origin_and_other_is_off_it(self):
        self.assertNotIn("/", c.ALLOWED.split("://", 1)[1])
        self.assertFalse(c.OTHER.startswith(c.ALLOWED + "/"))

    def test_settle_returns_once_the_tab_is_there(self):
        agent = Mock()
        agent.call.side_effect = [{"result": {"value": "about:blank"}}, {"result": {"value": c.ALLOWED + "/"}}]
        self.assertEqual(c._settle(agent, "S", c.ALLOWED + "/", 5), c.ALLOWED + "/")
        self.assertEqual(agent.call.call_count, 2)


if __name__ == "__main__":
    unittest.main()

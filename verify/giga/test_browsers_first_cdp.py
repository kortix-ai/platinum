"""Local tests for checks_browsers_first_cdp; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_first_cdp as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
HEADROOM_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "restore_cpu_headroom.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SID = "sbx_01M9S543E7MND097H66KR2VRPR"
GOOD = (f"2026/12/14 01:51:50 [perf] {SID} restore-cpu-headroom +2 cpus window=1290ms end=prefault-done restored=yes "
        "cap=\"200000 100000\" boosted=\"400000 100000\" throttled_periods=0 throttled_ms=0")


class FirstCdpCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.first_cdp_open", REGISTRY)
        self.assertTrue(REGISTRY["browsers.first_cdp_open"].serial)

    def test_override_is_the_apis(self):
        """The override the check sets is one the admin PATCH takes."""
        with open(CONFIG_TS) as f:
            patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", f.read(), re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)

    def test_line_is_the_agents(self):
        """The regex reads the line restore_cpu_headroom.go writes, field for field."""
        with open(HEADROOM_GO) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("\[perf\] %s (restore-cpu-headroom [^"]*)"', src).group(1)
        self.assertEqual(fmt, "restore-cpu-headroom +%d cpus window=%dms end=%s restored=%s cap=%q boosted=%q "
                              "throttled_periods=%d throttled_ms=%d")
        self.assertEqual(c.parse_line(GOOD, SID), (2, 1290, "prefault-done", "yes", 0))
        self.assertIsNone(c.parse_line(GOOD, "sbx_other"))
        self.assertIsNone(c.parse_line("", SID))

    def test_line_verdict(self):
        self.assertIsNone(c.line_verdict((2, 1290, "prefault-done", "yes", 0)))
        self.assertIsNone(c.line_verdict((2, 1290, "prefault-done", "yes", c.THROTTLED_MAX)))
        self.assertIn("no restore-cpu-headroom line", c.line_verdict(None))
        self.assertIn("throttled in 13", c.line_verdict((2, 1283, "prefault-done", "yes", 13)))
        self.assertIn("ended by max", c.line_verdict((2, 30000, "max", "yes", 0)))
        self.assertIn("put back: changed-meanwhile", c.line_verdict((2, 900, "prefault-done", "changed-meanwhile", 0)))

    def test_gap_verdict(self):
        # A first connection held for seconds (illustrative values, over the 1500 ms liveness bound).
        self.assertIn("at the median", c.gap_verdict([1975, 1944, 2030], [20, 19, 18]))
        # The 2dfd6ae97 release gate's lane opens (headroom on, its throttle line passed): within the liveness bound.
        self.assertIsNone(c.gap_verdict([1098, 976, 941], [115, 116, 103]))
        self.assertIsNone(c.gap_verdict([250, 300, 280], [40, 35, 50]))
        self.assertIsNone(c.gap_verdict([c.GAP_MAX_MS + 20, 900, 100], [20, 20, 20]))


if __name__ == "__main__":
    unittest.main()

"""Local tests for checks_sandbox_exec_priority; they do not replace the live check."""
import os
import re
import unittest

import checks_sandbox_exec_priority as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "exec_priority.go")
SNAPSHOT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SID = "sbx_01M9TZ0000000000000000AAAA"
GOOD = f"2026/12/14 19:04:42 [perf] {SID} exec-priority weight=100->1000 held=96ms end=answered restored=yes"
RESTORE = (f"2026/12/14 19:04:41 [perf] {SID} restoreClone TOTAL=183ms ch=45ms clone=2ms warm=4ms(hot) jail=0ms tapup=2ms "
           "cfg=0ms hot=0ms launch=35ms resume=31ms ready=0ms reseed=22ms reconf=1ms identity_wait=0ms attach=5ms net=64ms")


class ExecPriorityCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("sandbox.first_exec_priority", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.first_exec_priority"].serial)

    def test_override_is_the_apis(self):
        """The override the check sets is one the admin PATCH takes."""
        with open(CONFIG_TS) as f:
            patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", f.read(), re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)

    def test_line_is_the_agents(self):
        """The regex reads the line exec_priority.go writes, and the factor and ceiling are the agent's."""
        with open(AGENT_GO) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("\[perf\] %s (exec-priority [^"]*)"', src).group(1)
        self.assertEqual(fmt, "exec-priority weight=%d->%d held=%dms end=%s restored=%s")
        self.assertEqual(int(re.search(r"execPriorityFactor = (\d+)", src).group(1)), c.FACTOR)
        self.assertEqual(int(re.search(r"cgroupWeightMax = (\d+)", src).group(1)), c.WEIGHT_MAX)
        with open(SNAPSHOT_GO) as f:
            self.assertIn('log.Printf("[perf] %s restoreClone TOTAL=%dms ', f.read())
        self.assertEqual(c.parse_host(RESTORE + "\n" + GOOD, SID), (True, [(100, 1000, 96, "answered", "yes")]))
        self.assertEqual(c.parse_host(GOOD, "sbx_other"), (False, []))
        self.assertEqual(c.parse_host("", SID), (False, []))

    def test_boost_verdict(self):
        self.assertIsNone(c.boost_verdict([(100, 1000, 96, "answered", "yes")]))
        self.assertIsNone(c.boost_verdict([(2000, 10000, 5, "window", "yes")]))
        self.assertIn("no exec-priority line", c.boost_verdict([]))
        self.assertIn("100->500", c.boost_verdict([(100, 500, 9, "answered", "yes")]))
        self.assertIn("changed-meanwhile", c.boost_verdict([(100, 1000, 9, "answered", "changed-meanwhile")]))
        self.assertIn("resize", c.boost_verdict([(100, 1000, 9, "resize", "yes")]))


if __name__ == "__main__":
    unittest.main()

"""Local tests for sandbox.l2_bind_group_commit (checks_l2_bind_group); they do not replace the live check."""
import os
import re
import unittest

import checks_l2_bind_group as c
from core import REGISTRY
from giga import SERIAL_CHAIN_OF

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "l2_bind_group.go")
L2ISO_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "l2iso.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class L2BindGroupCheck(unittest.TestCase):
    def test_registered_serial_on_the_platform_chain(self):
        self.assertIn("sandbox.l2_bind_group_commit", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.l2_bind_group_commit"].serial)
        self.assertEqual(SERIAL_CHAIN_OF.get("sandbox.l2_bind_group_commit"), "platform")

    def test_flag_is_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'boolean', default: false", f.read())

    def test_lines_are_the_agents(self):
        """The round line and the failure lines the check reads are the ones the agent writes."""
        with open(AGENT_GO) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("(\[perf\] l2iso bind-round [^"]*)"', src).group(1)
        m = c.ROUND_LINE.search(fmt.replace("%d", "7", 1).replace("%d", "12", 1))
        self.assertEqual(m.groups(), ("7", "12"))
        self.assertIn(c.BAD_LINES[0], src)
        self.assertIn(c.ON_LINE.replace("= true", "= %v"), src)
        with open(L2ISO_GO) as f:
            l2 = f.read()
        for bad in c.BAD_LINES[1:]:
            self.assertIn(bad, l2)


if __name__ == "__main__":
    unittest.main()

"""Local tests for sandbox.restore_attach_fast (checks_restore_attach); they do not replace the live check."""
import os
import re
import unittest

import checks_restore_attach as c
from core import REGISTRY
from giga import SERIAL_CHAIN_OF

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "restore_attach_fast.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class RestoreAttachCheck(unittest.TestCase):
    def test_registered_serial_on_the_platform_chain(self):
        """It sets a platform-wide flag, so it runs alone, on the platform chain."""
        self.assertIn("sandbox.restore_attach_fast", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.restore_attach_fast"].serial)
        self.assertEqual(SERIAL_CHAIN_OF.get("sandbox.restore_attach_fast"), "platform")

    def test_flag_is_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'boolean', default: false", f.read())

    def test_line_is_the_agents(self):
        """The regex reads the line restore_attach_fast.go writes, rendered with its own format string."""
        with open(AGENT_GO) as f:
            fmt = re.search(r'fmt\.Sprintf\("(\[perf\] %s attach-steps [^"]*)"', f.read()).group(1)
        line = fmt.replace("%s", "sbx_01ABC", 1).replace("%d", "0", 1).replace("%d", "3", 1).replace("%d", "12", 1) \
            .replace("%d", "1", 1).replace("%d", "40", 1).replace("%s", "native", 1).replace("%v", "true", 1)
        m = c.ATTACH_LINE.search(line)
        self.assertIsNotNone(m, line)
        self.assertEqual(m.groups(), ("sbx_01ABC", "0", "3", "12", "1", "40", "native", "true"))
        self.assertIsNone(c.ATTACH_LINE.search("[perf] sbx_x attach-steps egress=0ms"))


if __name__ == "__main__":
    unittest.main()

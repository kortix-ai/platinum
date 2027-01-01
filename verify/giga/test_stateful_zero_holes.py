"""Local tests for template.stateful_zero_holes (checks_stateful_template); they do not replace the live check."""
import os
import re
import unittest

import checks_stateful_template as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "template_zero_holes.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
SEED_BAKER_TS = os.path.join(ROOT, "apps", "api", "src", "seedBaker.ts")


class ZeroHolesCheck(unittest.TestCase):
    def test_registered_serial(self):
        """It sets an org override, so it runs alone."""
        self.assertIn("template.stateful_zero_holes", REGISTRY)
        self.assertTrue(REGISTRY["template.stateful_zero_holes"].serial)

    def test_override_is_the_apis(self):
        """The override the check sets is one the admin PATCH takes, and the payload field is the agent's."""
        with open(CONFIG_TS) as f:
            patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", f.read(), re.S).group(1)
        self.assertIn("'templateZeroHoles'", patch)
        with open(SEED_BAKER_TS) as f:
            self.assertIn("zeroHoles: true", f.read())

    def test_line_is_the_agents(self):
        """The regex reads the line template_zero_holes.go writes, rendered with its own format string."""
        with open(AGENT_GO) as f:
            fmt = re.search(r'log\.Printf\("\[perf\] (template-zero-holes [^"]*)"', f.read()).group(1)
        self.assertEqual(fmt, "template-zero-holes %s punched=%d of data=%d pages (%s) runs=%d min_run=%d took=%dms%s")
        line = "[perf] " + (fmt.replace("%s", "{}", 1).replace("%d", "{}", 2).replace("%s", "{}", 1)
                            .replace("%d", "{}", 3).replace("%s", "{}", 1)).format(
            "stateful-tpl_x", 44575, 110080, "174 of 430 MiB", 376, 16, 212, "")
        m = c.ZH_LINE.search(line)
        self.assertIsNotNone(m, line)
        self.assertEqual((m.group(1), int(m.group(2)), int(m.group(3))), ("stateful-tpl_x", 44575, 110080))
        self.assertIsNone(c.ZH_LINE.search("[host-agent] template-zero-holes stateful-tpl_x: no such file; the image keeps its zero pages"))

    def test_entrypoint_keeps_the_warm_marker(self):
        """The builder still writes the warm marker _marker reads, after the RAM it leaves for the probe."""
        self.assertTrue(c.ZH_ENTRYPOINT.startswith(f"sleep {c.WARM_AFTER_S}; head -c {c.ZH_MIB << 20} /dev/urandom"))
        self.assertTrue(c.ZH_ENTRYPOINT.endswith(c.ENTRYPOINT.split("; ", 1)[1]))
        self.assertIn("/dev/shm/zh-zero", c.ZH_ENTRYPOINT)
        for k in ("sum=", "want=", "zero=", "size="):
            self.assertIn(k, c.ZH_PROBE)


if __name__ == "__main__":
    unittest.main()

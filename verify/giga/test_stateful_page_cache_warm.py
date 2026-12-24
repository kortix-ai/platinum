"""Local tests for template.stateful_page_cache_warm (checks_stateful_template); they do not replace the live check."""
import os
import re
import unittest

import checks_stateful_template as c
from core import REGISTRY
from giga import SERIAL_CHAIN_OF

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class PageCacheWarmCheck(unittest.TestCase):
    def test_registered_serial_on_the_platform_chain(self):
        """It sets a platform-wide key, so it runs alone, on the platform chain."""
        self.assertIn("template.stateful_page_cache_warm", REGISTRY)
        self.assertTrue(REGISTRY["template.stateful_page_cache_warm"].serial)
        self.assertEqual(SERIAL_CHAIN_OF.get("template.stateful_page_cache_warm"), "platform")

    def test_key_is_the_apis(self):
        """The key the check sets is the control plane's, keyed by template id."""
        with open(CONFIG_TS) as f:
            src = f.read()
        self.assertIn(f"'{c.PCW_KEY}': {{ type: 'json'", src)
        self.assertRegex(src, r"tpl_\[A-Za-z0-9_-\]")

    def test_probe_line(self):
        self.assertEqual(c.PCW_LINE.search("noise\nPCW 0 256\n").groups(), ("0", "256"))
        self.assertIsNone(c.PCW_LINE.search("PCW  256"))
        self.assertIn("warm.bin", c.PCW_WARM_CMD)
        self.assertNotIn("cold.bin", c.PCW_WARM_CMD)
        # KB from disk (pgpgin), not major faults: cat's read(2) misses are never faults (gate fd206ed8e saw 0).
        self.assertIn("/^pgpgin /", c.PCW_PROBE)
        self.assertNotIn("pgmajfault", c.PCW_PROBE)
        self.assertGreater(c.PCW_COLD_MIN_KB, c.PCW_WARM_MAX_KB)
        self.assertLessEqual(c.PCW_COLD_MIN_KB, c.PCW_FILE_MB * 1024)


if __name__ == "__main__":
    unittest.main()

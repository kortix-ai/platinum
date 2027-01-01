"""Local tests for checks_browsers_proxy_saver; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_proxy_saver as c
from core import REGISTRY

PROXY_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "proxy.ts")
AD_HOSTS_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "adHosts.ts")


class ProxySaverCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.proxy_saver", REGISTRY)
        self.assertTrue(REGISTRY["browsers.proxy_saver"].serial)

    def test_switches_are_the_apis(self):
        """The check's copy of the switches is proxy.ts's: a change there fails here, not on the lane."""
        src = open(PROXY_TS).read()
        block = re.search(r"export const SAVER_SWITCHES: readonly string\[\] = \[(.*?)\];", src, re.S).group(1)
        self.assertEqual(tuple(re.findall(r"'([^']+)'", block)), c.SAVER_SWITCHES)
        self.assertNotIn("SAVER_DISABLED_FEATURES", src)

    def test_ad_host_and_mark_are_the_apis(self):
        """The host the check fetches is on adHosts.ts's list, and the marker is the one the API writes."""
        src = open(AD_HOSTS_TS).read()
        block = re.search(r"export const AD_HOSTS: readonly string\[\] = \[(.*?)\];", src, re.S).group(1)
        self.assertIn(c.AD_HOST, re.findall(r"'([^']+)'", block))
        self.assertEqual(re.search(r"export const AD_HOSTS_MARK = '([^']+)'", src).group(1), c.ADS_MARK)

    def test_fetch_probe_quotes_its_url(self):
        self.assertEqual(c.FETCH % repr("https://a.example/x"),
                         "fetch('https://a.example/x', {mode: 'no-cors', cache: 'no-store'}).then(() => 'loaded', () => 'blocked')")

    def test_last_disable_features_is_the_one_chromium_keeps(self):
        argv = ["/usr/bin/chromium", "--disable-features=A,B", "about:blank", "--disable-quic", "--disable-features=A,C"]
        self.assertEqual(c._last_disable_features(argv), ["A", "C"])
        self.assertEqual(c._last_disable_features(["/usr/bin/chromium"]), [])


if __name__ == "__main__":
    unittest.main()

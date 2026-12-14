"""Local tests: browsers.block_ads never runs beside browsers.proxy_saver's change of the org's saver switches (the
release gates on e82987d83 and a98e60abd failed block_ads that way, 2026-12-14). They do not replace the live checks."""
import contextlib
import threading
import unittest
from unittest.mock import patch

import checks_browsers_block_ads as ba
import checks_browsers_proxy_saver as ps
from core import Fail


def _null(*a, **k):
    return contextlib.nullcontext()


class OrgSwitchesLock(unittest.TestCase):
    def test_both_checks_share_one_lock(self):
        self.assertIs(ba.ORG_BROWSER_SWITCHES, ps.ORG_BROWSER_SWITCHES)

    def test_block_ads_waits_while_the_saver_switches_are_changed(self):
        created = threading.Event()

        def create(ctx, on):
            created.set()
            raise Fail("stop after the first create")
        with patch.object(ba, "browsers_on", _null), patch.object(ba, "failure_metric", _null), \
                patch.object(ba, "_create", create):
            ps.ORG_BROWSER_SWITCHES.acquire()
            try:
                t = threading.Thread(target=lambda: self.assertRaises(Fail, ba.browsers_block_ads, object()))
                t.start()
                self.assertFalse(created.wait(0.3), "block_ads created a browser while the org's switches were held")
            finally:
                ps.ORG_BROWSER_SWITCHES.release()
            self.assertTrue(created.wait(5), "block_ads did not run once the lock was released")
            t.join(5)

    def test_proxy_saver_releases_the_lock_when_putting_the_switches_back_fails(self):
        calls = []

        def patch_org(ctx, admin, org, body):
            calls.append(body)
            if "set" in body and body["set"].get("proxySaver") is True:
                return {"old": {}}
            raise Fail("PATCH back failed")
        with patch.object(ps, "browsers_on", _null), patch.object(ps, "failure_metric", _null), \
                patch.object(ps, "_operator_key", return_value="adm"), patch.object(ps, "_me", return_value={"orgId": "o"}), \
                patch.object(ps, "_saver_on", return_value=True), patch.object(ps, "_feature", return_value=True), \
                patch.object(ps, "_patch", side_effect=patch_org), patch.object(ps, "_browser", return_value={"ok": True}):
            with self.assertRaises(Fail):
                ps.browsers_proxy_saver(type("C", (), {"metric": lambda *a: None, "note": lambda *a: None})())
        self.assertTrue(ps.ORG_BROWSER_SWITCHES.acquire(timeout=1), "the lock was left held")
        ps.ORG_BROWSER_SWITCHES.release()
        self.assertEqual(calls[-1], {"unset": ["proxySaver", "proxySaverAds"]})


if __name__ == "__main__":
    unittest.main()

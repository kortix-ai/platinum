"""Local tests: a page's internet fetch is never judged beside network.fair_share_concurrent_downloads' deliberate
flood of the link (the release gates on e82987d83 and a98e60abd failed browsers.block_ads that way, 2026-12-14).
They do not replace the live checks."""
import threading
import unittest
from unittest.mock import patch

import checks_browsers_block_ads as ba
import checks_network as net
import gutil as g


class EgressLoadLock(unittest.TestCase):
    def test_the_flood_holds_the_lock_while_its_guests_download(self):
        held = []

        def download(ctx, sid, url):
            held.append(g.EGRESS_LOAD_LOCK.locked())
            return 100.0

        class Ctx:
            def create(self):
                return ("sbx_x", None)

            def metric(self, *a):
                pass
        with patch.object(net, "_timed_download", download):
            net.fair_share_concurrent_downloads(Ctx())
        self.assertTrue(held and all(held), f"downloads ran without the lock: {held}")
        self.assertFalse(g.EGRESS_LOAD_LOCK.locked())

    def test_block_ads_fetches_only_once_the_flood_is_over(self):
        fetched = threading.Event()

        def fetches(url, urls):
            fetched.set()
            return {}

        class Ctx:
            def exec(self, sid, cmd, check_rc=True):
                return ("0", "", 0)
        with patch.object(ba, "_page_fetches", fetches):
            g.EGRESS_LOAD_LOCK.acquire()
            try:
                t = threading.Thread(target=ba._seen, args=(Ctx(), {"sandbox_id": "sbx_x", "cdp_url": "ws://x"}))
                t.start()
                self.assertFalse(fetched.wait(0.3), "block_ads fetched beside the flood")
            finally:
                g.EGRESS_LOAD_LOCK.release()
            self.assertTrue(fetched.wait(5), "block_ads did not fetch once the flood was over")
            t.join(5)


if __name__ == "__main__":
    unittest.main()

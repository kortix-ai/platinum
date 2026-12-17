"""Local oracle for checks_browsers_recover_perimeterx.browsers.recover_perimeterx's page: run as the check runs it in the
guest (node, loopback), it answers the first document load as PerimeterX's first-party integration answered a refused exit
on Dev (403 on the page's own URL, its press-and-hold element and its page config naming the app id, which
guest/captcha-agent.cjs blockFacts reads as px and classifyBlock calls perimeterx_block) and serves every later one; its
own script and a subresource load never count. Needs node; no network. It does not replace the live check."""
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import checks_browsers_recover_perimeterx as c


@unittest.skipUnless(shutil.which("node"), "needs node")
class PerimeterXChallengePage(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        js = c._SITE.replace("/tmp/giga-pxchl", os.path.join(self.dir, "giga-pxchl"))
        path = os.path.join(self.dir, "site.js")
        with open(path, "w") as f:
            f.write(js)
        self.proc = subprocess.Popen(["node", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(os.path.join(self.dir, "giga-pxchl.ready")):
                break
            time.sleep(0.05)

    def tearDown(self):
        self.proc.kill()
        self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)

    def _get(self, path, dest):
        req = urllib.request.Request(f"http://127.0.0.1:{c.PORT}{path}", headers={"sec-fetch-dest": dest})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, r.headers, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read().decode()

    def test_one_challenge_then_served(self):
        st, h, body = self._get("/", "document")
        self.assertEqual(st, 403)
        self.assertTrue(h.get("content-type", "").startswith("text/html"))
        # What blockFacts reads: the element, and the page config (an app id PX + 4-16 letters or digits, beside where its
        # client or captcha script comes from); no script from PerimeterX's hosts, so only the config can tell.
        self.assertIn('<div id="px-captcha"></div>', body)
        self.assertRegex(body, r"\b_pxAppId\s*=\s*['\"]PX[A-Za-z0-9]{4,16}['\"]")
        self.assertRegex(body, r"\b(_pxJsClientSrc|_pxHostUrl|pxCaptchaSrc)\s*=")
        self.assertIsNone(re.search(r"px-cloud\.net|px-cdn\.net|perimeterx\.net|pxchk\.net", body))
        # The captcha script the page adds is served (empty): the page's own load, not a document load.
        self.assertEqual(self._get("/giga7x1q/captcha/captcha.js?a=c&m=0", "script")[0], 200)
        self.assertEqual(self._get("/", "image")[0], 403)  # a subresource is not a load
        st, _, body = self._get("/", "document")
        self.assertEqual(st, 200)
        self.assertIn("<title>welcome</title>", body)
        with open(os.path.join(self.dir, "giga-pxchl.loads")) as f:
            self.assertEqual(f.read().split(), ["1", "2"])


if __name__ == "__main__":
    unittest.main()

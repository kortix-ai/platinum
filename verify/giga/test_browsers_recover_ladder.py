"""Local oracle for checks_browsers_recover_ladder.browsers.recover_ladder's page: run as the check runs it in the guest
(node, loopback), it refuses the first two document loads the way eBay's Akamai edge did (403, server AkamaiGHost,
"Something went wrong on our end", which guest/captcha-agent.cjs classifyBlock calls akamai_edge) and serves the third;
a subresource load never counts. Needs node; no network. It does not replace the live check."""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import checks_browsers_recover_ladder as c


@unittest.skipUnless(shutil.which("node"), "needs node")
class LadderPage(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        js = c._SITE.replace("/tmp/giga-ladder", os.path.join(self.dir, "giga-ladder"))
        path = os.path.join(self.dir, "site.js")
        with open(path, "w") as f:
            f.write(js)
        self.proc = subprocess.Popen(["node", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(os.path.join(self.dir, "giga-ladder.ready")):
                break
            time.sleep(0.05)

    def tearDown(self):
        self.proc.kill()
        self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)

    def _get(self, dest):
        req = urllib.request.Request(f"http://127.0.0.1:{c.PORT}/search?q=giga", headers={"sec-fetch-dest": dest})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, r.headers.get("server"), r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("server"), e.read().decode()

    def test_two_refusals_then_served(self):
        a = self._get("document")
        self.assertEqual((a[0], a[1]), (403, "AkamaiGHost"))
        self.assertIn("Something went wrong on our end", a[2])
        self.assertEqual(self._get("image")[0], 403)  # a subresource is not a load
        self.assertEqual(self._get("document")[0], 403)
        b = self._get("document")
        self.assertEqual(b[0], 200)
        self.assertIn("<title>welcome</title>", b[2])
        with open(os.path.join(self.dir, "giga-ladder.loads")) as f:
            self.assertEqual(f.read().split(), ["1", "2", "3"])


if __name__ == "__main__":
    unittest.main()

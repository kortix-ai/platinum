"""Local oracle for checks_browsers_recover_cloudflare.browsers.recover_cloudflare's page: run as the check runs it in the
guest (node, loopback), it refuses the first document load the way Glassdoor's Cloudflare edge refused some exits on Dev
(403, server cloudflare, no cf-mitigated, text/plain "Forbidden", which guest/captcha-agent.cjs classifyBlock calls
cloudflare_block with browserBlockCloudflare) and serves every later one; a subresource load never counts. Needs node; no
network. It does not replace the live check."""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import checks_browsers_recover_cloudflare as c


@unittest.skipUnless(shutil.which("node"), "needs node")
class CloudflareEdgePage(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        js = c._SITE.replace("/tmp/giga-cfedge", os.path.join(self.dir, "giga-cfedge"))
        path = os.path.join(self.dir, "site.js")
        with open(path, "w") as f:
            f.write(js)
        self.proc = subprocess.Popen(["node", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(os.path.join(self.dir, "giga-cfedge.ready")):
                break
            time.sleep(0.05)

    def tearDown(self):
        self.proc.kill()
        self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)

    def _get(self, dest):
        req = urllib.request.Request(f"http://127.0.0.1:{c.PORT}/", headers={"sec-fetch-dest": dest})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, r.headers, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read().decode()

    def test_one_refusal_then_served(self):
        st, h, body = self._get("document")
        self.assertEqual((st, h.get("server"), body), (403, "cloudflare", "Forbidden"))
        self.assertIsNone(h.get("cf-mitigated"))  # no challenge in it: Cloudflare's challenge pages always carry it
        self.assertTrue(h.get("content-type", "").startswith("text/plain"))
        self.assertEqual(self._get("image")[0], 403)  # a subresource is not a load
        st, _, body = self._get("document")
        self.assertEqual(st, 200)
        self.assertIn("<title>welcome</title>", body)
        with open(os.path.join(self.dir, "giga-cfedge.loads")) as f:
            self.assertEqual(f.read().split(), ["1", "2"])


if __name__ == "__main__":
    unittest.main()

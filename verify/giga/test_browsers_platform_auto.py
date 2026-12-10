"""Local oracle for checks_browsers_platform_auto.browsers.platform_auto's site: run as the check runs it in the guest
(node, loopback), /realty refuses a Linux desktop's user agent the way the Cloudflare rule did (403, "looks like an
automated program") and serves any other; /dd is DataDome's block whose frame's device check bans a Windows browser
(t=bv) and gives any other its CAPTCHA (t=fe). Needs node; no network. It does not replace the live check."""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import checks_browsers_platform_auto as c

LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"


@unittest.skipUnless(shutil.which("node"), "needs node")
class PlatformSite(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        js = c._SITE.replace("/tmp/giga-platform", os.path.join(self.dir, "giga-platform"))
        path = os.path.join(self.dir, "site.js")
        with open(path, "w") as f:
            f.write(js)
        self.proc = subprocess.Popen(["node", path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if os.path.exists(os.path.join(self.dir, "giga-platform.ready")):
                break
            time.sleep(0.05)

    def tearDown(self):
        self.proc.kill()
        self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)

    def get(self, path, ua=LINUX):
        req = urllib.request.Request(f"http://127.0.0.1:{c.PORT}{path}", headers={"User-Agent": ua})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, dict(r.headers), r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), e.read().decode()

    def test_realty_refuses_linux_only(self):
        status, headers, body = self.get("/realty", LINUX)
        self.assertEqual(status, 403)
        self.assertIn("looks like an automated program", body)
        self.assertIn("<title>Page blocked</title>", body)
        status, _, body = self.get("/realty", WINDOWS)
        self.assertEqual(status, 200)
        self.assertIn("<title>Homes</title>", body)

    def test_dd_block_names_its_captcha_host_and_frames_the_device_check(self):
        status, headers, body = self.get("/dd")
        self.assertEqual(status, 403)
        self.assertEqual(headers.get("x-datadome"), "protected")
        self.assertIn(f"'host':'localhost:{c.PORT}'", body)
        self.assertIn(f"http://localhost:{c.PORT}/interstitial/", body)

    def test_device_check_bans_windows_and_challenges_the_rest(self):
        _, _, body = self.get("/interstitial/?cid=b&w=1")
        self.assertIn('"bv"', body)
        self.assertIn("/captcha/?cid=x&t=", body)
        status, _, body = self.get("/captcha/?cid=x&t=bv")
        self.assertEqual(status, 403)
        status, _, body = self.get("/captcha/?cid=x&t=fe")
        self.assertEqual(status, 200)
        self.assertIn('class="slider"', body)


if __name__ == "__main__":
    unittest.main()

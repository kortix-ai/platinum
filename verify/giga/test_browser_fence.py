"""Local tests for checks_browser_fence's verdict; they do not replace the live check."""
import unittest

import checks_browser_fence as f

PROCS = ("proc chromium 1000\nproc chromium 1000\nproc node 1000\nproc sh 0\n"
         "home /var/lib/platinum-browser\nmem 290\nuserns 1\n")


def fenced():
    return {"listeners": [{"port": 3000, "loopback": False}, {"port": 9222, "loopback": True}],
            "connect": {"10.42.0.7:3000": "open", **{f"10.42.0.7:{p}": "refused" for p in f.IMAGE_PORTS}},
            "page": {"proxy": "refused", "proxy_guest_ip": "refused", "chromium": "refused", "image_api": "refused"}}


class Verdict(unittest.TestCase):
    def test_fenced_guest_passes(self):
        self.assertIsNone(f.fence_verdict(fenced(), f.parse_procs(PROCS)))

    def test_image_api_listening_fails(self):
        r = fenced()
        r["listeners"].append({"port": 10001, "loopback": False})
        self.assertIn("10001", f.fence_verdict(r, f.parse_procs(PROCS)))

    def test_page_reaching_cdp_fails(self):
        r = fenced()
        r["page"]["proxy"] = "open"
        self.assertIn("page in the browser", f.fence_verdict(r, f.parse_procs(PROCS)))

    def test_image_services_or_root_chromium_fail(self):
        self.assertIn("supervisord", f.fence_verdict(fenced(), f.parse_procs(PROCS + "proc supervisord 0\n")))
        self.assertIn("root", f.fence_verdict(fenced(), f.parse_procs(PROCS.replace("chromium 1000", "chromium 0", 1))))
        self.assertIn("HOME", f.fence_verdict(fenced(), f.parse_procs(PROCS.replace("/var/lib/platinum-browser", "/home/kernel"))))

    def test_other_port_keeps_token(self):
        self.assertEqual(f._other_port("wss://3000-abc.sbx.example/?t=x.y", 10001), "wss://10001-abc.sbx.example/?t=x.y")


if __name__ == "__main__":
    unittest.main()

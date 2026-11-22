"""Local tests for checks_browser_fence's verdict; they do not replace the live check."""
import unittest

import checks_browser_fence as f
import checks_browsers as c
from core import Fail

PROCS = ("proc chromium 1000\nproc chromium 1000\nproc node 1000\nproc sh 0\n"
         "home /var/lib/platinum-browser\nmem 290\nuserns 1\nca 0 0\n")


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

    def test_image_ca_left_fails(self):
        self.assertIn("CA", f.fence_verdict(fenced(), f.parse_procs(PROCS.replace("ca 0 0", "ca 1 3"))))

    def test_other_port_keeps_token(self):
        self.assertEqual(f._other_port("wss://3000-abc.sbx.example/?t=x.y", 10001), "wss://10001-abc.sbx.example/?t=x.y")


class Refusal(unittest.TestCase):
    def test_only_a_4xx_or_a_close_counts_as_refused(self):
        self.assertEqual(c.refusal(Fail("CDP upgrade refused: HTTP/1.1 401 Unauthorized")), "refused")
        self.assertEqual(c.refusal(Fail("CDP upgrade refused: ")), "closed")
        self.assertEqual(c.refusal(ConnectionResetError()), "closed")
        self.assertEqual(c.refusal(Fail("CDP socket closed before Browser.getVersion answered")), "reached")
        self.assertIsNone(c.refusal(Fail("CDP upgrade refused: HTTP/1.1 502 Bad Gateway")))
        self.assertIsNone(c.refusal(TimeoutError("timed out")))
        self.assertIsNone(c.refusal(OSError("[SSL: CERTIFICATE_VERIFY_FAILED]")))


class CurrentImage(unittest.TestCase):
    def test_a_browser_from_the_previous_image_waits_for_the_new_template_even_before_its_build_row(self):
        from unittest.mock import Mock, patch
        # The first create is served by the previous template and its build row does not exist yet;
        # the new template shows up ready later; the second create runs the current image.
        states = iter([{"steel-browser-a": "ready"}, {"steel-browser-a": "ready"},
                       {"steel-browser-a": "ready", "browser-b": "building"},
                       {"steel-browser-a": "ready", "browser-b": "ready"}, {"steel-browser-a": "ready", "browser-b": "ready"}])
        creates = iter([("brw_1", "sbx_1", "wss://x"), ("brw_2", "sbx_2", "wss://y")])
        ctx = Mock()
        ctx.exec.side_effect = lambda sid, cmd, **kw: ("0" if sid == "sbx_1" else "1", 0, "")
        with patch.object(c, "_template_states", side_effect=lambda _ctx: next(states)), \
             patch.object(c, "_create_running", side_effect=lambda _ctx: next(creates)), \
             patch.object(c.time, "sleep"):
            self.assertEqual(c._create_watched(ctx), ("brw_2", "sbx_2", "wss://y"))
        ctx.req.assert_any_call("DELETE", "/v1/browsers/brw_1", timeout=120)


if __name__ == "__main__":
    unittest.main()

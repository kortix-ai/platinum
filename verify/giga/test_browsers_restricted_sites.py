"""Local tests for how browsers.files, browsers.restricted_cdp and browsers.full_profile reach their sites;
they do not replace the live checks.

A restricted browser's Chromium may not open a connection to its guest's own loopback or addresses
(restrictedNetScript in apps/api/src/browsers/image.ts). The two restricted checks therefore serve their
site in the guest on all interfaces and reach it on the sandbox's public preview URL, as any site on the
web is; neither maps a name to 127.0.0.1. browsers.full_profile drives Chromium's own DevTools port, which
may not listen yet when the create answers, so its driver waits for it.
"""
import http.server
import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import checks_browsers as cb
import checks_browsers_full_profile as fp
import checks_browsers_restricted as cr
from core import Fail

NODE = shutil.which("node")
REFUSED = {"error": {"code": -32000, "message": 'refused: cdp_access "restricted" does not allow it'}}


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def serve_later(test, port, handler, delay=1.0):
    """A server that binds `port` only after `delay` s (the constructor already listens), like a port that is
    not up yet when its client starts."""
    servers = []

    def start():
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
        servers.append(srv)
        srv.serve_forever(poll_interval=0.1)
    later = threading.Timer(delay, start)
    later.daemon = True
    later.start()

    def stop():
        later.cancel()
        for srv in servers:
            srv.shutdown()
            srv.server_close()
    test.addCleanup(stop)


def preview(port):
    return f"https://{port}-sbx01test.eu-west.sbx.example.test"


class FakeCtx:
    """The API and the guest as the checks see them; the guest's curl through the preview answers `edge`."""

    def __init__(self, port, edge="200", policy='{"blocked": true, "devtools_json": false}'):
        self.port, self.edge, self.policy = port, edge, policy
        self.reqs, self.execs = [], []
        self.metric, self.time, self.adopt, self.reserve = Mock(), Mock(), Mock(), Mock()

    def req(self, method, path, body=None, **kw):
        self.reqs.append((method, path, body))
        if method == "POST" and path == "/v1/browsers":
            return 201, {"id": "brw_x", "sandbox_id": "sbx_x", "status": "running", "cdp_access": "restricted",
                         "cdp_url": "wss://cdp.example.test/x"}, 1
        if path.endswith("/expose"):
            return 200, {"url": preview(body["port"]) + "/?t=tok"}, 1
        if path.endswith("/resume"):
            return 200, {"cdp_url": "wss://cdp.example.test/y"}, 1
        return 200, {}, 1

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        self.execs.append(cmd)
        if "curl" in cmd:
            return self.edge, 0, 1
        if "policy.js" in cmd:
            return self.policy, 0, 1
        return "up", 0, 1


class Stop(Exception):
    pass


class FakeCdp:
    """A restricted CDP connection: page work answers, credential reads and local URLs are refused."""
    navigated = []
    stop_at = None

    def __init__(self, url, timeout=45):
        self.events, self.sock = [], Mock()

    def call(self, method, params=None, timeout=20, session=None, error=False):
        url = (params or {}).get("url", "")
        if method == self.stop_at:
            raise Stop(method)
        if method == "Target.createTarget":
            return {"targetId": "t1"} if url == "about:blank" else REFUSED
        if method == "Target.attachToTarget":
            return {"sessionId": "s1"}
        if method == "Page.navigate":
            if url.startswith("file:") or "127.0.0.1" in url:
                return REFUSED
            FakeCdp.navigated.append(url)
            return {"frameId": "f1"}
        if method in ("Network.getAllCookies", "Network.getCookies", "Storage.getCookies"):
            FakeCdp.navigated.append(("cookies", (params or {}).get("urls")))
            return REFUSED
        if method == "Runtime.evaluate":
            return {"result": {"value": json.dumps([2, ""])}}
        if method == "Page.captureScreenshot":
            return {"data": "x" * 200}
        return {}

    def close(self):
        pass


def no_hosts_mapping(test, ctx):
    test.assertFalse([c for c in ctx.execs if "/etc/hosts" in str(c)], "a check maps a name to the guest's loopback")


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


class PublicSite(unittest.TestCase):
    def test_exposes_the_port_publicly_and_answers_the_bare_origin(self):
        ctx = FakeCtx(18126)
        url = cb._public_site(ctx, "sbx_x", 18126)
        self.assertEqual(url, preview(18126))
        self.assertEqual(ctx.reqs, [("POST", "/v1/sandboxes/sbx_x/expose", {"port": 18126, "public": True})])
        # The guest asks the site through the preview, not on its loopback.
        self.assertIn(f"'{preview(18126)}/'", ctx.execs[0])
        self.assertNotIn("127.0.0.1", ctx.execs[0])

    def test_a_site_the_edge_does_not_reach_fails(self):
        with self.assertRaises(Fail) as e:
            cb._public_site(FakeCtx(18126, edge="502"), "sbx_x", 18126)
        self.assertIn("did not answer 200 through its public preview", str(e.exception))

    def test_a_refused_expose_fails(self):
        ctx = FakeCtx(18126)
        ctx.req = lambda *a, **kw: (403, {"error": "nope"}, 1)
        with self.assertRaises(Fail):
            cb._public_site(ctx, "sbx_x", 18126)

    @unittest.skipUnless(shutil.which("curl") and shutil.which("bash"), "no curl or bash")
    def test_the_guest_wait_returns_once_the_site_answers_and_gives_up_after_wait_s(self):
        """The wait loop as the guest runs it, against a site on this machine that comes up after a second."""
        port = free_port()

        class Ctx(FakeCtx):
            def req(self, method, path, body=None, **kw):
                return 200, {"url": f"http://127.0.0.1:{self.port}/?t=tok"}, 1

            def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
                p = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True, timeout=timeout_ms / 1000)
                return p.stdout, p.returncode, 1

        serve_later(self, port, Quiet)
        t0 = time.monotonic()
        self.assertEqual(cb._public_site(Ctx(port), "sbx_x", port, wait_s=20), f"http://127.0.0.1:{port}")
        self.assertLess(time.monotonic() - t0, 10)
        nobody = free_port()  # nothing listens there: the wait gives up after wait_s
        t0 = time.monotonic()
        with self.assertRaises(Fail):
            cb._public_site(Ctx(nobody), "sbx_x", nobody, wait_s=2)
        self.assertLess(time.monotonic() - t0, 10)


class RestrictedCdpSite(unittest.TestCase):
    def run_check(self, ctx):
        FakeCdp.navigated, FakeCdp.stop_at = [], None
        with patch.object(cr, "_Cdp", FakeCdp), patch.object(cr, "browsers_on") as on:
            on.return_value.__enter__ = lambda s: None
            on.return_value.__exit__ = lambda s, *a: False
            cr.browsers_restricted_cdp(ctx)

    def test_the_page_cookie_read_and_policy_probe_all_use_the_public_site(self):
        ctx = FakeCtx(cr.PORT)
        self.run_check(ctx)
        site = preview(cr.PORT) + "/"
        self.assertEqual([u for u in FakeCdp.navigated if isinstance(u, str)], [site, site])
        self.assertIn(("cookies", [site]), FakeCdp.navigated)
        self.assertTrue(any(c.endswith(f"policy.js {site}") for c in ctx.execs if isinstance(c, str)))
        self.assertIn(("POST", "/v1/sandboxes/sbx_x/expose", {"port": cr.PORT, "public": True}), ctx.reqs)
        no_hosts_mapping(self, ctx)

    def test_the_server_listens_on_every_interface_so_the_edge_reaches_it(self):
        self.assertIn(f"listen({cr.PORT}, '0.0.0.0'", cr._SERVER)


class FilesSite(unittest.TestCase):
    def test_the_page_with_the_download_is_the_public_site(self):
        ctx = FakeCtx(cb.FILES_PORT)
        FakeCdp.navigated, FakeCdp.stop_at = [], "Runtime.evaluate"
        with patch.object(cb, "_Cdp", FakeCdp), self.assertRaises(Stop):
            cb._files(ctx)  # stops at the click on the download link
        self.assertEqual(FakeCdp.navigated, [preview(cb.FILES_PORT) + "/"])
        self.assertIn(("POST", f"/v1/sandboxes/sbx_x/expose", {"port": cb.FILES_PORT, "public": True}), ctx.reqs)
        self.assertEqual(ctx.reqs[-1][:2], ("DELETE", "/v1/browsers/brw_x"))
        no_hosts_mapping(self, ctx)

    def test_the_server_listens_on_every_interface_so_the_edge_reaches_it(self):
        self.assertIn(f"listen({cb.FILES_PORT}, '0.0.0.0'", cb._FILES_SERVER)


@unittest.skipUnless(NODE, "no node")
class FullProfileDriver(unittest.TestCase):
    def test_the_driver_waits_for_a_devtools_port_that_is_not_listening_yet(self):
        """Chromium's port comes up a second after the driver starts (a create answers before it listens):
        the driver must ask it, not fail at once with ECONNREFUSED."""
        port = free_port()
        hits = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                body = json.dumps({"webSocketDebuggerUrl": "ws://127.0.0.1:1/devtools/browser/x"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        serve_later(self, port, H)
        src = fp._DRIVER.replace("127.0.0.1:9222", f"127.0.0.1:{port}")
        self.assertNotEqual(src, fp._DRIVER)
        p = subprocess.run([NODE, "-e", src, "set", fp.ORIGIN], capture_output=True, text=True, timeout=45)
        self.assertEqual(hits, ["/json/version"], f"the driver never asked the port: {p.stdout[-200:]}")
        # Its WebSocket goes nowhere here: it fails with its own error, as JSON, exit 1.
        self.assertEqual(p.returncode, 1)
        self.assertIn("error", json.loads(p.stdout.strip().splitlines()[-1]))

    def test_a_failed_driver_reports_its_own_error_not_the_script(self):
        ctx = Mock()
        ctx.exec.return_value = ('{"error": "TypeError: fetch failed (Error: connect ECONNREFUSED 127.0.0.1:9222)"}', 1, 1)
        with self.assertRaises(Fail) as e:
            fp._drive(ctx, "sbx_x", "set")
        self.assertIn("ECONNREFUSED", str(e.exception))
        self.assertNotIn("indexedDB", str(e.exception))
        self.assertEqual(ctx.exec.call_args.kwargs.get("check_rc"), False)

    def test_a_stored_answer_passes(self):
        ctx = Mock()
        ctx.exec.return_value = ('"stored"\n', 0, 1)
        self.assertEqual(fp._drive(ctx, "sbx_x", "set"), "stored")


if __name__ == "__main__":
    unittest.main()


class PublicSiteHairpin(unittest.TestCase):
    """_public_site: a guest without a route to its own preview is the target's limit (Skip) when the
    runner reaches the URL, and a Fail when nobody does."""

    def _ctx(self):
        class Ctx:
            def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
                return ("000\n", "", 0)
        return Ctx()

    def test_skip_when_only_the_guest_cannot_reach(self):
        import checks_browsers as cb
        from core import Skip
        with patch.object(cb, "_expose", return_value={"url": "https://x.preview.test/"}), \
             patch.object(cb, "_runner_gets_200", return_value=True):
            with self.assertRaises(Skip):
                cb._public_site(self._ctx(), "sbx_1", 18126, wait_s=1)

    def test_fail_when_nobody_reaches(self):
        import checks_browsers as cb
        from core import Fail
        with patch.object(cb, "_expose", return_value={"url": "https://x.preview.test/"}), \
             patch.object(cb, "_runner_gets_200", return_value=False):
            with self.assertRaises(Fail):
                cb._public_site(self._ctx(), "sbx_1", 18126, wait_s=1)

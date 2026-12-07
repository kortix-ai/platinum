"""Local tests for how browsers.files, browsers.restricted_cdp and browsers.full_profile reach their sites;
they do not replace the live checks.

A restricted browser's Chromium may not open a connection to its guest's own loopback or addresses
(restrictedNetScript in apps/api/src/browsers/image.ts), and the sandbox API refuses every key's expose of a
browser's sandbox (403 browser_sandbox_expose_refused, #4268). The two restricted checks therefore serve their
site from a helper sandbox of their own, on all interfaces, and reach it on that helper's public preview URL,
as any site on the web is; neither exposes the browser's sandbox or maps a name to 127.0.0.1. The helper is
deleted in the check's finally. browsers.full_profile drives Chromium's own DevTools port, which may not
listen yet when the create answers, so its driver waits for it.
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


HELPER = "sbx_site"


def preview(port, sid=HELPER):
    return f"https://{port}-{sid}.eu-west.sbx.example.test"


class FakeCtx:
    """The API and the guests as the checks see them: the browser's sandbox is sbx_x, and its expose is refused
    as the API refuses it (#4268); ctx.create makes the site's helper, sbx_site. The browser's curl through the
    preview answers `edge`, the helper's server start answers `site`."""

    def __init__(self, port, edge="200", policy='{"blocked": true, "devtools_json": false}', site="up"):
        from core import Target
        self.port, self.edge, self.policy, self.site = port, edge, policy, site
        self.t = Target(name="dev", api="https://api.example.test", key="k", meta={"net_template": "pt-net"})
        self.reqs, self.execs, self.created, self.shapes, self.deleted = [], [], [], [], []
        self.templates = [{"name": "pt-net", "defaultCpu": 2, "defaultRamMb": 4096, "defaultDiskGb": 5}]
        self.metric, self.time, self.adopt, self.reserve, self.note = Mock(), Mock(), Mock(), Mock(), Mock()

    def create(self, template=None, shape=None, **kw):
        self.created.append(template)
        self.shapes.append(shape)
        return HELPER, 1

    def delete(self, sid):
        self.deleted.append(sid)
        return 200

    def req(self, method, path, body=None, **kw):
        self.reqs.append((method, path, body))
        if method == "POST" and path == "/v1/browsers":
            return 201, {"id": "brw_x", "sandbox_id": "sbx_x", "status": "running", "cdp_access": "restricted",
                         "cdp_url": "wss://cdp.example.test/x"}, 1
        if method == "GET" and path == "/v1/templates":
            return 200, {"templates": self.templates}, 1
        if path == "/v1/sandboxes/sbx_x/expose":
            return 403, {"error": "this sandbox runs browser brw_x", "code": "browser_sandbox_expose_refused"}, 1
        if path.endswith("/expose"):
            return 200, {"url": preview(body["port"], path.split("/")[3]) + "/?t=tok"}, 1
        if path.endswith("/resume"):
            return 200, {"cdp_url": "wss://cdp.example.test/y"}, 1
        return 200, {}, 1

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        self.execs.append((sid, cmd))
        if "giga-site.py" in cmd:
            return (self.site, 0, 1) if sid == HELPER else ("python3: can't open file", 2, 1)
        if "curl" in cmd:
            return self.edge, 0, 1
        if "policy.js" in cmd:
            return self.policy, 0, 1
        return "up", 0, 1

    def in_guest(self, sid):
        return [c for s, c in self.execs if s == sid]


def only_the_helper_is_exposed(test, ctx):
    """The site's expose went to the helper, the browser's sandbox was never asked, the helper was made on the
    target's net template and deleted by the check."""
    exposes = [(p, b) for m, p, b in ctx.reqs if p.endswith("/expose")]
    test.assertEqual(exposes, [(f"/v1/sandboxes/{HELPER}/expose", {"port": ctx.port, "public": True})])
    test.assertEqual(ctx.created, ["pt-net"])
    test.assertEqual(ctx.deleted, [HELPER])
    test.assertTrue(any("setsid python3 /tmp/giga-site.py" in c for c in ctx.in_guest(HELPER)))
    test.assertFalse([c for c in ctx.in_guest("sbx_x") if "giga-site.py" in c], "the site was started in the browser's guest")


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


def serve_script(test, script, *args):
    """Runs a site script as the helper does (`python3 site.py <port> <args...>`) on this machine: its origin."""
    port = free_port()
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as f:
        f.write(script)
    test.addCleanup(os.unlink, f.name)
    p = subprocess.Popen(["python3", f.name, str(port), *map(str, args)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    test.addCleanup(p.wait)
    test.addCleanup(p.kill)
    end = time.monotonic() + 10
    while time.monotonic() < end:
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return f"http://127.0.0.1:{port}"
        time.sleep(0.05)
    test.fail(f"the site script never listened: {p.stderr.read()[-300:] if p.poll() is not None else ''}")


def get(url):
    import urllib.request
    with urllib.request.urlopen(url, timeout=5) as r:
        return r.status, r.headers, r.read()


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


class PublicSite(unittest.TestCase):
    def test_a_helper_serves_the_site_and_the_browser_answers_its_bare_origin(self):
        ctx = FakeCtx(18126)
        url, helper = cb._public_site(ctx, "sbx_x", 18126, "print('site')", ("a b", 7))
        self.assertEqual((url, helper), (preview(18126), HELPER))
        self.assertEqual(ctx.reqs, [("GET", "/v1/templates", None), ("POST", f"/v1/sandboxes/{HELPER}/expose", {"port": 18126, "public": True})])
        self.assertEqual(ctx.created, ["pt-net"])
        start = ctx.in_guest(HELPER)[0]
        # The helper runs the script with the port first, every argument quoted for the shell.
        self.assertIn("setsid python3 /tmp/giga-site.py 18126 'a b' 7 ", start)
        # The browser's guest asks the site through the helper's preview, not on its loopback.
        (probe,) = ctx.in_guest("sbx_x")
        self.assertIn(f"'{preview(18126)}/'", probe)
        self.assertNotIn("127.0.0.1", probe)

    def test_the_helper_is_made_at_its_templates_minimum(self):
        """A create below a template's catalogue defaults is 400 (pt-celld on Dev: 2 vCPU, 4 GiB)."""
        ctx = FakeCtx(18126)
        cb._public_site(ctx, "sbx_x", 18126, "print('site')")
        self.assertEqual(ctx.shapes, [(2, 4096, 10)])  # the target's 10 GB disk is above the template's 5

    def test_without_a_net_template_the_helper_is_the_targets_template(self):
        ctx = FakeCtx(18126)
        ctx.t.meta = {}
        cb._public_site(ctx, "sbx_x", 18126, "print('site')")
        self.assertEqual((ctx.created, ctx.shapes), ([ctx.t.template], [ctx.t.shape]))

    def test_a_helper_whose_site_does_not_listen_fails_before_any_expose(self):
        ctx = FakeCtx(18126, site="down\nTraceback: boom")
        with self.assertRaises(Fail) as e:
            cb._public_site(ctx, "sbx_x", 18126, "print('site')")
        self.assertIn("not listening on 18126", str(e.exception))
        self.assertIn("boom", str(e.exception))
        self.assertFalse([p for m, p, b in ctx.reqs if p.endswith("/expose")])

    def test_a_site_the_edge_does_not_reach_fails(self):
        with patch.object(cb, "_runner_gets_200", return_value=(False, "HTTP 502")), self.assertRaises(Fail) as e:
            cb._public_site(FakeCtx(18126, edge="502"), "sbx_x", 18126, "print('site')")
        self.assertIn("did not answer 200 through its public preview", str(e.exception))

    def test_a_refused_expose_fails(self):
        ctx = FakeCtx(18126)
        ctx.req = lambda *a, **kw: (403, {"error": "nope"}, 1)
        with self.assertRaises(Fail):
            cb._public_site(ctx, "sbx_x", 18126, "print('site')")

    @unittest.skipUnless(shutil.which("curl") and shutil.which("bash"), "no curl or bash")
    def test_the_guest_wait_returns_once_the_site_answers_and_gives_up_after_wait_s(self):
        """The wait loop as the guest runs it, against a site on this machine that comes up after a second."""
        port = free_port()

        class Ctx(FakeCtx):
            def req(self, method, path, body=None, **kw):
                return 200, {"url": f"http://127.0.0.1:{self.port}/?t=tok"}, 1

            def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
                if sid == HELPER:  # the helper's server start: up (the site here is serve_later's)
                    return "up", 0, 1
                p = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True, timeout=timeout_ms / 1000)
                return p.stdout, p.returncode, 1

        serve_later(self, port, Quiet)
        t0 = time.monotonic()
        self.assertEqual(cb._public_site(Ctx(port), "sbx_x", port, "", wait_s=20), (f"http://127.0.0.1:{port}", HELPER))
        self.assertLess(time.monotonic() - t0, 10)
        nobody = free_port()  # nothing listens there: the wait gives up after wait_s
        t0 = time.monotonic()
        with patch.object(cb, "_runner_gets_200", return_value=(False, "URLError: refused")), self.assertRaises(Fail):
            cb._public_site(Ctx(nobody), "sbx_x", nobody, "", wait_s=2)
        self.assertLess(time.monotonic() - t0, 10)


class RestrictedCdpSite(unittest.TestCase):
    def run_check(self, ctx):
        FakeCdp.navigated, FakeCdp.stop_at = [], None
        with patch.object(cr, "_Cdp", FakeCdp), patch.object(cr, "browsers_on") as on:
            on.return_value.__enter__ = lambda s: None
            on.return_value.__exit__ = lambda s, *a: False
            cr.browsers_restricted_cdp(ctx)

    def test_the_page_cookie_read_and_policy_probe_all_use_the_helpers_public_site(self):
        ctx = FakeCtx(cr.PORT)
        self.run_check(ctx)
        site = preview(cr.PORT) + "/"
        self.assertEqual([u for u in FakeCdp.navigated if isinstance(u, str)], [site, site])
        self.assertIn(("cookies", [site]), FakeCdp.navigated)
        self.assertTrue(any(c.endswith(f"policy.js {site}") for c in ctx.in_guest("sbx_x")))
        only_the_helper_is_exposed(self, ctx)
        no_hosts_mapping(self, ctx)

    def test_the_helper_is_deleted_when_the_check_fails(self):
        ctx = FakeCtx(cr.PORT)
        FakeCdp.navigated, FakeCdp.stop_at = [], "Network.getAllCookies"
        with patch.object(cr, "_Cdp", FakeCdp), patch.object(cr, "browsers_on") as on, self.assertRaises(Stop):
            on.return_value.__enter__ = lambda s: None
            on.return_value.__exit__ = lambda s, *a: False
            cr.browsers_restricted_cdp(ctx)
        self.assertEqual(ctx.deleted, [HELPER])
        self.assertEqual(ctx.reqs[-1][:2], ("DELETE", "/v1/browsers/brw_x"))

    def test_the_site_sets_the_httponly_cookie_on_every_interface(self):
        self.assertIn("('0.0.0.0', port)", cr._SERVER)
        origin = serve_script(self, cr._SERVER, "s3cr3t")
        status, headers, body = get(origin + "/")
        self.assertEqual(status, 200)
        self.assertEqual(headers["set-cookie"], "sid=s3cr3t; HttpOnly; Path=/")
        self.assertIn(b"<input name=password value=s3cr3t>", body)


class FilesSite(unittest.TestCase):
    def test_the_page_with_the_download_is_the_helpers_public_site(self):
        ctx = FakeCtx(cb.FILES_PORT)
        FakeCdp.navigated, FakeCdp.stop_at = [], "Runtime.evaluate"
        with patch.object(cb, "_Cdp", FakeCdp), self.assertRaises(Stop):
            cb._files(ctx)  # stops at the click on the download link; the finally still deletes both
        self.assertEqual(FakeCdp.navigated, [preview(cb.FILES_PORT) + "/"])
        only_the_helper_is_exposed(self, ctx)
        self.assertEqual(ctx.reqs[-1][:2], ("DELETE", "/v1/browsers/brw_x"))
        no_hosts_mapping(self, ctx)

    def test_the_site_serves_the_download_and_the_form_on_every_interface(self):
        """What the check asserts against: the download is the seed's bytes under the name it lists."""
        self.assertIn("('0.0.0.0', port)", cb._FILES_SERVER)
        origin = serve_script(self, cb._FILES_SERVER, 77, "giga-ab12 report.bin")
        status, headers, body = get(origin + "/file")
        self.assertEqual((status, headers["content-type"], body), (200, "application/octet-stream", cb._files_bytes(77)))
        self.assertEqual(headers["content-disposition"], 'attachment; filename="giga-ab12 report.bin"')
        status, headers, body = get(origin + "/again")
        self.assertEqual((headers["content-disposition"], body), ('attachment; filename="again.crdownload"', b"again"))
        self.assertEqual(get(origin + "/form")[2].decode(), cb._FILES_FORM_PAGE)
        self.assertIn(b"<a id=d href=/file>", get(origin + "/")[2])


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


class PublicSiteHairpin(unittest.TestCase):
    """_public_site where the guest's own GET of its public preview gets no 200: Skip only on a target that
    declares no such route (core.Target.preview_route: lane and lane-ns by name, or meta.preview_route),
    a Fail anywhere else; both say what the runner's own GET of the URL got."""

    def _ctx(self, name, meta=None, guest="000"):
        from core import Target

        class Ctx:
            t = Target(name=name, api="https://api.example.test", key="k", meta=meta or {})

            def create(self, template=None, **kw):
                return HELPER, 1

            def req(self, method, path, body=None, **kw):
                return 200, {"templates": []}, 1

            def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
                return ("up\n" if sid == HELPER else f"{guest}\n", "", 0)
        return Ctx()

    def _run(self, ctx, runner=(False, "HTTP 502")):
        import checks_browsers as cb
        with patch.object(cb, "_expose", return_value={"url": "https://x.preview.test/?t=tok"}), \
             patch.object(cb, "_runner_gets_200", return_value=runner) as probe:
            try:
                return cb._public_site(ctx, "sbx_1", 18126, "print('site')", wait_s=1), probe
            except Exception as e:  # noqa: BLE001
                return e, probe

    def test_the_lanes_declare_no_route_and_skip_with_what_the_runner_saw(self):
        from core import Skip
        for name in ("lane", "lane-ns"):
            got, probe = self._run(self._ctx(name))
            self.assertIsInstance(got, Skip, name)
            self.assertIn("declares no route from a guest to its own public preview", str(got))
            self.assertIn("runner HTTP 502", str(got))
            probe.assert_called_once_with("https://x.preview.test/")

    def test_any_other_target_fails_with_the_runners_detail_even_when_the_runner_gets_200(self):
        from core import Fail
        for name, runner in (("dev", (False, "URLError: [Errno 111] Connection refused")), ("prod", (True, "HTTP 200")), ("bench", (False, "HTTP 404"))):
            got, _ = self._run(self._ctx(name), runner)
            self.assertIsInstance(got, Fail, name)
            self.assertIn("did not answer 200 through its public preview https://x.preview.test in 1 s: '000'", str(got))
            self.assertIn(f"the runner's GET: {runner[1]}", str(got))

    def test_meta_preview_route_overrides_the_name(self):
        from core import Fail, Skip
        self.assertIsInstance(self._run(self._ctx("lane", {"preview_route": True}))[0], Fail)
        self.assertIsInstance(self._run(self._ctx("dev", {"preview_route": False}))[0], Skip)
        # Only a boolean counts.
        self.assertIsInstance(self._run(self._ctx("lane", {"preview_route": "yes"}))[0], Skip)

    def test_a_guest_that_gets_200_returns_the_origin_on_every_target(self):
        for name in ("lane", "dev"):
            got, probe = self._run(self._ctx(name, guest="200"))
            self.assertEqual(got, ("https://x.preview.test", HELPER))
            probe.assert_not_called()


class RunnerProbe(unittest.TestCase):
    """_runner_gets_200: (ok, detail), the last try's status or error, tried again until wait_s."""

    def _serve(self, status):
        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(status)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *a):
                pass
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return f"http://127.0.0.1:{srv.server_address[1]}/"

    def test_statuses_and_errors(self):
        import checks_browsers as cb
        self.assertEqual(cb._runner_gets_200(self._serve(200), wait_s=0), (True, "HTTP 200"))
        self.assertEqual(cb._runner_gets_200(self._serve(502), wait_s=0), (False, "HTTP 502"))
        ok, detail = cb._runner_gets_200(f"http://127.0.0.1:{free_port()}/", wait_s=0)
        self.assertFalse(ok)
        self.assertTrue(detail.startswith("URLError: "), detail)

    def test_it_tries_again_until_the_preview_answers(self):
        import checks_browsers as cb
        port = free_port()
        serve_later(self, port, Quiet, delay=1.5)
        t0 = time.monotonic()
        ok, detail = cb._runner_gets_200(f"http://127.0.0.1:{port}/", wait_s=10)
        self.assertEqual((ok, detail), (True, "HTTP 200"))
        self.assertLess(time.monotonic() - t0, 6)


if __name__ == "__main__":
    unittest.main()

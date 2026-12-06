"""Local tests for checks_browsers.browsers_files_contract; they do not replace the live checks."""
import base64
import hashlib
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.request
from unittest.mock import Mock, patch

import checks_browsers as c
from core import REGISTRY, Fail

NOBODY = f"/v1/browsers/{c.FILES_NOBODY}"
# What the branch's routes answer (apps/api/src/api/browserFiles.ts): the name first, then the browser.
ROUTES = {
    ("GET", f"{NOBODY}/downloads/..%2F..%2Fetc%2Fpasswd"): (400, "bad_name"),
    ("GET", f"{NOBODY}/downloads/.bashrc"): (400, "bad_name"),
    ("DELETE", f"{NOBODY}/downloads/report.crdownload"): (400, "bad_name"),
    ("DELETE", f"{NOBODY}/uploads/.env"): (400, "bad_name"),
    ("POST", f"{NOBODY}/uploads?name=..%2Fprofile%2Fx"): (400, "bad_name"),
    ("POST", f"{NOBODY}/uploads"): (400, "bad_request"),
    ("GET", f"{NOBODY}/downloads"): (404, "not_found"),
    ("GET", f"{NOBODY}/uploads"): (404, "not_found"),
    ("POST", f"{NOBODY}/uploads?name=giga.txt"): (404, "not_found"),
}
ROUTER_404 = (404, {"error": "no such route", "code": "not_found"}, 1)


def fake_ctx(routes):
    calls = []

    def req(method, path, body=None, data=None, headers=None, **kw):
        calls.append((method, path, data, headers))
        if (method, path) not in routes:
            return ROUTER_404
        status, code = routes[(method, path)]
        return status, {"error": "the route's own", "code": code}, 1
    ctx = Mock()
    ctx.req.side_effect = req
    return ctx, calls


def run(routes):
    ctx, calls = fake_ctx(routes)
    with patch.object(c, "browsers_on") as on:
        on.return_value.__enter__ = lambda s: None
        on.return_value.__exit__ = lambda s, *a: False
        c.browsers_files_contract(ctx)
        on.assert_called_once_with(ctx, template=False)
    return ctx, calls


class FilesContract(unittest.TestCase):
    def test_a_light_serial_correctness_check_beside_the_heavy_one(self):
        spec = REGISTRY["browsers.files_contract"]
        self.assertEqual((spec.kind, spec.cost, spec.serial), ("correctness", "light", True))
        self.assertEqual(REGISTRY["browsers.files"].cost, "heavy")

    def test_every_answer_as_the_routes_give_it_passes(self):
        ctx, calls = run(ROUTES)
        name, got = ctx.metric.call_args[0]
        self.assertEqual(name, "contract")
        self.assertEqual(len(got), 9)
        self.assertEqual(got["upload with no name"], 400)
        # Uploads send bytes as the API takes them; reads send no body.
        posts = [(d, h) for m, _, d, h in calls if m == "POST"]
        self.assertTrue(posts and all(d == b"x" and h == {"Content-Type": "application/octet-stream"} for d, h in posts))
        self.assertTrue(all(d is None and h is None for m, _, d, h in calls if m != "POST"))

    def test_main_without_the_routes_fails(self):
        with self.assertRaises(Fail) as e:
            run({})
        self.assertIn("want 400 bad_name", str(e.exception))

    def test_a_name_checked_only_after_the_browser_lookup_fails(self):
        routes = {**ROUTES, ("GET", f"{NOBODY}/downloads/.bashrc"): (404, "not_found")}
        with self.assertRaises(Fail):
            run(routes)

    def test_the_routers_404_for_an_unknown_browser_fails(self):
        routes = {k: v for k, v in ROUTES.items() if k != ("GET", f"{NOBODY}/uploads")}
        with self.assertRaises(Fail) as e:
            run(routes)
        self.assertIn("uploads of an unknown browser", str(e.exception))


if __name__ == "__main__":
    unittest.main()


NODE = shutil.which("node")
# The form page's script, run in node as a page of FILES_SITE runs it: an http page by name is not a
# secure context, so it has no crypto.subtle; its file input holds one chosen file.
PAGE_RUN = r"""
const [script, b64] = [process.argv[1], process.argv[2]];
Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true, writable: true });
// A page's rejected promise nobody handles is only logged; the page goes on.
process.on('unhandledRejection', () => {});
globalThis.window = globalThis;
const file = new File([Buffer.from(b64, 'base64')], 'giga-x.txt');
globalThis.document = { getElementById: (id) => (id === 'f' ? { files: [file] } : null) };
new Function(script)();
const pending = setTimeout(() => { console.log('PENDING'); process.exit(0); }, 3000);
window.read().then((v) => { clearTimeout(pending); console.log(v); });
"""


@unittest.skipUnless(NODE, "no node")
class FilesFormPage(unittest.TestCase):
    """The page browsers.files serves at /form (the guest's site, _FILES_SERVER) reads the file set on its input."""

    def form_script(self):
        # The site as the guest runs it, on a free port and its own ready file.
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        ready = os.path.join(d, "ready")
        src = c._FILES_SERVER.replace(f"listen({c.FILES_PORT},", f"listen({port},").replace("/tmp/giga-files.ready", ready)
        p = subprocess.Popen([NODE, "-e", src, "7", "x.bin"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        end = time.monotonic() + 10
        while not os.path.exists(ready) and time.monotonic() < end:
            time.sleep(0.05)
        html = urllib.request.urlopen(f"http://127.0.0.1:{port}/form", timeout=5).read().decode()
        self.assertIn("<input type=file id=f>", html)
        return re.search(r"<script>(.*)</script>", html, re.S).group(1)

    def read(self, data):
        out = subprocess.run([NODE, "-e", PAGE_RUN, self.form_script(), base64.b64encode(data).decode()],
                             capture_output=True, text=True, timeout=30).stdout.strip()
        self.assertNotEqual(out, "PENDING", "the page's read() never settled: Runtime.evaluate with awaitPromise gets no answer")
        return c._files_page_read(out)

    def test_the_page_reads_the_chosen_file_without_a_secure_context(self):
        data = ("giga 0a1b2c3d upload\n" * 4000).encode() + bytes(range(256))
        self.assertEqual(self.read(data), {"name": "giga-x.txt", "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})

    def test_no_file_reads_none(self):
        self.assertIsNone(c._files_page_read("null"))
        self.assertIsNone(c._files_page_read(None))

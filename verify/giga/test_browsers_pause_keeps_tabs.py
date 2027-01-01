"""Local tests for checks_browsers.browsers_pause_keeps_tabs's verdicts; they do not replace the live check."""
import http.server
import json
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock

import checks_browsers as c
from core import Fail, Skip

SID = "sbx_01JPAUSEKEEPSTABS000000000"


def fake_ctx(sandboxes=200, hosts=200, metadata=None):
    """A target whose admin reads place SID on host_a, whose metadata is `metadata`."""
    def req(method, path, body=None, **kw):
        if path.startswith("/internal/admin/sandboxes.json"):
            return sandboxes, {"rows": [{"id": SID, "hostId": "host_a"}]} if sandboxes == 200 else {}, 1
        if path == "/internal/admin/hosts.json":
            return hosts, [{"id": "host_b", "metadata": {}}, {"id": "host_a", "metadata": metadata or {}}] if hosts == 200 else {}, 1
        raise AssertionError(path)
    ctx = Mock()
    ctx.req.side_effect = req
    return ctx


class PauseKeepsTabsVerdicts(unittest.TestCase):
    def test_an_old_host_agent_is_a_skip(self):
        with self.assertRaises(Skip) as e:
            c._memory_not_saved(fake_ctx(metadata={"snapRepushV": 1}), "op", SID, 1, False)
        self.assertIn("host_a", str(e.exception))

    def test_a_host_that_honours_the_hint_is_a_fail(self):
        with self.assertRaises(Fail) as e:
            c._memory_not_saved(fake_ctx(metadata={"forkKeepMemoryV": 1}), "op", SID, 2, False)
        self.assertIn("forkKeepMemoryV=1", str(e.exception))

    def test_no_version_signal_is_a_fail_that_names_the_agent(self):
        for ctx in (fake_ctx(sandboxes=403), fake_ctx(hosts=500)):
            with self.assertRaises(Fail) as e:
                c._memory_not_saved(ctx, "op", SID, 1, None)
            self.assertIn("may lack keepForkMemory", str(e.exception))

    def test_the_flag_is_put_back_to_false_not_to_what_it_read(self):
        src = open(c.__file__).read()
        body = src[src.index("def browsers_pause_keeps_tabs("):]
        body = body[:body.index("\n\n\n")]
        self.assertIn('{"value": False}', body)
        self.assertNotIn("bool(old)", body)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class FakeDevTools(http.server.BaseHTTPRequestHandler):
    """Chromium's DevTools HTTP endpoints, enough for the script: /json/version, PUT /json/new, /json/list.
    Each page's webSocketDebuggerUrl points at a closed port, so the script's stamp gets null."""
    pages = []
    dead_ws = 0

    def _json(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/json/version":
            return self._json({"Browser": "Chrome/fake"})
        if self.path == "/json/list":
            return self._json([{"id": i, "type": "page", "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.dead_ws}/{i}"}
                               for i in self.pages])
        self.send_error(404)

    def do_PUT(self):
        if self.path.startswith("/json/new"):
            self.pages.append(f"T{len(self.pages)}")
            return self._json({"id": self.pages[-1]})
        self.send_error(404)

    def log_message(self, *a):
        pass


@unittest.skipUnless(shutil.which("node"), "needs node (the guest runs the script with node)")
class TabsScriptWaitsForDevTools(unittest.TestCase):
    """The guest script itself, under node, against a DevTools that starts listening late: a browser
    restored from the template image is handed out before its Chromium answers :9222 (lane, 2026-12-04:
    "opening tabs in the guest: '{"error":"TypeError: fetch failed"}'")."""

    def run_script(self, mode, listen_after_s, wait_s=c.TABS_DEVTOOLS_WAIT_S):
        port = free_port()
        FakeDevTools.pages, FakeDevTools.dead_ws = [], free_port()
        js = c._TABS_JS.replace("127.0.0.1:9222", f"127.0.0.1:{port}")
        if wait_s != c.TABS_DEVTOOLS_WAIT_S:
            js = js.replace(f"Date.now() + {c.TABS_DEVTOOLS_WAIT_S} * 1000", f"Date.now() + {wait_s} * 1000")
        srv = None

        def serve():
            nonlocal srv
            time.sleep(listen_after_s)
            srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), FakeDevTools)
            srv.serve_forever()

        threading.Thread(target=serve, daemon=True).start()
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
            f.write(js)
        try:
            out = subprocess.run(["node", f.name, mode], capture_output=True, text=True, timeout=60).stdout
        finally:
            if srv:
                srv.shutdown()
                srv.server_close()
        return json.loads(out.strip().splitlines()[-1])

    def test_open_waits_for_a_late_chromium(self):
        self.assertEqual(self.run_script("open", 1.5), ["T0", "T1", "T2"])

    def test_check_waits_too(self):
        self.assertEqual(self.run_script("check", 1.5), [])  # up, but no tab holds a stamp

    def test_a_chromium_that_never_answers_is_named(self):
        out = self.run_script("open", 30, wait_s=1)
        self.assertIn("did not answer within", out.get("error", ""))

    def test_the_wait_is_in_both_modes_and_fits_the_exec(self):
        self.assertLess(c._TABS_JS.index("await devtoolsUp()"), c._TABS_JS.index("if (mode === 'open')"))
        self.assertNotIn("__WAIT_S__", c._TABS_JS)
        self.assertGreater(c.TABS_EXEC_MS, c.TABS_DEVTOOLS_WAIT_S * 1000)


if __name__ == "__main__":
    unittest.main()

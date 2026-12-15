"""Local tests for sdk.kept_connection_after_create against a fake HTTP/1.1 API: an API that keeps the connection after
a held create passes, one that closes it (or says Connection: close) fails, and capacity refusals skip. They do not
replace the live check."""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import patch

import checks_sdk_transport as st
from core import Fail, Skip


def serve(mode):
    seen = []

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _send(self, code, body, close=False, extra=None):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            if close:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
            if close:
                self.close_connection = True

        def do_POST(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"null")
            seen.append((self.command, self.path.split("?")[0], self.client_address[1], body))
            if self.path.startswith("/v1/sandboxes?"):
                if mode == "busy":
                    return self._send(503, {"error": "no capacity", "code": "capacity"}, extra={"Retry-After": "0"})
                return self._send(201, {"id": "sbx_1", "state": "running"}, close=mode == "close")
            return self._send(200, {"result": {"stdout": "ok\n", "stderr": "", "exit_code": 0}})

        def do_DELETE(self):
            seen.append((self.command, self.path, self.client_address[1], None))
            self._send(200, {"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, seen


class Ctx:
    def __init__(self, api):
        self.t = SimpleNamespace(api=api, key="k_test")
        self.run_id = "r_test"
        self.metrics, self.notes, self.adopted, self.reserved = {}, [], [], 0

    def create_body(self, wait=True):
        return {"template": "pt-base", "cpu": 1, "ram_mb": 1024, "disk_gb": 10}

    def reserve(self, n=1):
        self.reserved += n

    def adopt(self, sid):
        self.adopted.append(sid)

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, m):
        self.notes.append(m)


class KeptConnection(unittest.TestCase):
    def run_mode(self, mode):
        srv, seen = serve(mode)
        self.addCleanup(srv.shutdown)
        ctx = Ctx(f"http://127.0.0.1:{srv.server_address[1]}")
        with patch.object(st.time, "sleep", lambda s: None):
            st.kept_connection_after_create(ctx)
        return ctx, seen

    def test_kept_connection_passes_and_tags_the_create(self):
        ctx, seen = self.run_mode("keep")
        self.assertEqual([s[:2] for s in seen], [("POST", "/v1/sandboxes"), ("POST", "/v1/sandboxes/sbx_1/exec"),
                                                 ("DELETE", "/v1/sandboxes/sbx_1")])
        self.assertEqual(len({s[2] for s in seen}), 1)
        self.assertEqual(seen[0][3]["metadata"], {"giga_run": "r_test"})
        self.assertEqual(ctx.adopted, ["sbx_1"])
        self.assertTrue(ctx.metrics["same_connection"])

    def test_connection_close_after_the_create_fails(self):
        with self.assertRaises(Fail):
            self.run_mode("close")

    def test_capacity_refusals_skip(self):
        with self.assertRaises(Skip):
            self.run_mode("busy")


if __name__ == "__main__":
    unittest.main()

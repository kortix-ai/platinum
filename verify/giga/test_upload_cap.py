"""files.deep.upload_cap_and_throughput learns the deployment's upload cap from its own 413 refusals.

2026-11-12: the load lane got prod's PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES (128 MiB), the check still
assumed the 16 MiB code default, and every release gate failed on "16 MiB + 1 upload: HTTP 200, wanted
[413]". Real loopback HTTP: a server that refuses a declared Content-Length over its caps before reading
a byte, the way api/sandboxes.ts PUT /files does."""
import http.server
import json
import threading
import unittest

import checks_deep_files as files
from core import Ctx, Fail, Target

MIB = 1024 * 1024


class _Files(http.server.BaseHTTPRequestHandler):
    body_cap = 128 * MIB
    write_cap = 16 * MIB - 4096
    bodies: list = []
    wait_for_body = True

    def do_PUT(self):
        n = int(self.headers.get("Content-Length") or 0)
        for cap in (_Files.body_cap, _Files.write_cap):
            if n > cap:
                return self._send(413, {"error": "file too large", "code": "payload_too_large", "max_bytes": cap})
        if not _Files.wait_for_body:
            return self._send(200, {"ok": True})
        data = self.rfile.read(n)          # under every cap: the real server reads the body
        _Files.bodies.append(len(data))
        self._send(200, {"ok": True, "size": len(data)})

    def _send(self, code, obj):
        out = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


class UploadCapTests(unittest.TestCase):
    def setUp(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Files)
        self.srv.daemon_threads = True
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.ctx = Ctx(Target(name="t", api=f"http://127.0.0.1:{self.srv.server_address[1]}", key="k"), "run")
        _Files.bodies = []
        _Files.body_cap, _Files.write_cap, _Files.wait_for_body = 128 * MIB, 16 * MIB - 4096, True

    def test_code_default_cap_is_learned(self):
        self.assertEqual(files._upload_cap(self.ctx, "sbx_1"), 16 * MIB - 4096)
        self.assertEqual(_Files.bodies, [], "the probes must not send a single body byte")

    def test_prod_cap_is_learned_not_assumed(self):
        # prod: PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES=134217728, less 4096 B of header room
        _Files.write_cap = 128 * MIB - 4096
        cap = files._upload_cap(self.ctx, "sbx_1")
        self.assertEqual(cap, 128 * MIB - 4096)
        self.assertGreater(cap, files.UPLOAD_CAP + 1, "16 MiB + 1 is allowed on prod: the old check failed here")
        code, body = files._declared_put(self.ctx, "sbx_1", "/root/x", cap + 1)
        self.assertEqual(files._cap_refusal(code, body, "cap + 1"), cap)

    def test_a_write_cap_above_the_body_cap_leaves_the_body_cap(self):
        _Files.write_cap = 256 * MIB
        _Files.wait_for_body = False
        self.assertEqual(files._upload_cap(self.ctx, "sbx_1"), 128 * MIB)

    def test_waiting_for_the_body_reads_as_accepted(self):
        _Files.write_cap = 256 * MIB
        code, body = files._declared_put(self.ctx, "sbx_1", "/root/x", 128 * MIB, timeout=1)
        self.assertIsNone(code)

    def test_a_refusal_without_max_bytes_is_a_broken_contract(self):
        with self.assertRaises(Fail):
            files._cap_refusal(413, b'{"error":"too big","code":"payload_too_large"}', "x")
        with self.assertRaises(Fail):
            files._cap_refusal(413, b'{"error":"too big","code":"other","max_bytes":5}', "x")
        with self.assertRaises(Fail):
            files._cap_refusal(200, b'{"ok":true}', "x")


if __name__ == "__main__":
    unittest.main()

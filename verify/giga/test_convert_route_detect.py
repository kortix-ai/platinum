"""Local tests for checks_deep_volumes._convert_route_gone: a build without the format 1
converter skips the live-convert check; a build with it runs the check as before."""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, patch

import checks_deep_volumes as c


def serve(status, body):
    class H(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *a):
            pass
    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class ConvertRouteDetect(unittest.TestCase):
    def gone(self, status, body):
        srv = serve(status, body)
        try:
            ctx = Mock()
            ctx.t.api = f"http://127.0.0.1:{srv.server_port}"
            with patch.object(c.g, "admin_token", return_value="op-token"):
                return c._convert_route_gone(ctx)
        finally:
            srv.shutdown()

    def test_a_route_miss_means_the_converter_is_retired(self):
        self.assertTrue(self.gone(404, {"error": "no such route", "code": "not_found"}))

    def test_the_route_answering_runs_the_check(self):
        self.assertFalse(self.gone(400, {"error": "volume: Required", "code": "bad_request"}))
        # The route's own 404 (a volume it cannot find) is not a missing route.
        self.assertFalse(self.gone(404, {"error": "volume not found", "code": "not_found"}))
        self.assertFalse(self.gone(403, {"error": "forbidden", "code": "forbidden"}))


if __name__ == "__main__":
    unittest.main()

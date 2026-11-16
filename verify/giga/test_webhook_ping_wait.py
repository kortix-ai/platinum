"""webhooks.signed_complete_and_filtered waits for the test ping's delivery row to read 'success' long enough for one
retry, and a timeout names the row's last state. A first attempt that did not succeed leaves the row 'failed' until
the retry loop sends it again, 35-65 s after the ping. On 2026-11-16 four six-wide PR lane runs failed the old 30 s
wait with every event delivered, and its message (last=None) did not say what the row read. Real loopback HTTP for
the deliveries list, no network."""
import http.server
import json
import re
import threading
import time
import unittest
from pathlib import Path

import checks_deep_account as acct
import core
from core import Fail, Target

EMITTER = Path(__file__).resolve().parents[2] / "apps/api/src/webhookEmitter.ts"


class _Deliveries(http.server.BaseHTTPRequestHandler):
    """GET /v1/webhooks/wh_1/deliveries: the ping row reads `before` until `flip_at`, then `after`."""
    before: dict = {}
    after: dict = {}
    flip_at = 0.0
    status = 200

    def do_GET(self):
        if self.path.split("?")[0] != "/v1/webhooks/wh_1/deliveries":
            code, out = 404, {"error": "no such route"}
        else:
            ping = _Deliveries.after if time.time() >= _Deliveries.flip_at else _Deliveries.before
            code, out = _Deliveries.status, {"rows": [{"id": "whd_other", "status": "success", "attempt": 0},
                                                      {"id": "whd_ping", "event": "ping", **ping}]}
        raw = json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *a):
        pass


class WebhookPingWait(unittest.TestCase):
    def setUp(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Deliveries)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        _Deliveries.status = 200
        self.ctx = core.Ctx(Target(name="lane", api=f"http://127.0.0.1:{self.srv.server_address[1]}",
                                   key="not-a-credential"), "test")

    def test_a_ping_that_timed_out_once_passes_when_the_retry_records_success(self):
        _Deliveries.before = {"status": "failed", "attempt": 0, "response_code": None,
                              "error_message": "The operation timed out."}
        _Deliveries.after = {"status": "success", "attempt": 1, "response_code": 200}
        _Deliveries.flip_at = time.time() + 0.6
        page = acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=5, step=0.1)
        ping = next(r for r in page["rows"] if r["id"] == "whd_ping")
        self.assertEqual((ping["status"], ping["attempt"]), ("success", 1))

    def test_a_ping_never_recorded_fails_naming_the_rows_last_state(self):
        _Deliveries.before = _Deliveries.after = {"status": "failed", "attempt": 0, "response_code": 502,
                                                  "error_message": "bad gateway"}
        _Deliveries.flip_at = 0
        with self.assertRaises(Fail) as e:
            acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=0.5, step=0.1)
        msg = str(e.exception)
        self.assertIn("the ping delivery recorded as success not reached", msg)
        self.assertIn("'status': 'failed'", msg)
        self.assertIn("'response_code': 502", msg)
        self.assertIn("bad gateway", msg)

    def test_a_deliveries_read_that_errors_is_named_in_the_failure(self):
        _Deliveries.status = 500
        _Deliveries.before = _Deliveries.after = {"status": "success", "attempt": 0}
        with self.assertRaises(Fail) as e:
            acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=0.3, step=0.1)
        self.assertIn("GET deliveries 500", str(e.exception))

    def test_the_wait_covers_the_control_planes_timeout_backoff_and_retry_tick(self):
        src = EMITTER.read_text()
        timeout_ms = int(re.search(r"const REQUEST_TIMEOUT_MS = ([\d_]+);", src).group(1).replace("_", ""))
        first_backoff_s = int(re.search(r"const BACKOFF_S = \[(\d+),", src).group(1))
        tick_ms = int(re.search(r"const RETRY_TICK_MS = ([\d_]+);", src).group(1).replace("_", ""))
        worst = timeout_ms / 1000 + first_backoff_s + tick_ms / 1000
        self.assertEqual(worst, 65, "webhookEmitter.ts delivery timings moved: re-derive PING_SUCCESS_WAIT_S")
        self.assertGreater(acct.PING_SUCCESS_WAIT_S, worst)


if __name__ == "__main__":
    unittest.main()

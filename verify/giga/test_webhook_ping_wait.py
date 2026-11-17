"""webhooks.signed_complete_and_filtered waits for the test ping's delivery row to read 'success' long enough for one
retry, and a timeout names the row's last state. A first attempt that did not succeed leaves the row 'failed' until
the retry loop sends it again, 35-65 s after the ping. On 2026-11-16 four six-wide PR lane runs failed the old 30 s
wait with every event delivered, and its message (last=None) did not say what the row read. Real loopback HTTP for
the deliveries list, no network.

The ping is found by id across pages, not in the newest 50: the lane runs those checks six wide in one org, and its
row read 'success' at once but under the other checks' sandbox events."""
import http.server
import json
import re
import threading
import time
import unittest
import urllib.parse
from pathlib import Path

import checks_deep_account as acct
import core
from core import Fail, Target

EMITTER = Path(__file__).resolve().parents[2] / "apps/api/src/webhookEmitter.ts"


class _Deliveries(http.server.BaseHTTPRequestHandler):
    """GET /v1/webhooks/wh_1/deliveries?limit=&offset=, newest first like the API: `ahead` newer rows (`grow` more on
    every read, as other checks' events keep arriving), the ping, then one older row. The ping row reads `before`
    until `flip_at`, then `after`."""
    before: dict = {}
    after: dict = {}
    flip_at = 0.0
    status = 200
    ahead = 1
    grow = 0
    reads = 0
    newer_status = "success"

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path != "/v1/webhooks/wh_1/deliveries":
            code, out = 404, {"error": "no such route"}
        else:
            q = urllib.parse.parse_qs(query)
            limit, offset = int(q.get("limit", ["50"])[0]), int(q.get("offset", ["0"])[0])
            ahead = _Deliveries.ahead + _Deliveries.grow * _Deliveries.reads
            _Deliveries.reads += 1
            ping = _Deliveries.after if time.time() >= _Deliveries.flip_at else _Deliveries.before
            rows = ([{"id": f"whd_newer{i}", "status": _Deliveries.newer_status, "attempt": 0} for i in range(ahead)]
                    + [{"id": "whd_ping", "event": "ping", **ping}, {"id": "whd_older", "status": "success", "attempt": 0}])
            if q.get("status"):
                rows = [r for r in rows if r.get("status") == q["status"][0]]
            page = rows[offset:offset + limit + 1]
            code, out = _Deliveries.status, {"rows": page[:limit], "has_more": len(page) > limit,
                                             "offset": offset, "limit": limit}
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
        _Deliveries.status, _Deliveries.ahead, _Deliveries.grow, _Deliveries.reads = 200, 1, 0, 0
        _Deliveries.newer_status = "success"
        self.ctx = core.Ctx(Target(name="lane", api=f"http://127.0.0.1:{self.srv.server_address[1]}",
                                   key="not-a-credential"), "test")

    def test_a_ping_that_timed_out_once_passes_when_the_retry_records_success(self):
        _Deliveries.before = {"status": "failed", "attempt": 0, "response_code": None,
                              "error_message": "The operation timed out."}
        _Deliveries.after = {"status": "success", "attempt": 1, "response_code": 200}
        _Deliveries.flip_at = time.time() + 0.6
        ping, _ = acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=5, step=0.1)
        self.assertEqual((ping["status"], ping["attempt"]), ("success", 1))

    def test_a_ping_under_the_other_checks_events_is_found_pages_down(self):
        # The 2026-11-16 failures: 'success' at once, but more rows above it than the page read.
        _Deliveries.before = _Deliveries.after = {"status": "success", "attempt": 0, "response_code": 200}
        _Deliveries.ahead = 430
        ping, first = acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=5, step=0.1)
        self.assertEqual((ping["id"], ping["status"]), ("whd_ping", "success"))
        self.assertEqual(len(first["rows"]), acct.DELIVERIES_PAGE, "the first page comes back for the secret check")
        self.assertEqual(first["rows"][0]["id"], "whd_newer0")

    def test_events_arriving_between_reads_do_not_hide_the_ping(self):
        _Deliveries.before = _Deliveries.after = {"status": "success", "attempt": 0, "response_code": 200}
        _Deliveries.ahead, _Deliveries.grow = 250, 100   # it moves down 100 rows a read
        ping, _ = acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=5, step=0.1)
        self.assertEqual(ping["id"], "whd_ping")

    def test_a_ping_deeper_than_the_scan_fails_saying_it_was_not_found(self):
        _Deliveries.before = _Deliveries.after = {"status": "success", "attempt": 0}
        _Deliveries.ahead = acct.DELIVERIES_SCAN_ROWS + 500
        with self.assertRaises(Fail) as e:
            acct.wait_ping_success(self.ctx, "wh_1", "whd_ping", timeout=0.3, step=0.1)
        self.assertIn(f"not in the newest {acct.DELIVERIES_SCAN_ROWS} deliveries", str(e.exception))

    def test_a_status_filter_reaches_the_api_and_finds_the_row_pages_down(self):
        # webhooks.failed_delivery_retried: its hook fails every org delete at fail/, so ?status=failed is crowded too.
        _Deliveries.before = _Deliveries.after = {"status": "failed", "attempt": 0, "response_code": 500}
        _Deliveries.ahead, _Deliveries.newer_status = 430, "failed"
        row, first = acct.find_delivery(self.ctx, "wh_1", "whd_ping", status="failed")
        self.assertEqual((row["id"], row["status"]), ("whd_ping", "failed"))
        self.assertEqual({r["status"] for r in first["rows"]}, {"failed"})
        self.assertNotIn("whd_ping", {r["id"] for r in first["rows"]}, "the row was pages down, not on the first page")
        row, _ = acct.find_delivery(self.ctx, "wh_1", "whd_ping", status="success")
        self.assertIsNone(row, "the filter reaches the API: a failed row is not listed under ?status=success")

    def test_the_page_matches_the_apis_limit(self):
        src = (EMITTER.parents[0] / "api/webhooks.ts").read_text()
        self.assertRegex(src, r"finiteInt\(c\.req\.query\('limit'\),\s*\{ min: 1, max: 200,")
        self.assertEqual(acct.DELIVERIES_PAGE, 200)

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

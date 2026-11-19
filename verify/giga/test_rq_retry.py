"""checks_deep_template.rq retries the shared org write budget's 429 the way ctx.req does; real loopback HTTP."""
import http.server
import threading
import unittest

import checks_deep_template as tpl
import core
from core import Ctx, Target


class _Handler(http.server.BaseHTTPRequestHandler):
    plan: list = []
    seen: list = []

    def do_PUT(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        _Handler.seen.append(body)
        code = _Handler.plan.pop(0) if _Handler.plan else 201
        out = b'{"error":"too many write requests for this org (20/s sustained)","code":"rate_limited"}' if code == 429 else b'{"ok":true}'
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


class RqRetry429Tests(unittest.TestCase):
    def setUp(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.ctx = Ctx(Target(name="t", api=f"http://127.0.0.1:{self.srv.server_address[1]}", key="k"), "run")
        self.ctx.rate_limited = [0, 0.0]
        _Handler.seen = []
        self._pause = core.request_pause
        core.request_pause = lambda ctx, s, **kw: None   # no real sleeping in a unit test
        self.addCleanup(lambda: setattr(core, "request_pause", self._pause))

    def test_429s_are_retried_and_the_answer_after_them_is_returned(self):
        _Handler.plan = [429, 429, 201]
        code, body, _ = tpl.rq(self.ctx, "PUT", "/v1/volumes/v/files/content?path=/a", data=b"bytes")
        self.assertEqual(code, 201)
        self.assertEqual(_Handler.seen, [b"bytes"] * 3)              # the same bytes re-sent each time
        self.assertEqual(self.ctx.rate_limited[0], 2)                # counted as rate-limit wait
        self.assertEqual(self.ctx.calls, [("PUT", "/v1/volumes/v/files/content", 201)])   # one coverage row

    def test_a_check_that_measures_refusals_sees_the_429(self):
        _Handler.plan = [429, 201]
        code, _, _ = tpl.rq(self.ctx, "PUT", "/x", data=b"b", retry_429=False)
        self.assertEqual(code, 429)
        self.assertEqual(len(_Handler.seen), 1)

    def test_six_429s_in_a_row_end_with_the_429(self):
        _Handler.plan = [429] * 6
        code, _, _ = tpl.rq(self.ctx, "PUT", "/x", data=b"b")
        self.assertEqual(code, 429)
        self.assertEqual(len(_Handler.seen), 6)


if __name__ == "__main__":
    unittest.main()

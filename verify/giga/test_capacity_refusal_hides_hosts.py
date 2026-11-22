"""account.capacity_refusal_hides_hosts provokes a capacity 503 with an 8-GPU create: transient answers
are retried, an org that cannot provoke the refusal (no GPU access, a plan limit) or a create still
transient at the deadline skips, a body or audit row with per-host detail fails, and any other answer
fails with its status. The one-shape-past-a-host case is reported run or not run. Loopback HTTP."""
import http.server
import itertools
import json
import threading
import unittest
from unittest import mock

import checks_deep_account  # noqa: F401 — registers the check under test
import core
from core import REGISTRY, Target

CID = "account.capacity_refusal_hides_hosts"
GPU_503 = {"error": "no capacity: no host has a free GPU for this sandbox", "code": "capacity", "resource": "gpu"}
RAM_503 = {"error": "no capacity: no host has enough free memory (RAM) for this sandbox", "code": "capacity",
           "resource": "ram"}
PLAN_403 = {"error": "ram_mb exceeds this plan's per-sandbox limit", "code": "limit_exceeded"}


class _Handler(http.server.BaseHTTPRequestHandler):
    """A control plane whose answers each test sets: gpu (the 8-GPU create), shape (a create past one host),
    audit (the no_capacity rows)."""
    gpu = (503, GPU_503)
    gpu_first: list = []   # answers served before `gpu`, one per create
    shape = (403, PLAN_403)
    audit = (200, {"rows": [{"id": "aud_1", "metadata": {"requested": {"gpus": 8}}}]})
    seen: list = []

    def _answer(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        path = self.path.split("?")[0]
        _Handler.seen.append(f"{self.command} {path}")
        if path == "/v1/sandboxes" and self.command == "POST":
            if body.get("gpus"):
                code, out = _Handler.gpu_first.pop(0) if _Handler.gpu_first else _Handler.gpu
            else:
                code, out = _Handler.shape
        elif path == "/v1/capacity":
            code, out = 200, {"ramMb": {"maxOneHost": 8192}, "cpu": {"maxOneHost": 8}}
        elif path == "/v1/audit":
            code, out = _Handler.audit
        elif path.startswith("/v1/sandboxes/") and self.command == "DELETE":
            code, out = 200, {}
        else:
            code, out = 404, {"error": "no such route", "code": "not_found"}
        raw = json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = do_POST = do_DELETE = _answer

    def log_message(self, *a):
        pass


class CapacityRefusalHidesHosts(unittest.TestCase):
    def setUp(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        _Handler.gpu, _Handler.shape = (503, GPU_503), (403, PLAN_403)
        _Handler.audit = (200, {"rows": [{"id": "aud_1", "metadata": {"requested": {"gpus": 8}}}]})
        _Handler.seen, _Handler.gpu_first = [], []
        for patch in (mock.patch.object(checks_deep_account.time, "sleep", lambda s: None),
                      mock.patch.object(checks_deep_account, "_CREATE_RETRY_S", 5)):
            patch.start()
            self.addCleanup(patch.stop)
        pause = core.request_pause
        core.request_pause = lambda ctx, s, **kw: None
        self.addCleanup(lambda: setattr(core, "request_pause", pause))

    def run_check(self):
        t = Target(name="lane", api=f"http://127.0.0.1:{self.srv.server_address[1]}", key="not-a-credential")
        return core.run_check(REGISTRY[CID], t, "run")

    def test_the_gpu_refusal_passes_and_a_plan_capped_shape_is_reported_not_run(self):
        r = self.run_check()
        self.assertEqual(r["status"], "pass", r.get("detail"))
        paths = r["metrics"]["paths"]
        self.assertEqual(paths["gpu"], "run")
        self.assertTrue(paths["shape"].startswith("not run: refused before placement"), paths)
        self.assertIn("limit_exceeded", paths["shape"])
        self.assertTrue(paths["audit"].startswith("run:"), paths)

    def test_a_shape_past_one_host_refused_503_is_reported_run(self):
        _Handler.shape = (503, RAM_503)
        r = self.run_check()
        self.assertEqual(r["status"], "pass", r.get("detail"))
        self.assertTrue(r["metrics"]["paths"]["shape"].startswith("run:"), r["metrics"]["paths"])

    def test_gpu_not_enabled_skips_with_the_answer(self):
        _Handler.gpu = (403, {"error": "GPU passthrough is not enabled for this org.", "code": "gpu_not_enabled"})
        r = self.run_check()
        self.assertEqual(r["status"], "skip")
        self.assertIn("HTTP 403 gpu_not_enabled", r["detail"])

    def test_a_429_is_retried_until_the_capacity_refusal(self):
        _Handler.gpu_first = [(429, {"error": "slow down", "code": "rate_limited"})] * 3
        r = self.run_check()
        self.assertEqual(r["status"], "pass", r.get("detail"))
        self.assertEqual(_Handler.seen.count("POST /v1/sandboxes"), 4 + 3)   # 3 x 429, the 503, 3 shape asks

    def test_a_create_still_rate_limited_at_the_deadline_skips(self):
        _Handler.gpu = (429, {"error": "slow down", "code": "rate_limited"})
        with mock.patch.object(checks_deep_account.time, "time", side_effect=itertools.chain([0.0], [1.0] * 3, itertools.repeat(100.0))):
            r = self.run_check()
        self.assertEqual(r["status"], "skip")
        self.assertIn("no decisive answer", r["detail"])
        self.assertIn("HTTP 429 rate_limited", r["detail"])

    def test_any_other_answer_fails_with_its_status_code_and_body(self):
        _Handler.gpu = (400, {"error": "cpu=1 is below the template minimum (2)", "code": "spec_below_minimum"})
        r = self.run_check()
        self.assertEqual(r["status"], "fail")
        self.assertIn("HTTP 400 spec_below_minimum", r["detail"])
        self.assertIn("below the template minimum", r["detail"])

    def test_a_503_carrying_excluded_hosts_fails(self):
        _Handler.gpu = (503, {**GPU_503, "excluded_hosts": [{"host_id": "host_1", "reason": "gpu_allocation_limit"}]})
        r = self.run_check()
        self.assertEqual(r["status"], "fail")
        self.assertIn("excluded_hosts", r["detail"])

    def test_an_audit_row_carrying_the_per_host_diagnosis_fails(self):
        _Handler.audit = (200, {"rows": [{"id": "aud_1", "metadata": {"excluded_hosts": [{"host_id": "host_1"}]}}]})
        r = self.run_check()
        self.assertEqual(r["status"], "fail")
        self.assertIn("per-host diagnosis", r["detail"])


if __name__ == "__main__":
    unittest.main()

"""files.deep.upload_cap_and_throughput reads the single-PUT cap from the API, never assumes it.

A fake files API models the two caps of putSandboxFile (apps/api/src/api/sandboxes.ts):
Bun's request-body cap B (a plain 413 before the route runs) and the host-proxy write cap W
(413 payload_too_large with max_bytes W, nothing written). Sizes are scaled down; the
relations between them are the deployments' own.
"""
import hashlib
import json
import unittest
from unittest.mock import patch

import checks_deep_files as c
from core import Fail, REGISTRY

UNIT = 64 * 1024        # stands in for 16 MiB
SID = "sbx_test"


class FakeApi:
    def __init__(self, body_cap, write_cap, writes_refused=False, bare_413=False):
        self.body_cap, self.write_cap = body_cap, write_cap
        self.writes_refused, self.bare_413 = writes_refused, bare_413
        self.files = {}
        self.puts = []

    def http(self, ctx, method, path, data=None, headers=None, timeout=60, **_):
        if method == "GET" and path == "/v1/volumes/limits":
            return 200, json.dumps({"max_request_body_bytes": self.body_cap}).encode(), {}, 1.0
        fpath = path.split("path=", 1)[1].split("&", 1)[0] if "path=" in path else ""
        if method == "PUT":
            n = len(data)
            self.puts.append(n)
            if n > self.body_cap:
                # Bun.serve's maxRequestBodySize (server.ts) cuts it before any route: 413 with an EMPTY body.
                # 2026-11-12 lane: 200 MiB and 1 TiB declared -> 413 b''. #3291's fake answered JSON here, its
                # test passed, and the real check failed on every lane head.
                return 413, b"", {}, 1.0
            if n > self.write_cap:
                if self.writes_refused:
                    self.files[fpath] = data
                body = b"too big" if self.bare_413 else json.dumps(
                    {"error": "file too large", "code": "payload_too_large", "max_bytes": self.write_cap}).encode()
                return 413, body, {}, 1.0
            self.files[fpath] = data
            return 200, json.dumps({"ok": True, "size": n}).encode(), {}, 1.0
        if method == "GET" and "/files?" in path:
            if fpath in self.files:
                return 200, self.files[fpath], {}, 1.0
            return 404, json.dumps({"error": "not found", "code": "path_not_found"}).encode(), {}, 1.0
        raise AssertionError(f"unexpected {method} {path}")

    def guest_sha(self, ctx, sid, path):
        return hashlib.sha256(self.files[path]).hexdigest() if path in self.files else ""


class Ctx:
    def __init__(self):
        self.metrics, self.times, self.notes = {}, {}, []

    def metric(self, k, v):
        self.metrics[k] = v

    def time(self, k, v):
        self.times[k] = v

    def note(self, m):
        self.notes.append(m)


class UploadCap(unittest.TestCase):
    def run_check(self, api):
        ctx = Ctx()
        with patch.object(c, "UPLOAD_CAP", UNIT), patch.object(c, "_http", api.http), \
             patch.object(c, "_guest_sha", api.guest_sha), patch.object(c, "_box", lambda ctx: SID), \
             patch.object(c.os, "urandom", lambda n: bytes([n % 251]) * n):
            c.upload_cap(ctx)
        # Nothing the check proves may rest on a body Bun cuts: that answer is not the route's.
        self.assertLessEqual(max(api.puts), api.body_cap, "a PUT past the request-body cap")
        return ctx

    def test_registered_heavy(self):
        chk = REGISTRY["files.deep.upload_cap_and_throughput"]
        self.assertEqual(chk.cost, "heavy")
        self.assertIn("read from the API", chk.doc)

    def test_default_cap_16mib_less_header_room(self):
        api = FakeApi(body_cap=8 * UNIT, write_cap=UNIT - 4096)
        ctx = self.run_check(api)
        self.assertEqual(ctx.metrics["put_cap_bytes"], UNIT - 4096)
        self.assertNotIn("exactly_cap_status", ctx.metrics)  # the 16 MiB - 4 KiB round trip is the cap
        self.assertEqual(api.puts[-1], UNIT - 4096 + 1)      # cap + 1 was sent and refused
        self.assertNotIn("/root/up/over.bin", api.files)

    def test_prod_cap_body_cap_less_header_room(self):
        # prod: PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES = PT_MAX_REQUEST_BODY_BYTES = 128 MiB (#1067).
        # The old check failed here: 16 MiB + 1 is written (HTTP 200), not refused.
        api = FakeApi(body_cap=8 * UNIT, write_cap=8 * UNIT - 4096)
        ctx = self.run_check(api)
        self.assertEqual(ctx.metrics["put_cap_bytes"], 8 * UNIT - 4096)
        self.assertEqual(ctx.metrics["exactly_cap_status"], 200)
        self.assertEqual(len(api.files["/root/up/exact.bin"]), 8 * UNIT - 4096)
        self.assertEqual(api.puts[-1], 8 * UNIT - 4096 + 1)

    def test_write_cap_at_or_past_body_cap(self):
        api = FakeApi(body_cap=8 * UNIT, write_cap=16 * UNIT)
        ctx = self.run_check(api)
        self.assertEqual(ctx.metrics["put_cap_bytes"], 8 * UNIT)
        self.assertTrue(ctx.notes and "cap + 1 is not sent" in ctx.notes[0])
        self.assertLessEqual(max(api.puts), 8 * UNIT)        # never a body Bun cuts

    def test_cap_under_the_promised_floor_fails(self):
        api = FakeApi(body_cap=8 * UNIT, write_cap=UNIT - 8192)
        with self.assertRaisesRegex(Fail, "under the"):
            self.run_check(api)

    def test_refused_write_that_still_lands_fails(self):
        api = FakeApi(body_cap=8 * UNIT, write_cap=8 * UNIT - 4096, writes_refused=True)
        with self.assertRaisesRegex(Fail, "still created the file"):
            self.run_check(api)

    def test_bun_refusal_is_not_a_machine_code(self):
        # The refusal Bun gives past the body cap carries no code: the check must never take it for the route's.
        with self.assertRaisesRegex(Fail, "without a machine code"):
            c._refused(413, b"", 413, "a PUT past the body cap")

    def test_413_without_machine_code_fails(self):
        api = FakeApi(body_cap=8 * UNIT, write_cap=UNIT - 4096, bare_413=True)
        with self.assertRaisesRegex(Fail, "without a machine code"):
            self.run_check(api)


if __name__ == "__main__":
    unittest.main()

"""files.read_gzip run end to end against a fake control plane: one that answers a read taking gzip with a
gzip member of the window (Content-Encoding: gzip, Vary: Accept-Encoding, no Content-Length) and a plain
read plain passes; one that answers plain (a host agent without the encoding), one whose member decodes
to other bytes, one that keeps Content-Length beside gzip, one whose member is not smaller than the bytes
and one that answers a read not taking gzip with gzip fail. Org B's filesReadGzip is put back (unset when
it had none, its old value otherwise) on every path; without the keys the check skips untouched."""
import contextlib
import gzip
import os
import tempfile
import unittest
import urllib.parse
from unittest import mock

import checks_files_read_gzip as c
from core import REGISTRY, Fail, Skip

MiB = 1024 * 1024


class FakeCP:
    """`mode`: "ok" (this change), "plain" (the host agent predates it), "wrong" (decodes to other bytes),
    "length" (gzip with Content-Length), "nolength" (gzip without x-pt-content-length), "stored" (a member as large as the bytes), "always" (gzip even
    when the read does not take it). `old`: org B's filesReadGzip before the check."""

    def __init__(self, mode="ok", old=None):
        self.mode, self.old = mode, old
        self.setting, self.file, self.patches, self.deleted = old, None, [], []

    def raw(self, ctx, method, path, data=None, auth=True, timeout=60, headers=None, response_headers=None, **kw):
        headers = headers or {}
        if response_headers is not None:
            response_headers.clear()
        u = urllib.parse.urlparse(path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == "/v1/me":
            return 200, b'{"orgId": "org_B"}'
        if u.path == "/internal/admin/org-overrides/org_B":
            import json
            body = json.loads(data)
            self.patches.append(body)
            if "set" in body:
                old, self.setting = self.setting, body["set"]["filesReadGzip"]
                return 200, json.dumps({"old": {"filesReadGzip": old} if old is not None else {}}).encode()
            self.setting = None
            return 200, b"{}"
        if method == "POST" and u.path == "/v1/sandboxes":
            return 201, b'{"id": "sbx_G", "state": "running"}'
        if method == "DELETE" and u.path == "/v1/sandboxes/sbx_G":
            self.deleted.append("sbx_G")
            return 200, b"{}"
        if u.path == "/v1/sandboxes/sbx_G/files":
            if method == "PUT":
                self.file = data
                return 200, b'{"ok": true}'
            if method == "DELETE":
                return 200, b"{}"
            off, lim = int(q["offset"]), int(q["limit"])
            win = self.file[off:off + lim]
            h = {"content-type": "application/octet-stream", "x-total-bytes": str(len(self.file)),
                 "x-pt-eof": "true" if off + lim >= len(self.file) else "false", "vary": "accept-encoding"}
            takes = "gzip" in headers.get("Accept-Encoding", "")
            if (self.setting and takes and self.mode != "plain") or self.mode == "always":
                if self.mode == "wrong":
                    win = win[:-1] + b"!"
                level = 0 if self.mode == "stored" else 1
                body = gzip.compress(win, compresslevel=level)
                h["content-encoding"] = "gzip"
                if self.mode != "nolength":
                    h["x-pt-content-length"] = str(len(win))
                if self.mode == "length":
                    h["content-length"] = str(len(body))
            else:
                body = win
                h["content-length"] = str(len(win))
            if response_headers is not None:
                response_headers.update(h)
            return 206, body
        raise AssertionError(f"unexpected {method} {path}")


class Ctx:
    def __init__(self, admin, other):
        self.t = type("T", (), {"meta": {"admin_key_file": admin, "other_key_file": other}, "template": "pt-base"})()
        self.run_id = "RUN1"
        self.metrics = {}

    def metric(self, name, value):
        self.metrics[name] = value


class ReadGzipCheck(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.admin = os.path.join(self.dir.name, "admin.key")
        self.other = os.path.join(self.dir.name, "other.key")
        for p in (self.admin, self.other):
            with open(p, "w") as f:
                f.write("k\n")

    def tearDown(self):
        self.dir.cleanup()

    def run_check(self, cp, admin=True):
        ctx = Ctx(self.admin if admin else "/nonexistent", self.other)
        with contextlib.ExitStack() as st:
            st.enter_context(mock.patch.object(c.g, "raw", cp.raw))
            st.enter_context(mock.patch.object(c, "request_pause", lambda *a, **k: None))
            st.enter_context(mock.patch.dict(os.environ, {"GIGA_OTHER_KEY": ""}))
            REGISTRY["files.read_gzip"].fn(ctx)
        return ctx

    def test_registered(self):
        chk = REGISTRY["files.read_gzip"]
        self.assertEqual((chk.category, chk.kind, chk.cost), ("files", "correctness", "heavy"))

    def test_passes_and_unsets_the_setting_it_added(self):
        cp = FakeCP("ok")
        ctx = self.run_check(cp)
        self.assertLess(ctx.metrics["read_wire_ratio"], c.MAX_WIRE_RATIO)
        self.assertGreater(ctx.metrics["read_64mib_gzip_MBps"], 0)
        self.assertEqual(cp.patches, [{"set": {"filesReadGzip": True}}, {"unset": ["filesReadGzip"]}])
        self.assertIsNone(cp.setting)
        self.assertEqual(cp.deleted, ["sbx_G"])

    def test_puts_back_an_old_value(self):
        cp = FakeCP("ok", old=False)
        self.run_check(cp)
        self.assertEqual(cp.patches[-1], {"set": {"filesReadGzip": False}})
        self.assertIs(cp.setting, False)

    def test_fails_on_a_wrong_answer(self):
        for mode, words in (("plain", "content-encoding"), ("wrong", "differ"), ("length", "content-length"),
                            ("stored", "on the wire"), ("always", "not taking gzip"),
                            ("nolength", "x-pt-content-length")):
            with self.subTest(mode=mode):
                cp = FakeCP(mode)
                with self.assertRaises(Fail) as e:
                    self.run_check(cp)
                self.assertIn(words, str(e.exception))
                self.assertEqual(cp.patches[-1], {"unset": ["filesReadGzip"]})
                self.assertEqual(cp.deleted, ["sbx_G"])

    def test_skips_without_the_operator_key(self):
        cp = FakeCP("ok")
        with self.assertRaises(Skip):
            self.run_check(cp, admin=False)
        self.assertEqual(cp.patches, [])


if __name__ == "__main__":
    unittest.main()

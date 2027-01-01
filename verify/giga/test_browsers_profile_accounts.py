"""Local oracle for checks_browsers_profile_accounts: each check passes against a fake API that keeps the
contract, and fails against one without it (main before the change: no external_id field, no hold on a
profile) or one whose racing creates make two profiles. It does not replace the live checks."""
import contextlib
import json
import os
import tempfile
import threading
import unittest
import urllib.parse
from unittest import mock

import checks_browsers_profile_accounts as c
from core import Fail, Skip


class FakeApi:
    """POST/GET/PATCH/DELETE /v1/browsers/profiles and the admin org-override PATCH, in memory."""

    def __init__(self, *, has_field=True, converges=True, granted=False):
        self.has_field, self.converges, self.granted = has_field, converges, granted
        self.rows, self.n, self.lock = {}, 0, threading.Lock()
        self.patches = []

    def _view(self, r, created=None):
        v = dict(r)
        if created is not None:
            v["created"] = created
        return v

    def handle(self, method, path, body, headers):
        u = urllib.parse.urlparse(path)
        q = urllib.parse.parse_qs(u.query, keep_blank_values=True)
        if u.path == "/v1/me":
            return 200, {"orgId": "org_1"}
        if u.path == "/v1/browsers":
            return 200, {"rows": [], "total": 0}
        if u.path == "/internal/admin/org-overrides/org_1":
            if (headers or {}).get("Authorization") != "Bearer op-key":
                return 401, {"error": "unauthorized"}
            self.patches.append(body)
            old = {"browserAccounts": self.granted} if self.granted else {}
            self.granted = bool((body.get("set") or {}).get("browserAccounts"))
            return 200, {"ok": True, "old": old}
        if not self.has_field and ((body or {}).get("external_id") is not None or "external_id" in q):
            return 400, {"error": 'body: Unrecognized key: "external_id"', "code": "bad_request"}
        if ((body or {}).get("external_id") is not None or "external_id" in q) and not self.granted:
            return 403, {"error": "off", "code": c.OFF}
        if u.path == "/v1/browsers/profiles" and method == "GET":
            xid = q["external_id"][0]
            rows = [r for r in self.rows.values() if r["external_id"] == xid]
            return 200, {"rows": rows, "total": len(rows), "has_more": False}
        if u.path == "/v1/browsers/profiles" and method == "POST":
            xid = body.get("external_id")
            with self.lock:
                hit = next((r for r in self.rows.values() if xid and r["external_id"] == xid), None) if self.converges else None
                if hit:
                    return 200, self._view(hit, False)
                self.n += 1
                r = {"id": f"bpf_{self.n}", "name": body.get("name") or xid, "external_id": xid,
                     "exportable": body.get("exportable", True), "metadata": body.get("metadata") or {}}
                self.rows[r["id"]] = r
            return 201, self._view(r, True if xid else None)
        pid = u.path.rsplit("/", 1)[-1]
        if method == "PATCH":
            xid = body.get("external_id")
            held = next((r for r in self.rows.values() if xid and r["external_id"] == xid and r["id"] != pid), None)
            if held:
                return 409, {"error": "taken", "code": "external_id_taken", "profile_id": held["id"]}
            self.rows[pid]["external_id"] = xid
            return 200, self._view(self.rows[pid])
        if method == "DELETE":
            self.rows.pop(pid, None)
            return 200, {"id": pid, "deleted": True}
        return 404, {"error": "not faked"}


class Ctx:
    def __init__(self, api, key_file):
        self.api, self.metrics = api, {}
        self.t = type("T", (), {"meta": {"admin_key_file": key_file} if key_file else {}})()

    def req(self, method, path, body=None, retry_503=True, headers=None, timeout=60):
        code, b = self.api.handle(method, path, json.loads(json.dumps(body)) if body is not None else None, headers)
        return code, b, {}

    def metric(self, name, value):
        self.metrics[name] = value

    def time(self, name, ms):
        self.metrics[f"{name}_ms"] = ms

    def note(self, msg):
        pass

    @contextlib.contextmanager
    def cleanup_phase(self, *, timeout=None):
        yield


class ExternalIdCheck(unittest.TestCase):
    def setUp(self):
        fd, self.key = tempfile.mkstemp()
        os.write(fd, b"op-key\n")
        os.close(fd)
        for p in (mock.patch.object(c, "SETTLE_S", 5), mock.patch.object(c.time, "sleep", lambda s: None)):
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        os.unlink(self.key)

    def test_passes_on_the_contract_grants_then_puts_the_grant_back(self):
        api = FakeApi()
        ctx = Ctx(api, self.key)
        c._external_id(ctx)
        self.assertEqual(ctx.metrics["racing_creates_answered_one_id"], "5/5")
        self.assertTrue(ctx.metrics["refused_without_grant"])
        self.assertEqual(api.patches, [{"set": {"browserAccounts": True}}, {"unset": ["browserAccounts"]}])
        self.assertEqual(api.rows, {})

    def test_already_granted_changes_no_grant(self):
        api = FakeApi(granted=True)
        c._external_id(Ctx(api, None))
        self.assertEqual(api.patches, [])

    def test_fails_without_the_field(self):
        with self.assertRaises(Fail) as e:
            c._external_id(Ctx(FakeApi(has_field=False), self.key))
        self.assertIn("wanted 403", str(e.exception))

    def test_fails_when_racing_creates_make_two_profiles(self):
        api = FakeApi(converges=False)
        with self.assertRaises(Fail):
            c._external_id(Ctx(api, self.key))
        # The grant is put back even on a failure.
        self.assertEqual(api.patches[-1], {"unset": ["browserAccounts"]})

    def test_skips_without_grant_or_operator_credential(self):
        with self.assertRaises(Skip):
            c._external_id(Ctx(FakeApi(), None))


class FakeBrowsersApi:
    """Profiles, browsers with an exclusive hold, usage.final and the billing feed, in memory."""

    def __init__(self, *, holds=True, profile_usage=True):
        self.holds, self.n, self.holder, self.deleted = holds, 0, {}, set()
        self.browsers, self.profile_usage = {}, profile_usage

    def handle(self, method, path, body, headers):
        u = urllib.parse.urlparse(path)
        if u.path == "/v1/me":
            return 200, {"orgId": "org_1"}
        if u.path == "/v1/browsers/profiles" and method == "GET":
            return 200, {"rows": [], "total": 0, "has_more": False}
        if u.path == "/v1/browsers/profiles" and method == "POST":
            self.n += 1
            return 201, {"id": f"bpf_{self.n}"}
        if u.path.startswith("/v1/browsers/profiles/") and u.path.endswith("/usage"):
            pid = u.path.split("/")[-2]
            if not self.profile_usage:
                return 404, {"error": "not found"}
            mine = [b for b in self.browsers.values() if b["profile_id"] == pid]
            return 200, {"profile_id": pid, "estimate": True, "browsers": len(mine), "egress_bytes": 2048 * len(mine), "residential_bytes": 0}
        if u.path.startswith("/v1/browsers/profiles/"):
            pid = u.path.rsplit("/", 1)[-1]
            return 200, ({"id": pid, "deleted": True} if method == "DELETE" else {"id": pid, "exclusive_browser_id": self.holder.get(pid)})
        if u.path == "/v1/browsers" and method == "POST":
            pid = body.get("profile_id")
            if self.holds and pid and self.holder.get(pid):
                return 409, {"error": "held", "code": "profile_in_use", "browser_id": self.holder[pid]}
            self.n += 1
            bid, sid = f"brw_{self.n}", f"sbx_{self.n}"
            self.browsers[bid] = {"sid": sid, "metadata": body.get("metadata") or {}, "profile_id": pid}
            if self.holds and body.get("exclusive"):
                self.holder[pid] = bid
            return 201, {"id": bid, "sandbox_id": sid, "status": "running", "cdp_url": "wss://x"}
        if u.path == "/v1/billing/events":
            return 200, {"events": [{"id": "be_1", "sandbox_id": b["sid"], "browser": {"id": bid, "metadata": b["metadata"], "profile_id": b["profile_id"]}}
                                    for bid, b in self.browsers.items()], "next_cursor": None}
        if u.path.startswith("/v1/browsers/brw_"):
            bid = u.path.rsplit("/", 1)[-1]
            if method == "DELETE":
                self.deleted.add(bid)
                self.holder = {k: v for k, v in self.holder.items() if v != bid}
                return 200, {"id": bid, "status": "deleted"}
            return 200, {"id": bid, "usage": {"final": bid in self.deleted, "egress_bytes": 2048, "residential_bytes": 0}}
        return 404, {"error": "not faked"}


class BrowserCtx(Ctx):
    def __init__(self, api):
        super().__init__(api, None)
        self.adopted = []

    def reserve(self):
        pass

    def adopt(self, sid):
        self.adopted.append(sid)


class ExclusiveCheck(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(c.time, "sleep", lambda s: None)
        p.start()
        self.addCleanup(p.stop)

    def test_passes_on_the_contract(self):
        ctx = BrowserCtx(FakeBrowsersApi())
        c._exclusive(ctx)
        self.assertEqual(ctx.metrics["browser_charges_named"], 1)
        self.assertIn("usage_final_after_delete_s", ctx.metrics)
        self.assertEqual(ctx.metrics["profile_usage_browsers"], 1)

    def test_fails_without_the_profile_usage(self):
        with self.assertRaises(Fail) as e:
            c._exclusive(BrowserCtx(FakeBrowsersApi(profile_usage=False)))
        self.assertIn("/usage -> 404", str(e.exception))

    def test_fails_without_the_hold(self):
        with self.assertRaises(Fail) as e:
            c._exclusive(BrowserCtx(FakeBrowsersApi(holds=False)))
        self.assertIn("exclusive_browser_id", str(e.exception))


if __name__ == "__main__":
    unittest.main()

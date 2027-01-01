"""snapshot.from_snapshot_running (checks_snapshot_restore.py) turns the org's one-trip clone report on with the
operator key and must put back what was stored, and remove a snapshot a failure left, without hiding why the
check failed. Offline: the admin API is faked at gutil.raw, the rest at the ctx. unittest only (the guard runner
has no pytest)."""
import json
import os
import tempfile
import types
import unittest
from unittest import mock

import checks_snapshot_restore as cr
import core


class FakeAdmin:
    def __init__(self, stored=None, restore_ok=True, first_lost=False):
        self.stored, self.restore_ok, self.first_lost, self.patches = stored or {}, restore_ok, first_lost, []

    def raw(self, ctx, method, path, data=None, headers=None, timeout=60, auth=True, absolute=False, retry_429=True):
        self.patches.append(json.loads(data))
        if len(self.patches) == 1:
            if self.first_lost:
                raise TimeoutError("the answer was lost")
            return 200, json.dumps({"old": self.stored}).encode()
        return (200, b'{"old": {}}') if self.restore_ok else (503, b'{"error": "unavailable"}')


class Restore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        key = os.path.join(self.tmp.name, "admin.key")
        with open(key, "w") as f:
            f.write("ADMINKEY\n")
        self.metrics, self.calls = {}, []
        self.restore_answer = (503, {"error": "boom"}, 1.0)

        def req(method, path, body=None, timeout=None, **k):
            self.calls.append((method, path))
            if path == "/v1/me":
                return 200, {"orgId": "org_x"}, 1.0
            if method == "POST" and path.endswith("/snapshot"):
                return 200, {"id": "snap_1"}, 1.0
            if method == "GET" and path.endswith("/snapshots"):
                return 200, [{"id": "snap_1"}], 1.0
            if path.startswith("/v1/sandboxes/from-snapshot"):
                return self.restore_answer
            return 200, {}, 1.0
        self.ctx = types.SimpleNamespace(
            t=types.SimpleNamespace(meta={"admin_key_file": key}), run_id="r1", req=req,
            create=lambda: ("sbx_src", 1.0), exec=lambda sid, cmd: ("", 0, 1.0),
            reserve=lambda n=1: None, adopt=lambda sid: None, delete=lambda sid: 200,
            time=lambda name, ms: None, metric=self.metrics.__setitem__)
        p = mock.patch.object(cr, "request_pause", lambda ctx, s: None)
        p.start()
        self.addCleanup(p.stop)

    def run_check(self, api):
        p = mock.patch.object(cr.g, "raw", api.raw)
        p.start()
        self.addCleanup(p.stop)
        return cr.from_snapshot_running(self.ctx)

    def test_a_failure_puts_nothing_stored_back_as_nothing_and_removes_the_snapshot(self):
        api = FakeAdmin()
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("from-snapshot #1 -> 503", str(e.exception))
        self.assertEqual(api.patches, [{"set": {f: True for f in cr.FIELDS}}, {"unset": list(cr.FIELDS)}])
        self.assertIn(("DELETE", "/v1/sandboxes/snapshots/snap_1"), self.calls)

    def test_stored_values_are_put_back_as_they_were(self):
        api = FakeAdmin(stored={"completePipelined": True, "completePipelinedClone": False})
        with self.assertRaises(core.Fail):
            self.run_check(api)
        self.assertEqual(api.patches[-1], {"set": {"completePipelined": True, "completePipelinedClone": False}})

    def test_a_lost_answer_to_the_first_patch_is_still_put_back(self):
        api = FakeAdmin(first_lost=True)
        with self.assertRaises(TimeoutError):
            self.run_check(api)
        self.assertEqual(api.patches[-1], {"unset": list(cr.FIELDS)})

    def test_a_failed_put_back_does_not_hide_the_checks_own_failure(self):
        api = FakeAdmin(restore_ok=False)
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("from-snapshot #1", str(e.exception))
        self.assertIn("503", self.metrics["restore_failed"])

    def test_without_the_operator_key_it_changes_no_setting(self):
        self.ctx.t.meta = {}
        api = FakeAdmin()
        with self.assertRaises(core.Fail):
            self.run_check(api)
        self.assertEqual(api.patches, [])
        self.assertEqual(self.metrics["one_trip_clone"], "org default (no operator key)")


if __name__ == "__main__":
    unittest.main()

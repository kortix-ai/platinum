"""snapshot.durable_outlives_sandbox (checks_snapshots_durable.py) turns the org's durableSnapshots on with
the operator key and must put back what was stored, after any failure, without hiding why the check
failed. Offline: the admin API is faked at gutil.raw, the rest at the ctx. unittest only (the guard runner
has no pytest)."""
import json
import os
import tempfile
import types
import unittest
from unittest import mock

import checks_snapshots_durable as cd
import core


class FakeAdmin:
    def __init__(self, stored=None, restore_ok=True):
        self.stored, self.restore_ok, self.patches = stored, restore_ok, []

    def raw(self, ctx, method, path, data=None, headers=None, timeout=60, auth=True, absolute=False, retry_429=True):
        body = json.loads(data)
        self.patches.append(body)
        if len(self.patches) == 1:
            old = {} if self.stored is None else {cd.FIELD: self.stored}
            return 200, json.dumps({"old": old}).encode()
        return (200, b'{"old": {}}') if self.restore_ok else (503, b'{"error": "unavailable"}')


class Restore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        key = os.path.join(self.tmp.name, "admin.key")
        with open(key, "w") as f:
            f.write("ADMINKEY\n")
        self.metrics = {}

        def create():
            raise core.Fail("no capacity for the check's sandbox")
        self.ctx = types.SimpleNamespace(
            t=types.SimpleNamespace(meta={"admin_key_file": key}), run_id="r1",
            req=lambda *a, **k: (200, {"orgId": "org_x"}, 1.0), create=create,
            metric=self.metrics.__setitem__)
        p = mock.patch.object(cd, "request_pause", lambda ctx, s: None)
        p.start()
        self.addCleanup(p.stop)

    def run_check(self, api):
        p = mock.patch.object(cd.g, "raw", api.raw)
        p.start()
        self.addCleanup(p.stop)
        return cd.durable_outlives_sandbox(self.ctx)

    def test_nothing_stored_is_put_back_as_nothing_after_a_failure(self):
        api = FakeAdmin(stored=None)
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("no capacity", str(e.exception))
        self.assertEqual(api.patches, [{"set": {cd.FIELD: True}}, {"unset": [cd.FIELD]}])

    def test_a_stored_value_is_put_back_as_it_was(self):
        api = FakeAdmin(stored=False)
        with self.assertRaises(core.Fail):
            self.run_check(api)
        self.assertEqual(api.patches[-1], {"set": {cd.FIELD: False}})

    def test_a_failed_restore_does_not_hide_the_checks_own_failure(self):
        api = FakeAdmin(restore_ok=False)
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("no capacity", str(e.exception))
        self.assertIn("503", self.metrics["restore_failed"])

    def test_without_the_operator_key_it_is_a_skip_and_changes_nothing(self):
        self.ctx.t.meta = {}
        api = FakeAdmin()
        with self.assertRaises(core.Skip):
            self.run_check(api)
        self.assertEqual(api.patches, [])


if __name__ == "__main__":
    unittest.main()

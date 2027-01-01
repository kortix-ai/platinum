"""exec.long_command_streams (checks_exec.py) turns the org's execLongStream on with the operator key and
must put it back without hiding why the check failed: a failed restore is recorded and the check's own
failure propagates, and a successful restore is followed by a pause so the serial checks after it do not
run under the setting. Offline: the API is faked at gutil.raw. unittest only (the guard runner has no pytest)."""
import json
import os
import tempfile
import types
import unittest
from unittest import mock

import checks_exec as ce
import core


class FakeAPI:
    def __init__(self, exec_answer, restore_ok=True):
        self.exec_answer = exec_answer
        self.restore_ok = restore_ok
        self.patches = []

    def raw(self, ctx, method, path, data=None, headers=None, timeout=60, auth=True, absolute=False,
            retry_429=True, response_headers=None):
        if method == "PATCH":
            body = json.loads(data)
            self.patches.append(body)
            if "set" in body and body["set"].get(ce.LONG_FIELD) is True:
                return 200, json.dumps({"old": {}, "value": {}, "entry": {}}).encode()
            return (200, b'{"old": {}}') if self.restore_ok else (503, b'{"error": "unavailable"}')
        code, hdrs, body = self.exec_answer
        if response_headers is not None:
            response_headers.update(hdrs)
        return code, body


STREAMED_OK = (200, {"x-pt-exec-streamed": "1"}, b'  {"result": {"ok": true, "stdout": "done\\n", "exit_code": 0}}')
CLAMPED = (200, {}, b'{"result": {"ok": false, "exit_code": -1, "error": "timeout", "timed_out": true}, "timeout_ms": 85000}')


class LongCommandStreamsRestore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        key = os.path.join(self.tmp.name, "admin.key")
        with open(key, "w") as f:
            f.write("ADMINKEY\n")
        self.metrics, self.notes, self.pauses = {}, [], []
        self.ctx = types.SimpleNamespace(
            t=types.SimpleNamespace(api="http://t", key="k", meta={"admin_key_file": key}),
            req=lambda *a, **k: (200, {"orgId": "org_x"}, 1.0), create=lambda: ("sbx_1", 1.0),
            note=self.notes.append, time=lambda *a: None, metric=self.metrics.__setitem__,
            metrics=self.metrics, notes=self.notes)
        clock = iter([0.0, 101.0])
        for target, value in (
            ("request_pause", lambda ctx, s: self.pauses.append(s)),
            ("CONFIG_SETTLE_S", 0),
            ("time", types.SimpleNamespace(time=lambda: next(clock), monotonic=lambda: 0.0)),
        ):
            p = mock.patch.object(ce, target, value)
            p.start()
            self.addCleanup(p.stop)

    def run_check(self, api):
        p = mock.patch.object(ce.g, "raw", api.raw)
        p.start()
        self.addCleanup(p.stop)
        return ce.long_command_streams(self.ctx)

    def test_a_failed_restore_does_not_mask_the_checks_own_failure(self):
        api = FakeAPI(CLAMPED, restore_ok=False)
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("x-pt-exec-streamed", str(e.exception))      # the check's own failure, not the restore's
        self.assertIn("503", self.metrics["restore_failed"])
        self.assertEqual(api.patches[-1], {"unset": [ce.LONG_FIELD]})

    def test_a_failed_restore_after_a_pass_is_the_failure(self):
        api = FakeAPI(STREAMED_OK, restore_ok=False)
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("org-overrides", str(e.exception))
        self.assertEqual(self.pauses, [0])                          # no settle pause after a restore that failed

    def test_the_restore_is_followed_by_a_pause(self):
        api = FakeAPI(STREAMED_OK)
        self.run_check(api)
        self.assertEqual(api.patches, [{"set": {ce.LONG_FIELD: True}}, {"unset": [ce.LONG_FIELD]}])
        self.assertEqual(self.pauses, [0, ce.RESTORE_SETTLE_S])
        self.assertGreaterEqual(ce.RESTORE_SETTLE_S, 20)           # past one app_config refresh (20 s)


if __name__ == "__main__":
    unittest.main()

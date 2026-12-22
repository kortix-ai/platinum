"""Local tests for checks_sandbox_events_db_wake: the registered check run end to end against a fake control plane.
They do not replace the live check (the lane's per-PR dynamic run and the pre-prod gate)."""
import os
import re
import tempfile
import types
import unittest

import checks_sandbox_events_db_wake as c
from core import REGISTRY, Fail, Skip

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
ADMIN_TS = os.path.join(ROOT, "apps", "api", "src", "api", "admin.ts")


class FakeCP:
    """A control plane whose creates send `per_create` event keys while the flag is on (0: the sending not wired)."""

    def __init__(self, per_create=3, was=False, on=True, healthy=True, failing=0):
        f = tempfile.NamedTemporaryFile("w", delete=False)
        f.write("operator-key")
        f.close()
        self.t = types.SimpleNamespace(meta={"admin_key_file": f.name})
        self.per_create, self.flag, self.on, self.healthy, self.failing = per_create, was, on, healthy, failing
        self.sent = self.notifies = self.send_failed = 0
        self.calls, self.metrics, self.made, self.deleted = [], {}, [], []

    def req(self, method, path, body=None, **kw):
        self.calls.append((method, path, body))
        if path == "/internal/admin/db-wake":
            return 200, {"on": self.on, "healthy": self.healthy, "stats": {"sendFailed": self.send_failed},
                         "sandboxEvents": {"keysSent": self.sent, "notifies": self.notifies}}, None
        if path == "/internal/admin/config.json":
            return 200, {"config": [{"key": c.FLAG, "value": self.flag}]}, None
        if path == f"/internal/admin/config/{c.FLAG}":
            self.flag = True if method == "PUT" and (body or {}).get("value") is True else False
            return 200, {}, None
        return 404, {}, None

    def create(self, **kw):
        sid = f"sbx_fake{len(self.made)}"
        self.made.append(sid)
        if self.flag:
            self.sent += self.per_create
            self.notifies += 1 if self.per_create else 0
            self.send_failed += self.failing
        return (sid,)

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        return ("up\n",)

    def delete(self, sid):
        self.deleted.append(sid)

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, msg):
        pass


def run(cp):
    fn = getattr(c.sandbox_events_db_wake, "__wrapped__", c.sandbox_events_db_wake)
    fn(cp)


class EventsDbWakeCheck(unittest.TestCase):
    def setUp(self):
        self._settle = c.SETTLE_S
        c.SETTLE_S = 0.2

    def tearDown(self):
        c.SETTLE_S = self._settle

    def test_registered(self):
        self.assertIn("ops.sandbox_events_db_wake", REGISTRY)
        self.assertTrue(REGISTRY["ops.sandbox_events_db_wake"].serial)

    def test_flag_and_route_are_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'boolean', default: false", f.read())
        with open(ADMIN_TS) as f:
            self.assertTrue(re.search(r"\.get\('/db-wake'", f.read()))

    def test_passes_when_events_go_out_and_puts_the_flag_back(self):
        cp = FakeCP()
        run(cp)
        self.assertEqual(cp.metrics["events_db_wake_creates"], c.CREATES)
        self.assertEqual(cp.metrics["events_db_wake_keys_sent"], 3 * c.CREATES)
        self.assertEqual(cp.made, cp.deleted)
        self.assertFalse(cp.flag)
        self.assertEqual(cp.calls[-1][:2], ("DELETE", f"/internal/admin/config/{c.FLAG}"))

    def test_a_target_that_runs_with_the_flag_keeps_it(self):
        cp = FakeCP(was=True)
        run(cp)
        self.assertTrue(cp.flag)
        self.assertEqual(cp.calls[-1][:2], ("PUT", f"/internal/admin/config/{c.FLAG}"))

    def test_fails_when_no_event_goes_out(self):
        """The sending not wired (server.ts without installSandboxEventsDbWake, or the flag not read): Fail."""
        cp = FakeCP(per_create=0)
        with self.assertRaises(Fail) as e:
            run(cp)
        self.assertIn("no sandbox event went out", str(e.exception))
        self.assertFalse(cp.flag)

    def test_fails_when_a_notify_fails_or_the_listener_is_deaf(self):
        with self.assertRaises(Fail):
            run(FakeCP(failing=1))
        with self.assertRaises(Fail):
            run(FakeCP(healthy=False))

    def test_skips_without_a_listener_or_an_operator_key(self):
        with self.assertRaises(Skip):
            run(FakeCP(on=False))
        cp = FakeCP()
        cp.t.meta = {}
        with self.assertRaises(Skip):
            run(cp)


if __name__ == "__main__":
    unittest.main()

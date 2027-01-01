"""checks_db_stall_overflow against a fake API: the switch is read, flipped only off production, always put back,
and a process that never applies it (or an API without it) fails."""
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

import checks_db_stall_overflow as m
from core import Fail, Skip


class FakeApi:
    def __init__(self, has_switch=True, follows=True, stored=None, lag=1):
        self.has_switch, self.follows, self.lag = has_switch, follows, lag
        self.stored = stored            # the value in app_config, None = default
        self.applied = bool(stored)     # what the process applied
        self.polls_since_change = 0
        self.calls = []

    def value(self):
        return bool(self.stored)

    def req(self, method, path, body=None, timeout=60, retry_503=True, raw=False, headers=None, **_):
        self.calls.append((method, path, body))
        if path == "/internal/admin/config.json":
            rows = [{"key": "other", "value": 1}]
            if self.has_switch:
                rows.append({"key": m.KEY, "type": "boolean", "default": False, "value": self.value(),
                             "source": "db" if self.stored is not None else "default"})
            return 200, {"config": rows}, 5
        if path == "/metrics":
            self.polls_since_change += 1
            if self.follows and self.polls_since_change > self.lag:
                self.applied = self.value()
            if not self.has_switch:
                return 200, b"aec_hosts_total 2\n", 5
            text = (f"platinum_db_stall_overflow_enabled {int(self.applied)}\n"
                    f"platinum_db_stall_overflow_max 4\n"
                    'platinum_db_acquire_statements_total{pool="request",outcome="overflowed"} 0\n')
            return 200, text.encode(), 5
        if path == f"/internal/admin/config/{m.KEY}":
            if method == "PUT":
                self.stored = body["value"]
            elif method == "DELETE":
                self.stored = None
            self.polls_since_change = 0
            return 200, {"ok": True}, 5
        if path.startswith("/v1/sandboxes"):
            return 200, {"data": []}, 12
        raise AssertionError(f"unexpected {method} {path}")


def ctx_for(test, api, name="lane", admin=True, api_url="https://lane.example"):
    meta = {}
    if admin:
        f = tempfile.NamedTemporaryFile("w", delete=False)
        f.write("operator-token")
        f.close()
        test.addCleanup(os.unlink, f.name)
        meta["admin_key_file"] = f.name
    metrics = {}
    ctx = SimpleNamespace(t=SimpleNamespace(name=name, api=api_url, meta=meta), req=api.req,
                          metric=lambda k, v: metrics.__setitem__(k, v))
    ctx.metrics = metrics
    return ctx


@mock.patch.object(m.time, "sleep", lambda s: None)
class StallOverflowSwitch(unittest.TestCase):
    def test_off_on_the_lane_is_flipped_on_applied_and_put_back(self):
        api = FakeApi()
        ctx = ctx_for(self, api)
        m.stall_overflow_switch(ctx)
        writes = [(c[0], c[2]) for c in api.calls if c[1] == f"/internal/admin/config/{m.KEY}"]
        self.assertEqual(writes, [("PUT", {"value": True}), ("DELETE", None)])
        self.assertIsNone(api.stored)
        self.assertFalse(api.applied)
        self.assertIn("settle_on_s", ctx.metrics)
        self.assertIn("burst_on_max_ms", ctx.metrics)
        self.assertEqual(sum(1 for c in api.calls if c[1].startswith("/v1/sandboxes")), 2 * m.BURST)

    def test_an_api_without_the_switch_fails(self):
        with self.assertRaises(Fail):
            m.stall_overflow_switch(ctx_for(self, FakeApi(has_switch=False)))

    def test_a_process_that_never_applies_it_fails_and_the_switch_still_goes_back(self):
        api = FakeApi(follows=False)
        t = [0.0]

        def clock():
            t[0] += 5.0
            return t[0]
        with mock.patch.object(m.time, "monotonic", clock):
            with self.assertRaises(Fail) as e:
                m.stall_overflow_switch(ctx_for(self, api))
        self.assertIn("did not reach it", str(e.exception))
        self.assertIsNone(api.stored)

    def test_production_is_never_changed(self):
        api = FakeApi()
        m.stall_overflow_switch(ctx_for(self, api, name="prod", api_url="https://api.platinum.dev"))
        self.assertFalse([c for c in api.calls if c[0] in ("PUT", "DELETE")])

    def test_already_on_is_left_on(self):
        api = FakeApi(stored=True)
        m.stall_overflow_switch(ctx_for(self, api))
        self.assertFalse([c for c in api.calls if c[0] in ("PUT", "DELETE")])
        self.assertTrue(api.stored)

    def test_a_target_that_configures_no_key_skips_and_sends_nothing(self):
        api = FakeApi()
        with self.assertRaises(Skip):
            m.stall_overflow_switch(ctx_for(self, api, admin=False))
        self.assertEqual(api.calls, [])

    def test_a_configured_key_that_is_missing_or_empty_fails(self):
        for content in (None, ""):
            api = FakeApi()
            ctx = ctx_for(self, api, admin=False)
            if content is None:
                ctx.t.meta["admin_key_file"] = os.path.join(tempfile.gettempdir(), "no-such-giga-key-file")
            else:
                f = tempfile.NamedTemporaryFile("w", delete=False)
                f.close()
                self.addCleanup(os.unlink, f.name)
                ctx.t.meta["admin_key_file"] = f.name
            with self.assertRaises(Fail):
                m.stall_overflow_switch(ctx)
            self.assertEqual(api.calls, [])

    def test_a_refused_restore_is_retried(self):
        api = FakeApi()
        real = api.req
        fails = [2]

        def flaky(method, path, *a, **k):
            if method == "DELETE" and fails[0] > 0:
                fails[0] -= 1
                api.calls.append((method, path, None))
                return 503, {"error": "busy"}, 5
            return real(method, path, *a, **k)
        ctx = ctx_for(self, api)
        ctx.req = flaky
        m.stall_overflow_switch(ctx)
        self.assertEqual([c[0] for c in api.calls if c[1] == f"/internal/admin/config/{m.KEY}"],
                         ["PUT", "DELETE", "DELETE", "DELETE"])
        self.assertIsNone(api.stored)

    def test_a_restore_refused_every_time_fails_naming_the_undo(self):
        api = FakeApi()
        real = api.req

        def refuse_delete(method, path, *a, **k):
            if method == "DELETE":
                return 503, {"error": "busy"}, 5
            return real(method, path, *a, **k)
        ctx = ctx_for(self, api)
        ctx.req = refuse_delete
        with self.assertRaises(Fail) as e:
            m.stall_overflow_switch(ctx)
        self.assertIn("put it back by hand", str(e.exception))


if __name__ == "__main__":
    unittest.main()

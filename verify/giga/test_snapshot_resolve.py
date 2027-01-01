"""Local tests for checks_snapshot_resolve: the registered check run end to end against fake control planes.
They do not replace the live check (the pre-prod gate runs it on the lane)."""
import os
import re
import tempfile
import types
import unittest

import checks_snapshot_resolve as c
from core import REGISTRY, Fail, Skip

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
ADMIN_TS = os.path.join(ROOT, "apps", "api", "src", "api", "admin.ts")


class Proc:
    """One control-plane process as GET /internal/admin/snapshot-resolve shows it."""

    def __init__(self, pid, leader, *, loop_on_leader=False, advances=True, failing=False):
        self.pid, self.leader, self.loop_on_leader, self.advances, self.failing = pid, leader, loop_on_leader, advances, failing
        self.passes = self.failures = 0

    def answer(self, flag):
        if not self.leader and flag:
            if self.failing:
                self.failures += 1
            elif self.advances:
                self.passes += 1
        running = (not self.leader) or self.loop_on_leader
        return {"pid": self.pid, "leader": self.leader, "baking": self.leader, "flag": flag,
                "follower": {"running": running, "stoppedBecause": "leader" if not running else None,
                             "passes": self.passes, "failures": self.failures,
                             "lastError": "connection reset" if self.failing else None},
                "resolved": {"static": 1, "dynamic": 0, "stateful": 3, "burst": 0}}


class FakeCP:
    """A target whose requests land on `procs` in turn; `route=False` is a control plane without the route."""

    def __init__(self, procs, was=False, route=True):
        f = tempfile.NamedTemporaryFile("w", delete=False)
        f.write("operator-key")
        f.close()
        self.t = types.SimpleNamespace(meta={"admin_key_file": f.name})
        self.procs, self.flag, self.route, self.i = procs, was, route, 0
        self.calls, self.metrics, self.made, self.deleted = [], {}, [], []

    def req(self, method, path, body=None, **kw):
        self.calls.append((method, path, body))
        if path == c.ROUTE:
            if not self.route:
                return 404, {"error": "not found"}, None
            p = self.procs[self.i % len(self.procs)]
            self.i += 1
            return 200, p.answer(self.flag), None
        if path == "/internal/admin/config.json":
            return 200, {"config": [{"key": c.FLAG, "value": self.flag}]}, None
        if path == f"/internal/admin/config/{c.FLAG}":
            self.flag = method == "PUT" and (body or {}).get("value") is True
            return 200, {}, None
        return 404, {}, None

    def create(self, **kw):
        sid = f"sbx_fake{len(self.made)}"
        self.made.append(sid)
        return sid, 100

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        return ("up\n",)

    def delete(self, sid):
        self.deleted.append(sid)

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, msg):
        pass


def run(cp):
    fn = getattr(c.snapshot_resolve_followers, "__wrapped__", c.snapshot_resolve_followers)
    fn(cp)


class SnapshotResolveCheck(unittest.TestCase):
    def setUp(self):
        self._saved = (c.SETTLE_S, c.WATCH_S, c.POLL_S)
        c.SETTLE_S, c.WATCH_S, c.POLL_S = 0.2, 0.05, 0.01

    def tearDown(self):
        c.SETTLE_S, c.WATCH_S, c.POLL_S = self._saved

    def test_registered_serial(self):
        self.assertIn("ops.snapshot_resolve_followers", REGISTRY)
        self.assertTrue(REGISTRY["ops.snapshot_resolve_followers"].serial)

    def test_flag_and_route_are_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'boolean', default: false", f.read())
        with open(ADMIN_TS) as f:
            self.assertTrue(re.search(r"\.get\('/snapshot-resolve'", f.read()))

    def test_one_leader_passes_and_puts_the_flag_back(self):
        """The lane: one process, the leader."""
        cp = FakeCP([Proc(1, True)])
        run(cp)
        self.assertEqual((cp.metrics["snapshot_resolve_leaders"], cp.metrics["snapshot_resolve_followers"]), (1, 0))
        self.assertEqual(cp.made, cp.deleted)
        self.assertFalse(cp.flag)
        self.assertEqual(cp.calls[-1][:2], ("DELETE", f"/internal/admin/config/{c.FLAG}"))

    def test_leader_and_follower_pass(self):
        cp = FakeCP([Proc(1, True), Proc(2, False)])
        run(cp)
        self.assertEqual((cp.metrics["snapshot_resolve_leaders"], cp.metrics["snapshot_resolve_followers"]), (1, 1))
        self.assertGreater(cp.metrics["snapshot_resolve_follower_passes"], 0)

    def test_a_target_that_runs_with_the_flag_keeps_it(self):
        cp = FakeCP([Proc(1, True)], was=True)
        run(cp)
        self.assertTrue(cp.flag)
        self.assertEqual(cp.calls[-1][:2], ("PUT", f"/internal/admin/config/{c.FLAG}"))

    def test_fails_without_the_route(self):
        """A control plane without this change: Fail, and the flag is never turned on."""
        cp = FakeCP([Proc(1, True)], route=False)
        with self.assertRaises(Fail) as e:
            run(cp)
        self.assertIn("predates", str(e.exception))
        self.assertFalse(cp.flag)

    def test_fails_when_the_leader_runs_the_loop_beside_its_baker(self):
        cp = FakeCP([Proc(1, True, loop_on_leader=True)])
        with self.assertRaises(Fail) as e:
            run(cp)
        self.assertIn("never both", str(e.exception))
        self.assertFalse(cp.flag)

    def test_fails_when_a_follower_does_not_resolve(self):
        with self.assertRaises(Fail) as e:
            run(FakeCP([Proc(1, True), Proc(2, False, advances=False)]))
        self.assertIn("did not advance", str(e.exception))
        with self.assertRaises(Fail) as e:
            run(FakeCP([Proc(2, False, failing=True)]))
        self.assertIn("failing", str(e.exception))

    def test_a_draining_colour_is_left_out(self):
        drain = Proc(3, False)
        drain.answer = lambda flag: {"pid": 3, "leader": False, "baking": False, "flag": flag,
                                     "follower": {"running": False, "stoppedBecause": "shutdown", "passes": 4,
                                                  "failures": 0, "lastError": None},
                                     "resolved": {"static": 1, "dynamic": 0, "stateful": 3, "burst": 0}}
        cp = FakeCP([Proc(1, True), drain])
        run(cp)
        self.assertEqual((cp.metrics["snapshot_resolve_leaders"], cp.metrics["snapshot_resolve_followers"]), (1, 0))

    def test_skips_without_an_operator_key(self):
        cp = FakeCP([Proc(1, True)])
        cp.t.meta = {}
        with self.assertRaises(Skip):
            run(cp)


if __name__ == "__main__":
    unittest.main()

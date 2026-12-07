"""checks_sharedfs._place: a host the scheduler passes over for a while (a deeper command queue,
e.g. two backups in flight) still gets its sandboxes. With the operator token a sandbox that
lands on the wrong host is moved there (stop, migrate, start); without it, or once a move is
refused, the retries wait for the host instead of failing after a burst of creates that all
land on its peer."""
import json
import os
import tempfile
import unittest
from unittest.mock import patch

import checks_sharedfs as c
import gutil
from core import Fail

TOKEN = "op-token"


class FakeCtx:
    """The tenant API of a two-host fleet, and the operator's migrate (FakeCtx.raw, for gutil.raw)."""

    def __init__(self, landing, meta=None, migrate=(), clock=None, migrate_s=0.0, stop_fails=False, start_on=None):
        self.landing = list(landing)          # host of each create, in order
        self.migrate_answers = list(migrate)  # (status, body) per migrate call; 200 once they run out
        self.clock, self.migrate_s = clock, migrate_s  # each migrate call takes migrate_s on the clock
        self.stop_fails, self.start_on = stop_fails, start_on  # a stop that never lands; a start re-placed
        self.hosts, self.state, self.deleted, self.n = {}, {}, [], 0
        self.stops, self.starts, self.migrations, self.notes = [], [], [], []
        self.t = type("T", (), {"api": "https://api.example", "meta": dict(meta or {})})()

    def create(self, template=None, **_):
        self.n += 1
        sid = f"sbx_{self.n}"
        self.hosts[sid] = self.landing.pop(0)
        self.state[sid] = "running"
        return sid, 1.0

    def delete(self, sid):
        self.deleted.append(sid)

    def note(self, msg):
        self.notes.append(msg)

    def req(self, method, path, body=None, timeout=60, **_):
        sid, _, op = path[len("/v1/sandboxes/"):].partition("/")
        if method == "POST" and op == "stop":
            self.stops.append(sid)
            if not self.stop_fails:
                self.state[sid] = "stopped"
        elif method == "POST" and op == "start":
            self.starts.append(sid)
            self.state[sid] = "running"
            if self.start_on:
                self.hosts[sid] = self.start_on
        elif not (method == "GET" and op == ""):
            raise AssertionError(f"unexpected {method} {path}")
        return 200, {"id": sid, "state": self.state[sid]}, 1.0

    def wait_state(self, sid, states, timeout=300, step=0.25):
        if self.state[sid] not in states:
            raise Fail(f"{sid}: state {self.state[sid]!r}, wanted one of {sorted(states)}")
        return self.state[sid]

    def raw(self, ctx, method, path, data=None, headers=None, timeout=60, auth=True, **_):
        assert ctx is self and method == "POST" and path.endswith("/migrate"), path
        assert not auth and (headers or {}).get("Authorization") == f"Bearer {TOKEN}", "migrate is the operator's"
        sid = path.split("/")[3]
        target = json.loads(data)["target_host_id"]
        self.migrations.append((sid, target))
        if self.clock:
            self.clock.t += self.migrate_s
        code, body = self.migrate_answers.pop(0) if self.migrate_answers else (200, None)
        if code == 200:
            assert self.state[sid] == "stopped", "migrate moves a stopped sandbox"
            self.hosts[sid] = target
            body = {"ok": True, "targetHostId": target, "finalState": "stopped"}
        return code, body if isinstance(body, bytes) else json.dumps(body).encode()


class Clock:
    def __init__(self):
        self.t = 0.0
        self.slept = []

    def mono(self):
        return self.t

    def sleep(self, s):
        self.slept.append(s)
        self.t += s


class PlaceTest(unittest.TestCase):
    def setUp(self):
        fd, self.key_file = tempfile.mkstemp()
        with os.fdopen(fd, "w") as f:
            f.write(TOKEN + "\n")
        self.addCleanup(os.unlink, self.key_file)

    def run_place(self, landing, per_host=1, key=False, migrate=(), **fake):
        meta = {"admin_key_file": self.key_file} if key else {}
        clk = Clock()
        ctx = FakeCtx(landing, meta, migrate, clock=clk, **fake)
        with patch.object(c, "_host_of", lambda ctx, sid: ctx.hosts[sid]), patch.object(gutil, "raw", ctx.raw), \
                patch.object(c.time, "monotonic", clk.mono), patch.object(c.time, "sleep", clk.sleep):
            return ctx, clk, c._place(ctx, ["A", "B"], per_host)

    # -- without the operator token: delete and create again, as before

    def test_waits_for_a_host_ranked_last(self):
        # B is passed over for its first four creates (as .178 was while it ran two backups)
        ctx, clk, got = self.run_place(["A", "A", "A", "A", "A", "B"])
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_6"]})
        self.assertEqual(ctx.deleted, ["sbx_2", "sbx_3", "sbx_4", "sbx_5"])
        self.assertEqual(clk.slept, [5.0, 10.0, 20.0, 40.0])

    def test_no_wait_when_placement_lands(self):
        ctx, clk, got = self.run_place(["A", "B", "A", "B"], per_host=2)
        self.assertEqual(got, {"A": ["sbx_1", "sbx_3"], "B": ["sbx_2", "sbx_4"]})
        self.assertEqual(clk.slept, [])

    def test_gives_up_within_the_bounds(self):
        with self.assertRaises(Fail) as e:
            self.run_place(["A"] * 50)
        # the pauses (5, 10, 20, 40, 60, 60, then the 45 s left) fill the window: 7 tries over 240 s
        self.assertIn("could not place 1 sandbox(es) on B in 7 tries over 240 s", str(e.exception))

    def test_outlasts_a_host_busy_past_two_minutes(self):
        # B passed over for six creates, 135 s (two backups back to back): the seventh, at 195 s, lands
        ctx, clk, got = self.run_place(["A"] * 7 + ["B"])
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_8"]})
        self.assertEqual(clk.slept, [5.0, 10.0, 20.0, 40.0, 60.0, 60.0])

    def test_without_a_key_nothing_is_moved(self):
        ctx, clk, got = self.run_place(["A", "A", "B"])
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_3"]})
        self.assertEqual((ctx.stops, ctx.migrations, ctx.starts), ([], [], []))
        self.assertEqual(ctx.deleted, ["sbx_2"])
        self.assertEqual(clk.slept, [5.0])

    # -- with the operator token: move it

    def test_moves_a_misplaced_sandbox_with_the_operator_key(self):
        # The release gate's case: every create lands on A while B's queue is deep. One create per
        # host, no delete, no wait: the second sandbox is stopped, migrated to B and started there.
        ctx, clk, got = self.run_place(["A"] * 8, key=True)
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_2"]})
        self.assertEqual(ctx.n, 2)
        self.assertEqual((ctx.stops, ctx.migrations, ctx.starts), (["sbx_2"], [("sbx_2", "B")], ["sbx_2"]))
        self.assertEqual(ctx.hosts["sbx_2"], "B")
        self.assertEqual(ctx.deleted, [])
        self.assertEqual(clk.slept, [])

    def test_retries_the_move_until_the_stop_snapshot_is_uploaded(self):
        not_yet = (409, {"error": "sandbox sbx_2 has no usable cross-host snapshot, so it cannot move between hosts"})
        ctx, clk, got = self.run_place(["A", "A"], key=True, migrate=[not_yet, not_yet])
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_2"]})
        self.assertEqual(ctx.migrations, [("sbx_2", "B")] * 3)
        self.assertEqual(clk.slept, [c.MOVE_POLL_S, c.MOVE_POLL_S])
        self.assertEqual(ctx.deleted, [])

    def test_falls_back_to_recreating_when_the_move_is_refused(self):
        for refusal in [(409, {"error": "cross-pool migration refused: source A is in host pool 'general'"}),
                        (403, {"error": "forbidden — migration is an operator (admin) action"}),
                        (504, b"error code: 504")]:
            with self.subTest(status=refusal[0]):
                ctx, clk, got = self.run_place(["A", "A", "A", "B"], key=True, migrate=[refusal])
                self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_4"]})
                # one move is tried; once refused, the rest of the placement deletes and waits as before
                self.assertEqual(ctx.migrations, [("sbx_2", "B")])
                self.assertEqual(ctx.deleted, ["sbx_2", "sbx_3"])
                self.assertEqual(clk.slept, [5.0, 10.0])
                self.assertTrue(any("refused, recreating instead" in n for n in ctx.notes), ctx.notes)

    def test_a_snapshot_that_never_uploads_ends_the_move(self):
        not_yet = (409, {"error": "sandbox sbx_2 has no usable cross-host snapshot, so it cannot move between hosts"})
        ctx, clk, got = self.run_place(["A", "A", "B"], key=True, migrate=[not_yet] * 100)
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_3"]})
        self.assertEqual(len(ctx.migrations), int(c.MOVE_WAIT_S / c.MOVE_POLL_S) + 1)
        self.assertEqual(ctx.deleted, ["sbx_2"])

    def test_a_failed_move_leaves_the_recreates_their_whole_window(self):
        # Each migrate call waits 30 s server-side for the snapshot, which never comes: the move
        # spends ~210 s. B is then passed over for four more creates (75 s of pauses), as in
        # test_waits_for_a_host_ranked_last without a key, and still gets its sandbox.
        not_yet = (409, {"error": "sandbox sbx_2 has no usable cross-host snapshot, so it cannot move between hosts"})
        ctx, clk, got = self.run_place(["A", "A", "A", "A", "A", "A", "B"], key=True, migrate=[not_yet] * 100,
                                       migrate_s=30.0)
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_7"]})
        self.assertEqual(ctx.deleted, ["sbx_2", "sbx_3", "sbx_4", "sbx_5", "sbx_6"])

    def test_a_move_that_starts_on_another_host_is_recreated(self):
        ctx, clk, got = self.run_place(["A", "A", "B"], key=True, start_on="A")
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_3"]})
        self.assertEqual(ctx.migrations, [("sbx_2", "B")])
        self.assertEqual(ctx.deleted, ["sbx_2"])
        self.assertTrue(any("started on A" in n for n in ctx.notes), ctx.notes)

    def test_a_stop_that_never_lands_is_recreated(self):
        ctx, clk, got = self.run_place(["A", "A", "B"], key=True, stop_fails=True)
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_3"]})
        self.assertEqual((ctx.stops, ctx.migrations), (["sbx_2"], []))
        self.assertEqual(ctx.deleted, ["sbx_2"])


if __name__ == "__main__":
    unittest.main()

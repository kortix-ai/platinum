"""A giga check never leaves a user snapshot behind, and the sweep removes a left box's snapshots.

In an org with durable snapshots a snapshot outlives its sandbox and counts against the org's cap
(256). The runner deleted a check's sandboxes, never its snapshots, so on Dev every snapshot check
that did not delete its own (restore, clone, named-or-latest, durable, warm restore, ...) and every
one that failed midway left one per run. 256 of them filled the eval org's cap (2026-12-06..23) and
every POST /snapshot answered 409 snapshot_limit from then on. Offline: a fake API, no network."""
import contextlib
import io
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import core
import giga


class FakeAPI:
    """Sandboxes and durable snapshots, as an org with durable snapshots keeps them: deleting a
    sandbox leaves its snapshots, and only DELETE /snapshots/:id removes one."""

    def __init__(self):
        self.boxes, self.snaps, self.calls, self.n = {}, {}, [], 0
        self.capture_lag = {}       # snap id -> GET lists left before a 202 capture's row is written
        self.snapshot_answer = 200  # 202: the host is still writing it
        self.snapshot_delete_code = None
        self.sealed = set()
        self.list_fail = {}         # sandbox id -> the HTTP code its snapshot list answers
        self.capture_never_lands = False

    def _id(self, prefix):
        self.n += 1
        return f"{prefix}_{self.n:026d}"

    def req(self, _ctx, method, path, body=None, *_a, **_kw):
        route = path.split("?")[0].rstrip("/")
        self.calls.append((method, route))
        parts = route.split("/")[1:]  # v1 sandboxes <sid> ...
        if method == "POST" and route == "/v1/sandboxes":
            sid = self._id("sbx")
            self.boxes[sid] = {"id": sid, "state": "running", "metadata": (body or {}).get("metadata") or {}}
            return 201, dict(self.boxes[sid]), 1.0
        if method == "GET" and route == "/v1/sandboxes":
            return 200, {"rows": list(self.boxes.values()), "has_more": False}, 1.0
        sid = parts[2] if len(parts) > 2 else None
        if method == "POST" and len(parts) == 4 and parts[3] == "snapshot":
            if sid not in self.boxes:
                return 404, {"code": "sandbox_not_found"}, 1.0
            snap = self._id("snap")
            if self.snapshot_answer == 202:
                self.capture_lag[snap] = 10**9 if self.capture_never_lands else 2
                return 202, {"id": snap, "sandbox_id": sid, "state": "in_progress"}, 1.0
            self.snaps[snap] = sid
            return 200, {"id": snap, "sandbox_id": sid}, 1.0
        if method == "GET" and len(parts) == 4 and parts[3] == "snapshots":
            if sid in self.sealed:
                return 403, {"code": "profile_sealed"}, 1.0
            if sid in self.list_fail:
                return self.list_fail[sid], {"error": "upstream"}, 1.0
            for snap, left in list(self.capture_lag.items()):
                self.capture_lag[snap] = left - 1
                if left - 1 <= 0:
                    del self.capture_lag[snap]
                    self.snaps[snap] = sid
            return 200, [{"id": s, "sandboxId": b} for s, b in self.snaps.items() if b == sid], 1.0
        if method == "DELETE" and len(parts) == 5 and parts[3] == "snapshots":
            if self.snapshot_delete_code:
                return self.snapshot_delete_code, {"error": "boom"}, 1.0
            if self.snaps.get(parts[4]) != sid:
                return 404, {"error": "snapshot not found"}, 1.0
            del self.snaps[parts[4]]
            return 200, {"id": parts[4], "deleted": True}, 1.0
        if method == "DELETE" and len(parts) == 3:
            gone = self.boxes.pop(sid, None)
            return (200 if gone else 404), {"id": sid, "state": "deleted"}, 1.0
        if method == "GET" and len(parts) == 3:
            return (200, dict(self.boxes[sid]), 1.0) if sid in self.boxes else (404, {}, 1.0)
        return 404, {"code": "not_found"}, 1.0


def run(fn, api):
    check = core.Check("snapshot.fixture", fn, "snapshot", "correctness", "heavy")
    target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=("light", "heavy"))
    with patch.object(core.Ctx, "_req", lambda self, *a, **kw: api.req(self, *a, **kw)), \
         patch.object(core.time, "sleep", lambda _s: None):
        return core.run_check(check, target, "20261225T000000-abcdef")


def snapshot(ctx, sid):
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
    assert code in (200, 202), (code, b)
    return b["id"]


class CheckCleanupTests(unittest.TestCase):
    def test_a_check_that_fails_after_its_snapshot_leaves_none(self):
        """snapshot.list_and_delete failing between POST and DELETE, or restore/clone failing after."""
        api = FakeAPI()

        took = []

        def fails_midway(ctx):
            sid, _ = ctx.create()
            took.append((sid, snapshot(ctx, sid)))
            raise core.Fail("restore did not bring back the snapshot-time file")

        r = run(fails_midway, api)
        self.assertEqual(r["status"], "fail")
        self.assertEqual(api.snaps, {}, "the failed check's durable snapshot outlived its sandbox")
        self.assertEqual(api.boxes, {})
        sid, snap = took[0]
        self.assertLess(api.calls.index(("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")),
                        api.calls.index(("DELETE", f"/v1/sandboxes/{sid}")))

    def test_a_passing_check_that_keeps_its_snapshots_leaves_none(self):
        """restore_rolls_disk_back, clone_from_snapshot, restore_and_clone_pick_named_or_latest:
        they pass and never delete what they took."""
        api = FakeAPI()

        def keeps_two(ctx):
            sid, _ = ctx.create()
            snapshot(ctx, sid)
            snapshot(ctx, sid)

        r = run(keeps_two, api)
        self.assertEqual(r["status"], "pass")
        self.assertEqual(api.snaps, {})
        dels = [i for i, c in enumerate(api.calls) if c[0] == "DELETE" and "/snapshots/" in c[1]]
        self.assertEqual(len(dels), 2)
        box_delete = next(i for i, c in enumerate(api.calls) if c[0] == "DELETE" and "/snapshots/" not in c[1])
        self.assertTrue(all(i < box_delete for i in dels), "snapshots go before the sandbox")

    def test_a_snapshot_the_check_deleted_itself_is_not_deleted_again(self):
        api = FakeAPI()

        def deletes_own(ctx):
            sid, _ = ctx.create()
            snap = snapshot(ctx, sid)
            code, _, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")
            assert code == 200

        r = run(deletes_own, api)
        self.assertEqual(r["status"], "pass")
        self.assertEqual(len([c for c in api.calls if c[0] == "DELETE" and "/snapshots/" in c[1]]), 1)
        self.assertEqual(r["notes"], [])

    def test_a_snapshot_of_a_box_the_check_deleted_itself_is_still_deleted(self):
        """snapshot.durable_outlives_sandbox deletes its sandbox and then fails: the snapshot stays."""
        api = FakeAPI()

        def deletes_box(ctx):
            sid, _ = ctx.create()
            snapshot(ctx, sid)
            ctx.delete(sid)
            raise core.Fail("create from the durable snapshot -> 500")

        run(deletes_box, api)
        self.assertEqual(api.snaps, {})

    def test_a_capture_that_answered_202_is_awaited_and_deleted(self):
        api = FakeAPI()
        api.snapshot_answer = 202

        def fails_before_listed(ctx):
            sid, _ = ctx.create()
            snapshot(ctx, sid)
            raise core.Fail("snapshot not listed in time")

        r = run(fails_before_listed, api)
        self.assertEqual(api.capture_lag, {})
        self.assertEqual(api.snaps, {}, "the capture's row landed after cleanup and stayed")
        self.assertEqual(r["notes"], [])

    def test_a_capture_that_never_lands_does_not_hold_up_the_sandbox_deletes(self):
        """The wait for an unfinished capture comes after the sandbox deletes, so a capture the host
        failed after its 202 cannot eat a bounded cleanup (Load Lab: 120 s) and leak the boxes."""
        api = FakeAPI()
        api.snapshot_answer, api.capture_never_lands = 202, True
        took = []

        def fails_before_listed(ctx):
            sid, _ = ctx.create()
            took.append((sid, snapshot(ctx, sid)))
            raise core.Fail("snapshot not listed in time")

        with patch.object(core, "SNAPSHOT_SETTLE_S", 0):
            r = run(fails_before_listed, api)
        sid, snap = took[0]
        self.assertEqual(api.boxes, {})
        box_delete = api.calls.index(("DELETE", f"/v1/sandboxes/{sid}"))
        waits = [i for i, c in enumerate(api.calls) if c == ("GET", f"/v1/sandboxes/{sid}/snapshots")]
        self.assertTrue(waits and all(i > box_delete for i in waits), api.calls)
        self.assertTrue(any(snap in n and "not listed" in n for n in r["notes"]), r["notes"])

    def test_a_404_for_another_sandbox_keeps_the_snapshot_tracked(self):
        """snapshot.deep.contract_and_errors probes DELETE /v1/sandboxes/<unknown>/snapshots/<its s1>:
        that 404 says nothing about s1, which must still be deleted if the check stops there."""
        api = FakeAPI()

        def probes_then_fails(ctx):
            sid, _ = ctx.create()
            snap = snapshot(ctx, sid)
            code, _, _ = ctx.req("DELETE", f"/v1/sandboxes/sbx_01JZZZZZZZZZZZZZZZZZZZZZZZ/snapshots/{snap}")
            assert code == 404
            raise core.Fail("DELETE snapshot -> 500")

        run(probes_then_fails, api)
        self.assertEqual(api.snaps, {})

    def test_a_snapshot_cleanup_could_not_delete_is_noted(self):
        api = FakeAPI()

        def keeps_one(ctx):
            sid, _ = ctx.create()
            snapshot(ctx, sid)
            api.snapshot_delete_code = 500

        r = run(keeps_one, api)
        self.assertEqual(r["status"], "pass")
        self.assertTrue(any("not deleted (HTTP 500)" in n for n in r["notes"]), r["notes"])
        self.assertEqual(api.boxes, {}, "a snapshot that would not go does not keep the sandbox")

    def test_only_snapshot_posts_are_tracked(self):
        ctx = core.Ctx(core.Target("fixture", "http://127.0.0.1:1", "fixture"), "r")
        core.note_snapshot(ctx, "POST", "/v1/sandboxes/sbx_1/snapshot", 409, {"code": "snapshot_limit"})
        core.note_snapshot(ctx, "POST", "/v1/sandboxes/sbx_1/fork", 201, {"id": "sbx_2"})
        core.note_snapshot(ctx, "POST", "/v1/sandboxes/sbx_1/snapshot", 200, {"id": "snap_a"})
        core.note_snapshot(ctx, "POST", "/v1/sandboxes/sbx_1/snapshot?x=1", 202, {"id": "snap_b", "state": "in_progress"})
        self.assertEqual(ctx.snapshots, [("sbx_1", "snap_a", False), ("sbx_1", "snap_b", True)])
        core.note_snapshot(ctx, "DELETE", "/v1/sandboxes/snapshots/snap_a", 200, {"deleted": True})
        core.note_snapshot(ctx, "DELETE", "/v1/sandboxes/sbx_1/snapshots/snap_b", 503, {})
        core.note_snapshot(ctx, "DELETE", "/v1/sandboxes/sbx_other/snapshots/snap_b", 404, {})
        self.assertEqual(ctx.snapshots, [("sbx_1", "snap_b", True)])
        core.note_snapshot(ctx, "DELETE", "/v1/sandboxes/sbx_1/snapshots/snap_b", 404, {})
        self.assertEqual(ctx.snapshots, [])


class SweepTests(unittest.TestCase):
    RUN = "20261201T000000-abcdef"

    def sweep(self, api):
        with tempfile.TemporaryDirectory() as d:
            key = os.path.join(d, "fixture.key")
            with open(key, "w") as f:
                f.write("fixture-key")
            os.chmod(key, 0o600)
            targets = os.path.join(d, "targets.json")
            with open(targets, "w") as f:
                json.dump({"fixture": {"api": "http://127.0.0.1:1", "key_file": key}}, f)
            args = SimpleNamespace(target="fixture", main_only=True, key_file=None, run=self.RUN, older_min=0)
            out = io.StringIO()
            with patch.dict(os.environ, {"GIGA_TARGETS": targets}), \
                 patch.object(core.Ctx, "_req", lambda self, *a, **kw: api.req(self, *a, **kw)), \
                 contextlib.redirect_stdout(out):
                rc = giga.cmd_sweep(args)
        return rc, out.getvalue()

    def box(self, api, meta):
        code, b, _ = api.req(None, "POST", "/v1/sandboxes", {"metadata": meta})
        return b["id"]

    def snap(self, api, sid):
        return api.req(None, "POST", f"/v1/sandboxes/{sid}/snapshot", {})[1]["id"]

    def test_sweep_deletes_a_left_boxs_snapshots_before_the_box(self):
        api = FakeAPI()
        left = self.box(api, {"giga_run": self.RUN})
        s1, s2 = self.snap(api, left), self.snap(api, left)
        mine = self.box(api, {"owner": "a person"})
        keep = self.snap(api, mine)
        api.calls.clear()
        rc, out = self.sweep(api)
        self.assertEqual(rc, 0, out)
        self.assertEqual(api.snaps, {keep: mine}, "the sweep left the run's snapshots or took someone else's")
        self.assertEqual(set(api.boxes), {mine})
        box_delete = api.calls.index(("DELETE", f"/v1/sandboxes/{left}"))
        for s in (s1, s2):
            self.assertLess(api.calls.index(("DELETE", f"/v1/sandboxes/{left}/snapshots/{s}")), box_delete)
        self.assertIn("2 of their snapshots, 2 deleted", out)

    def test_sweep_fails_when_a_snapshot_will_not_go(self):
        api = FakeAPI()
        left = self.box(api, {"giga_run": self.RUN})
        self.snap(api, left)
        api.snapshot_delete_code = 500
        rc, out = self.sweep(api)
        self.assertEqual(rc, 1, out)

    def test_a_box_whose_snapshots_cannot_be_listed_is_kept(self):
        """A 5xx (or a dropped connection) is not "no snapshots": deleting the box would strand them
        where no later sweep looks, so the box stays and the sweep fails."""
        api = FakeAPI()
        left = self.box(api, {"giga_run": self.RUN})
        snap = self.snap(api, left)
        api.list_fail[left] = 502
        rc, out = self.sweep(api)
        self.assertEqual(rc, 1, out)
        self.assertIn(left, api.boxes)
        self.assertEqual(api.snaps, {snap: left})

    def test_a_sealed_browsers_box_is_still_swept(self):
        api = FakeAPI()
        left = self.box(api, {"giga_run": self.RUN})
        api.sealed.add(left)
        rc, out = self.sweep(api)
        self.assertEqual(rc, 0, out)
        self.assertEqual(api.boxes, {})


if __name__ == "__main__":
    unittest.main()

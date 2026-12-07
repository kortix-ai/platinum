"""template.delete_during_materialize (checks_template_evict.py) end to end against a fake API and host.

A serialized host (flags.template_eviction_serialized on) defers the delete's eviction until the
materialization is done: the check passes. Main's host unlinks the directory under the writer: the
materialization fails "rename ... no such file or directory", is retried under a new id, and the check
fails. The flag is turned on for the run and put back as read, also after a failure; without an operator
key, or on a control plane that has no such flag, nothing is built."""
import datetime
import threading
import time
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest import mock

import checks_template_evict as te
from core import Fail, Skip

HOST = "host_synthetic_a"
RENAME_ENOENT = ("template.materialize: cas.materialize rename: rename /data/templates/org__giga/rootfs.ext4.tmp.1.2 "
                 "/data/templates/org__giga/rootfs.ext4: no such file or directory")


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).isoformat()


class World:
    """The API and one host. mode: "serialized" (the fix, when the flag is on at the delete), "main" (recursive
    unlink), or "fast" (every materialization ends before a delete could be sent)."""

    def __init__(self, mode="serialized", flag=None, has_flag=True, put_code=200):
        self.mode, self.put_code = mode, put_code
        self.config = {te.FLAG: flag or {"key": te.FLAG, "value": False, "source": "default"}} if has_flag else {}
        self.config_calls, self.templates, self.deleted, self.rows, self.events = [], 0, [], {}, []
        self.posts_in_flight_at_delete = []
        self.release = {}
        self.n = 0
        self.lock = threading.Lock()

    def _id(self, p):
        with self.lock:
            self.n += 1
            return f"{p}_{self.n:04d}"

    def flag_on(self):
        return self.config.get(te.FLAG, {}).get("value") is True

    def req(self, method, path, body=None, headers=None, **kw):
        p = path.split("?")[0]
        if p == "/internal/admin/config.json":
            return 200, {"config": list(self.config.values())}, 1.0
        if p == f"/internal/admin/config/{te.FLAG}":
            self.config_calls.append((method, (body or {}).get("value")))
            if method == "PUT":
                if self.put_code != 200:
                    return self.put_code, {"error": "boom"}, 1.0
                self.config[te.FLAG] = {"key": te.FLAG, "value": body["value"], "source": "db"}
            else:
                self.config[te.FLAG] = {"key": te.FLAG, "value": False, "source": "default"}
            return 200, {"ok": True}, 1.0
        if p == "/v1/templates/from-patch":
            self.templates += 1
            return 202, {"id": f"tpl_synthetic_{self.templates}"}, 1.0
        if p.endswith("/materialize"):
            return self.materialize(p.split("/")[3])
        if method == "DELETE" and p.startswith("/v1/templates/"):
            return self.delete(p.split("/")[3])
        if p == "/internal/admin/commands.json":
            q = path.split("q=")[1].split("&")[0]
            rows = sorted(self.rows.values(), key=lambda r: r["createdAt"], reverse=True)
            return 200, {"rows": [r for r in rows if q in (r["op"], r["hostId"])]}, 1.0
        if p == f"/internal/admin/hosts/{HOST}/events":
            return 200, list(self.events), 1.0
        raise AssertionError(f"unexpected {method} {path}")

    def materialize(self, tid):
        now = time.time()
        cmd = self._id("cmd")
        row = {"id": cmd, "hostId": HOST, "op": "template.materialize", "status": "in_progress", "attempts": 0,
               "createdAt": iso(now), "pickedAt": iso(now + 0.01), "finishedAt": None, "errorMessage": None}
        self.rows[cmd] = row
        if self.mode == "fast":
            row.update(status="done", finishedAt=iso(now + 0.02))
            return 200, {"template_id": tid, "status": "ready", "queued": 1, "host_id": HOST, "command_id": cmd}, 1.0
        ev = self.release[tid] = threading.Event()
        ev.wait(5)
        if self.mode == "main":  # the waited id was rotated by the retry: the request saw no end
            return 202, {"template_id": tid, "status": "in_progress", "queued": 1, "host_id": HOST, "command_id": cmd}, 1.0
        return 200, {"template_id": tid, "status": "ready", "queued": 1, "host_id": HOST, "command_id": cmd}, 1.0

    def delete(self, tid):
        self.deleted.append(tid)
        mat = next((r for r in self.rows.values() if r["op"] == "template.materialize" and r["status"] == "in_progress"), None)
        self.posts_in_flight_at_delete.append(mat is not None)
        now = time.time()
        ev = {"id": self._id("cmd"), "hostId": HOST, "op": "template.evict", "attempts": 0, "createdAt": iso(now),
              "pickedAt": iso(now + 0.05), "errorMessage": None}
        if mat is None:
            ev.update(status="done", finishedAt=iso(now + 0.06))
        elif self.mode == "serialized" and self.flag_on():
            mat.update(status="done", finishedAt=iso(now + 2.0))
            ev.update(status="done", finishedAt=iso(now + 2.1))
        else:
            ev.update(status="done", finishedAt=iso(now + 0.06))
            retry = self._id("cmd")
            self.events.append({"ts": iso(now + 1.0), "host_id": HOST, "kind": "cmd_retry", "severity": "warn",
                                "message": f"template.materialize: failed — retry 1/2: {RENAME_ENOENT}",
                                "context": {"commandId": retry, "retriedFrom": mat["id"], "op": "template.materialize",
                                            "reason": RENAME_ENOENT}})
            del self.rows[mat["id"]]
            mat.update(id=retry, status="done", attempts=1, pickedAt=iso(now + 1.1), finishedAt=iso(now + 3.0))
            self.rows[retry] = mat
        self.rows[ev["id"]] = ev
        if tid in self.release:
            self.release[tid].set()
        return 200, {"id": tid, "state": "deprecated", "derived_deprecated": 0}, 1.0


class FakeCtx:
    def __init__(self, world, key=True):
        self.w, self.run_id = world, "20261207T000000-synthetic"
        self.metrics, self.notes, self.timings, self.calls = {}, [], {}, []
        self.t = SimpleNamespace(meta={"admin_key_file": __file__} if key else {}, name="fake")

    def req(self, method, path, body=None, timeout=60, retry_503=True, headers=None, **kw):
        self.calls.append((method, path))
        return self.w.req(method, path, body, headers=headers)

    @contextmanager
    def cleanup_phase(self, **kw):
        yield

    def time(self, name, ms):
        self.timings.setdefault(name, []).append(ms)

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)


def run(world, key=True):
    ctx = FakeCtx(world, key)
    dropped = []
    with mock.patch.object(te, "shared_template", lambda c: ("tpl_synthetic_src", "giga-deep-synthetic")), \
            mock.patch.object(te, "presign", lambda c: ("build-contexts/synthetic", "https://s3.invalid/x")), \
            mock.patch.object(te, "upload_presigned", lambda c, u, d: None), \
            mock.patch.object(te, "wait_template", lambda c, t, s: "ready"), \
            mock.patch.object(te, "drop_template", lambda c, t: dropped.append(t) or (200, {})), \
            mock.patch.object(te.core, "request_pause", lambda *a, **k: None), \
            mock.patch.object(te, "PATCH_MB", 0), mock.patch.object(te, "DELETE_AFTER_S", (0.2, 0.2, 0.2)), \
            mock.patch.object(te, "SETTLE_S", 1):
        try:
            te.delete_during_materialize(ctx)
        except (Fail, Skip) as e:
            return ctx, dropped, e
    return ctx, dropped, None


class DeleteDuringMaterialize(unittest.TestCase):
    def test_serialized_host_passes_and_the_flag_is_put_back(self):
        w = World("serialized")
        ctx, dropped, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(w.config_calls, [("PUT", True), ("DELETE", None)])
        self.assertEqual(w.posts_in_flight_at_delete, [True])
        self.assertEqual(ctx.metrics.get("overlap_attempt"), 1)
        self.assertEqual(dropped, [])  # the DELETE under test removed it

    def test_mains_recursive_unlink_fails_the_check(self):
        w = World("main")
        ctx, dropped, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("cas.materialize rename", str(err))
        self.assertIn("no such file or directory", str(err))
        self.assertEqual(w.config_calls, [("PUT", True), ("DELETE", None)])

    def test_a_flag_the_delete_never_saw_fails_on_a_serialized_host(self):
        w = World("serialized", put_code=200)
        with mock.patch.object(World, "flag_on", lambda self: False):
            _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("rename", str(err))

    def test_no_operator_key_skips_before_anything(self):
        w = World("serialized")
        ctx, _, err = run(w, key=False)
        self.assertIsInstance(err, Skip)
        self.assertEqual(ctx.calls, [])

    def test_a_control_plane_without_the_flag_fails_before_building(self):
        w = World("serialized", has_flag=False)
        _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("predates", str(err))
        self.assertEqual(w.templates, 0)

    def test_a_refused_flag_write_builds_nothing(self):
        w = World("serialized", put_code=403)
        _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertEqual(w.templates, 0)

    def test_no_overlap_in_any_attempt_fails_and_deletes_every_template(self):
        w = World("fast")
        ctx, dropped, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("no eviction reached a host while it was materializing", str(err))
        self.assertEqual(dropped, [f"tpl_synthetic_{i}" for i in (1, 2, 3)])
        self.assertEqual(w.config_calls, [("PUT", True), ("DELETE", None)])

    def test_a_delete_that_beat_the_enqueue_is_no_overlap(self):
        w = World("serialized")

        def refused(tid):  # the template was deprecated before the materialization was queued
            w.release.setdefault(tid, threading.Event()).wait(5)
            return 409, {"error": "template not ready", "code": "template_not_ready"}, 1.0
        w.materialize = refused
        _, dropped, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("after the delete: nothing was queued", str(err))
        self.assertEqual(dropped, [])
        self.assertEqual(len(w.deleted), 3)

    def test_a_flag_already_on_is_left_as_it_is(self):
        w = World("serialized", flag={"key": te.FLAG, "value": True, "source": "db"})
        _, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(w.config_calls, [])

    def test_a_stored_value_is_put_back_not_deleted(self):
        w = World("serialized", flag={"key": te.FLAG, "value": False, "source": "db"})
        _, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(w.config_calls, [("PUT", True), ("PUT", False)])


class Judge(unittest.TestCase):
    SEEN = {"materialize": (200, {"status": "ready"}), "delete": (200, {"state": "deprecated"})}

    def rows(self, ev_picked, ev_finished):
        mat = {"id": "cmd_m", "op": "template.materialize", "status": "done", "attempts": 0, "createdAt": iso(100),
               "pickedAt": iso(100), "finishedAt": iso(110)}
        ev = {"id": "cmd_e", "op": "template.evict", "status": "done", "createdAt": iso(101),
              "pickedAt": iso(ev_picked), "finishedAt": iso(ev_finished)}
        return mat, [ev]

    def test_an_eviction_that_waited_for_the_writer_is_clean(self):
        mat, ev = self.rows(101, 110.5)
        self.assertEqual(te.judge(self.SEEN, mat, ev, []), (True, []))

    def test_an_eviction_that_reported_before_the_writer_is_clean(self):
        mat, ev = self.rows(101, 109.9)  # the writer left the directory, then posted its own result
        self.assertEqual(te.judge(self.SEEN, mat, ev, []), (True, []))

    def test_a_failed_eviction_or_materialization_is_a_problem(self):
        mat, ev = self.rows(101, 110.5)
        ev[0].update(status="failed", errorMessage="unlinkat /data/templates/x: directory not empty")
        overlap, problems = te.judge(self.SEEN, mat, ev, [])
        self.assertTrue(overlap)
        self.assertIn("directory not empty", problems[0])
        mat, ev = self.rows(101, 110.5)
        mat.update(status="failed", errorMessage="boom")
        self.assertIn("ended failed", te.judge(self.SEEN, mat, ev, [])[1][0])

    def test_a_caller_502_is_a_problem(self):
        mat, ev = self.rows(101, 110.5)
        seen = dict(self.SEEN, materialize=(502, {"status": "failed", "code": "materialize_failed"}))
        self.assertIn("answered 502", te.judge(seen, mat, ev, [])[1][0])

    def test_an_eviction_before_the_writer_started_is_no_overlap(self):
        mat, ev = self.rows(99, 99.1)
        self.assertEqual(te.judge(self.SEEN, mat, ev, []), (False, []))

    def test_race_events_name_only_the_two_ops(self):
        evs = [{"ts": iso(105), "kind": "cmd_retry", "context": {"op": "template.materialize", "reason": RENAME_ENOENT}},
               {"ts": iso(105), "kind": "cmd_failed", "context": {"op": "template.evict", "errorMessage": "unlinkat /d: directory not empty"}},
               {"ts": iso(105), "kind": "cmd_failed", "context": {"op": "sandbox.exec", "errorMessage": "no such file or directory"}},
               {"ts": iso(90), "kind": "cmd_retry", "context": {"op": "template.materialize", "reason": RENAME_ENOENT}}]
        self.assertEqual(len(te.race_events(evs, 99)), 2)

    def test_a_retried_materialization_is_followed_to_its_new_id(self):
        rows = [{"id": "cmd_new", "op": "template.materialize", "createdAt": iso(100)}]
        evs = [{"ts": iso(101), "kind": "cmd_retry", "context": {"retriedFrom": "cmd_old", "commandId": "cmd_new"}}]
        self.assertEqual(te.materialize_row(rows, evs, "cmd_old")["id"], "cmd_new")

    def test_only_the_deletes_evictions_count(self):
        mat = {"createdAt": iso(100)}
        rows = [{"id": "e_old", "op": "template.evict", "createdAt": iso(101)},
                {"id": "e_new", "op": "template.evict", "createdAt": iso(102)},
                {"id": "e_before_mat", "op": "template.evict", "createdAt": iso(99)},
                {"id": "c", "op": "cas.gc", "createdAt": iso(102)}]
        self.assertEqual([r["id"] for r in te.evictions(rows, {"e_old"}, mat)], ["e_new"])


if __name__ == "__main__":
    unittest.main()

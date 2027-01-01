"""template.delete_during_materialize (checks_template_evict.py) end to end against a fake API and host.

A serialized host (flags.template_eviction_serialized on at the DELETE) defers the delete's eviction until the
materialization is done and the control plane records template_evict_deferred: the check passes, also when that
event is written after both commands ended (the control plane records it after the completion commits). Main's host
unlinks the directory under the writer: the materialization is retried after "rename ... no such file or
directory" and the check fails. An eviction the host does not report as meeting the writer (before it, after
it, or alongside it with nothing reported) proves nothing: the attempt is repeated, sooner or later, and never
passes. Other templates' evictions on the same host are not the check's. The flag is on from the first
DELETE to the end of the check, templatePublishPrewarm is off for the run, and both are put back as read, also
after a failure; a skip whose put-back failed is a failure."""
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
ORG = "org_synthetic"
RENAME_ENOENT = ("template.materialize: cas.materialize rename: rename /data/templates/org__giga/rootfs.ext4.tmp.1.2 "
                 "/data/templates/org__giga/rootfs.ext4: no such file or directory")


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).isoformat()


class World:
    """The API and one host. modes: one host behaviour per attempt (the last repeats). "serialized": the fix,
    when the DELETE's eviction carries the flag; "main": recursive unlink under the writer; "early" / "late":
    the eviction runs before the writer registers / after it left; "quiet": a host that never defers, its
    eviction picked while the materialization runs; "fast": the materialization ends before any DELETE;
    "evict_retried_late": the delete's eviction is retried under a new id, and its cmd_retry event (the only link
    between the two ids) can be read only after both rows ended, as hosts.ts writes it; "quiet_foreign": quiet,
    while another template's eviction on the host is deferred. refuse_read: the events read (1 = the first after
    the DELETE) that answers 503.
    event_lag: seconds after the eviction ended before its template_evict_deferred event can be read. The control
    plane writes it after the completion commits, without waiting for it: 37-56 ms on the lane (49 deferrals,
    2026-12-09..11), so the default is 0.04. A row's attempts counts its completions, as host_commands.attempts
    does (hosts.ts adds one per completion, and a retry carries it to the new row)."""

    def __init__(self, modes=("serialized",), flag=None, has_flag=True, put_code=200, prewarm=None, foreign=False,
                 event_lag=0.04, refuse_read=None):
        self.modes, self.put_code, self.foreign, self.event_lag = list(modes), put_code, foreign, event_lag
        self.refuse_read, self.event_reads, self.rewrite = refuse_read, 0, None
        self.config = {te.FLAG: flag or {"key": te.FLAG, "value": False, "source": "default"}} if has_flag else {}
        self.overrides = {ORG: dict(prewarm)} if prewarm is not None else {}
        self.config_calls, self.templates, self.deleted, self.rows, self.events = [], 0, [], {}, []
        self.release, self.n, self.attempt, self.lock = {}, 0, -1, threading.Lock()
        self.flag_at_delete = []

    def _id(self, p):
        with self.lock:
            self.n += 1
            return f"{p}_{self.n:04d}"

    def mode(self):
        return self.modes[min(self.attempt, len(self.modes) - 1)]

    def flag_on(self):
        return self.config.get(te.FLAG, {}).get("value") is True

    def req(self, method, path, body=None, headers=None):
        p = path.split("?")[0]
        if p == "/v1/me":
            return 200, {"orgId": ORG}, 1.0
        if p == "/internal/admin/config.json":
            rows = list(self.config.values()) + [{"key": te.OVERRIDES, "value": self.overrides, "source": "db"}]
            return 200, {"config": rows}, 1.0
        if p == f"/internal/admin/config/{te.FLAG}":
            self.config_calls.append((method, (body or {}).get("value")))
            if method == "PUT":
                if self.put_code != 200:
                    return self.put_code, {"error": "refused"}, 1.0
                self.config[te.FLAG] = {"key": te.FLAG, "value": body["value"], "source": "db"}
            else:
                self.config[te.FLAG] = {"key": te.FLAG, "value": False, "source": "default"}
            return 200, {"ok": True}, 1.0
        if p == f"/internal/admin/org-overrides/{ORG}":
            self.config_calls.append(("PATCH", body))
            entry = self.overrides.setdefault(ORG, {})
            entry.update(body.get("set") or {})
            for k in body.get("unset") or []:
                entry.pop(k, None)
            return 200, {"ok": True}, 1.0
        if p == "/v1/templates/from-patch":
            self.templates += 1
            self.attempt += 1
            return 202, {"id": f"tpl_synthetic_{self.templates}"}, 1.0
        if p.endswith("/materialize"):
            return self.materialize(p.split("/")[3])
        if method == "DELETE" and p.startswith("/v1/templates/"):
            return self.delete(p.split("/")[3])
        if p == "/internal/admin/commands.json":
            q = path.split("q=")[1].split("&")[0]
            if q == "template.evict" and self.rewrite:  # the DELETE's own read still sees the first id
                first, retry, reads = self.rewrite
                if reads:
                    self.rewrite = (first, retry, reads - 1)
                else:
                    row = self.rows.pop(first)
                    row["id"], self.rows[retry], self.rewrite = retry, row, None
            rows = sorted(self.rows.values(), key=lambda r: r["createdAt"], reverse=True)
            return 200, {"rows": [dict(r) for r in rows if r["op"] == q]}, 1.0
        if p == f"/internal/admin/hosts/{HOST}/events":
            if self.foreign and self.deleted and "cmd_foreign_1" not in self.rows:
                self.add_foreign()
            self.event_reads += 1
            if self.event_reads == self.refuse_read:
                return 503, {"error": "deploying"}, 1.0
            now = time.time()
            return 200, [{k: v for k, v in e.items() if k != "visible"} for e in self.events
                         if e.get("visible", 0) <= now], 1.0
        raise AssertionError(f"unexpected {method} {path}")

    def add_foreign(self):
        """Another template's eviction on the same host, queued after the DELETE: failed, with a race text."""
        now = time.time()
        fid = "cmd_foreign_1"
        self.rows[fid] = {"id": fid, "hostId": HOST, "op": "template.evict", "status": "failed", "attempts": 1,
                          "createdAt": iso(now), "pickedAt": iso(now), "finishedAt": iso(now),
                          "errorMessage": "unlinkat /data/templates/org__other: directory not empty"}
        self.events.append({"ts": iso(now), "kind": "cmd_failed", "context": {"commandId": fid, "op": "template.evict",
                            "errorMessage": "unlinkat /data/templates/org__other: directory not empty"}})

    def materialize(self, tid):
        now = time.time()
        cmd = self._id("cmd")
        row = {"id": cmd, "hostId": HOST, "op": "template.materialize", "status": "in_progress", "attempts": 0,
               "createdAt": iso(now), "pickedAt": iso(now + 0.01), "finishedAt": None, "errorMessage": None}
        self.rows[cmd] = row
        if self.mode() == "fast":
            row.update(status="done", attempts=1, finishedAt=iso(now + 0.02))
            return 200, {"template_id": tid, "status": "ready", "queued": 1, "host_id": HOST, "command_id": cmd}, 1.0
        self.release.setdefault(tid, threading.Event()).wait(5)
        if self.mode() == "main":  # the waited id was rotated by the retry: the request saw no end
            return 202, {"template_id": tid, "status": "in_progress", "queued": 1, "host_id": HOST, "command_id": cmd}, 1.0
        return 200, {"template_id": tid, "status": "ready", "queued": 1, "host_id": HOST, "command_id": cmd}, 1.0

    def delete(self, tid):
        self.deleted.append(tid)
        self.event_reads = 0
        self.flag_at_delete.append(self.flag_on())
        mat = next((r for r in self.rows.values() if r["op"] == "template.materialize" and r["status"] == "in_progress"), None)
        now = time.time()
        ev = {"id": self._id("cmd"), "hostId": HOST, "op": "template.evict", "attempts": 1, "createdAt": iso(now),
              "pickedAt": iso(now + 0.05), "errorMessage": None, "status": "done", "finishedAt": iso(now + 0.06)}
        other = {"id": self._id("cmd"), "hostId": "host_synthetic_b", "op": "template.evict", "attempts": 1,
                 "createdAt": iso(now), "pickedAt": iso(now + 0.05), "errorMessage": None, "status": "done",
                 "finishedAt": iso(now + 0.06)}
        mode = self.mode()
        if mat is None:
            pass
        elif mode == "evict_retried" and self.flag_on():  # the first wait timed out; the retry deferred
            first, ev["id"] = ev["id"], self._id("cmd")
            mat.update(status="done", attempts=1, finishedAt=iso(now + 2.0))
            ev.update(attempts=2, finishedAt=iso(now + 2.05))
            self.events.append({"ts": iso(now + 1.0), "kind": "cmd_retry", "severity": "warn",
                                "context": {"commandId": ev["id"], "retriedFrom": first, "op": "template.evict",
                                            "reason": "template.evict deferred: materialize in flight: context deadline exceeded"}})
            self.events.append({"ts": iso(now + 2.06), "kind": "template_evict_deferred", "severity": "info",
                                "visible": time.time() + self.event_lag,
                                "context": {"commandId": ev["id"], "op": "template.evict", "deferredMs": 950}})
        elif mode == "evict_retried_late" and self.flag_on():
            retry = self._id("cmd")
            mat.update(status="done", attempts=1, finishedAt=iso(now + 2.0))
            ev.update(attempts=2, finishedAt=iso(now + 2.05))
            self.rewrite = (ev["id"], retry, 1)
            self.events.append({"ts": iso(now + 1.0), "kind": "cmd_retry", "severity": "warn",
                                "visible": time.time() + self.event_lag,
                                "context": {"commandId": retry, "retriedFrom": ev["id"], "op": "template.evict",
                                            "reason": "template.evict deferred: materialize in flight: context deadline exceeded"}})
            self.events.append({"ts": iso(now + 2.06), "kind": "template_evict_deferred", "severity": "info",
                                "visible": time.time() + self.event_lag,
                                "context": {"commandId": retry, "op": "template.evict", "deferredMs": 950}})
        elif mode == "evict_lost":  # main's unlink met a file the writer had just published: retried
            first, ev["id"] = ev["id"], self._id("cmd")
            mat.update(status="done", attempts=1, finishedAt=iso(now + 1.0))
            ev.update(attempts=2, finishedAt=iso(now + 1.5))
            self.events.append({"ts": iso(now + 0.5), "kind": "cmd_retry", "severity": "warn",
                                "context": {"commandId": ev["id"], "retriedFrom": first, "op": "template.evict",
                                            "reason": "unlinkat /data/templates/org__giga: directory not empty"}})
        elif mode == "serialized" and self.flag_on():
            mat.update(status="done", attempts=1, finishedAt=iso(now + 2.0))
            ev.update(finishedAt=iso(now + 2.05))
            self.events.append({"ts": iso(now + 2.06), "kind": "template_evict_deferred", "severity": "info",
                                "visible": time.time() + self.event_lag,
                                "context": {"commandId": ev["id"], "op": "template.evict", "deferredMs": 1950}})
        elif mode in ("serialized", "main"):
            retry = self._id("cmd")
            self.events.append({"ts": iso(now + 1.0), "kind": "cmd_retry", "severity": "warn",
                                "message": f"template.materialize: failed — retry 1/2: {RENAME_ENOENT}",
                                "context": {"commandId": retry, "retriedFrom": mat["id"], "op": "template.materialize",
                                            "reason": RENAME_ENOENT}})
            del self.rows[mat["id"]]
            mat.update(id=retry, status="done", attempts=2, pickedAt=iso(now + 1.1), finishedAt=iso(now + 3.0))
            self.rows[retry] = mat
        elif mode == "early":  # the writer registers after the eviction already ran
            mat.update(status="done", attempts=1, pickedAt=iso(now + 0.5), finishedAt=iso(now + 2.0))
        elif mode == "late":  # the writer had left before the eviction was picked
            mat.update(status="done", attempts=1, pickedAt=iso(now - 2.0), finishedAt=iso(now))
        elif mode == "quiet_foreign":
            mat.update(status="done", attempts=1, pickedAt=iso(now - 1.0), finishedAt=iso(now + 1.0))
            fid = self._id("cmd_foreign")
            self.events.append({"ts": iso(now + 1.1), "kind": "template_evict_deferred", "severity": "info",
                                "visible": time.time() + self.event_lag,
                                "context": {"commandId": fid, "op": "template.evict", "deferredMs": 700}})
        elif mode == "quiet":  # picked while the materialization ran; nothing deferred, nothing lost
            mat.update(status="done", attempts=1, pickedAt=iso(now - 1.0), finishedAt=iso(now + 1.0))
        self.rows[ev["id"]], self.rows[other["id"]] = ev, other
        self.release.setdefault(tid, threading.Event()).set()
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


GRACE_S = 0.3  # EVENT_GRACE_S in these tests


def run(world, key=True, first=0.05, pauses=None, presign=None, attempts=None):
    ctx = FakeCtx(world, key)
    dropped = []
    with mock.patch.object(te, "shared_template", lambda c: ("tpl_synthetic_src", "giga-deep-synthetic")), \
            mock.patch.object(te, "presign", presign or (lambda c: ("build-contexts/synthetic", "https://s3.invalid/x"))), \
            mock.patch.object(te, "upload_presigned", lambda c, u, d: None), \
            mock.patch.object(te, "wait_template", lambda c, t, s: "ready"), \
            mock.patch.object(te, "drop_template", lambda c, t: dropped.append(t) or (200, {})), \
            mock.patch.object(te.core, "request_pause", lambda c, s, *a, **k: pauses.append(s) if pauses is not None else None), \
            mock.patch.object(te, "PATCH_MB", 0), mock.patch.object(te, "FIRST_DELAY_S", first), \
            mock.patch.object(te, "MIN_DELAY_S", 0.0125), mock.patch.object(te, "MAX_DELAY_S", 0.4), \
            mock.patch.object(te, "SETTLE_S", 1), mock.patch.object(te, "EVENT_GRACE_S", GRACE_S), \
            mock.patch.object(te, "EVENT_POLL_S", 0.01), mock.patch.object(te, "SETTLE_POLL_S", 0.01), \
            mock.patch.object(te, "ATTEMPTS", attempts or te.ATTEMPTS):
        try:
            te.delete_during_materialize(ctx)
        except (Fail, Skip) as e:
            return ctx, dropped, e
    return ctx, dropped, None


PREWARM_OFF, PREWARM_UNSET = ("PATCH", {"set": {te.PREWARM: False}}), ("PATCH", {"unset": [te.PREWARM]})


class DeleteDuringMaterialize(unittest.TestCase):
    def test_a_serialized_host_that_reports_its_deferral_passes(self):
        w = World(["serialized"])
        ctx, dropped, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(w.config_calls, [PREWARM_OFF, ("PUT", True), ("DELETE", None), PREWARM_UNSET])
        self.assertEqual(w.flag_at_delete, [True])
        self.assertEqual(ctx.metrics.get("exercised_attempt"), 1)
        self.assertEqual(ctx.timings.get("evict_deferred"), [1950.0])
        self.assertEqual(dropped, [])  # the DELETE under test removed it

    def test_a_deferral_recorded_after_both_commands_ended_still_counts(self):
        # Gate effc832a8 (2026-12-11): the host deferred two evictions 200 ms each and the control plane recorded
        # both, 38 and 42 ms after the eviction ended; the check had read the events before that, saw both rows
        # done and stopped looking: "no attempt met a writer". Every failed gate of 2026-12-09..11 had 2 to 5.
        w = World(["serialized"], event_lag=GRACE_S / 3)
        ctx, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics.get("exercised_attempt"), 1)
        self.assertEqual(ctx.timings.get("evict_deferred"), [1950.0])

    def test_a_deferral_recorded_after_the_grace_is_not_waited_for(self):
        # The wait for the events is bounded: a deferral the control plane has not recorded EVENT_GRACE_S after both
        # commands ended is no proof.
        w = World(["serialized"], event_lag=30)
        t0 = time.monotonic()
        ctx, _, err = run(w, attempts=2)
        self.assertIsInstance(err, Fail)
        self.assertIn("no attempt met a writer", str(err))
        self.assertEqual(w.templates, 2)
        self.assertLess(time.monotonic() - t0, 2 * (GRACE_S + 0.4) + 1)  # each: its DELETE delay + the grace

    def test_a_retried_eviction_is_followed_once_its_retry_event_is_written(self):
        # Review of this fix: a retry rewrites the eviction's row under a new id before the cmd_retry event that
        # links the two is written. In between, the DELETE's eviction has no row: it has not ended, it is not
        # "no eviction on the materializing host".
        w = World(["evict_retried_late"], event_lag=GRACE_S / 3)
        ctx, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics.get("exercised_attempt"), 1)
        self.assertEqual(ctx.timings.get("evict_deferred"), [950.0])

    def test_another_evictions_deferral_in_the_grace_does_not_count(self):
        w = World(["quiet_foreign"], event_lag=GRACE_S / 3)
        ctx, _, err = run(w, attempts=2)
        self.assertIsInstance(err, Fail)
        self.assertIn("no attempt met a writer", str(err))
        self.assertEqual(sum(e["kind"] == "template_evict_deferred" for e in w.events), 2)  # both read, neither its

    def test_a_refused_read_in_the_grace_is_no_answer_yet(self):
        # 2: the first re-read after both commands ended. Before this fix's grace there was one read per attempt;
        # with it there are several, and one 503 in them must not fail the gate.
        w = World(["serialized"], event_lag=GRACE_S / 3, refuse_read=2)
        ctx, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics.get("exercised_attempt"), 1)
        self.assertTrue([n for n in ctx.notes if "refused" in n], ctx.notes)

    def test_mains_recursive_unlink_fails_and_everything_is_put_back(self):
        w = World(["main"])
        _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("cas.materialize rename", str(err))
        self.assertIn("no such file or directory", str(err))
        self.assertEqual(w.config_calls, [PREWARM_OFF, ("PUT", True), ("DELETE", None), PREWARM_UNSET])

    def test_a_flag_the_delete_never_saw_fails_on_a_serialized_host(self):
        w = World(["serialized"])
        with mock.patch.object(World, "flag_on", lambda self: False):
            _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("rename", str(err))

    def test_an_eviction_alongside_the_writer_with_nothing_reported_never_passes(self):
        w = World(["quiet"])
        ctx, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("no attempt met a writer", str(err))
        self.assertEqual(w.templates, te.ATTEMPTS)
        self.assertNotIn("exercised_attempt", ctx.metrics)

    def test_an_eviction_retried_under_a_new_id_is_still_the_deletes(self):
        w = World(["evict_retried"])
        ctx, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(ctx.timings.get("evict_deferred"), [950.0])
        w = World(["evict_lost"])
        _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("directory not empty", str(err))

    def test_a_delete_that_beat_the_enqueue_sends_the_next_delete_later(self):
        w = World(["serialized"])
        real = w.materialize

        def late_enqueue(tid):
            if w.attempt == 0:
                w.release.setdefault(tid, threading.Event()).wait(5)
                return 409, {"code": "template_deprecated"}, 1.0
            return real(tid)
        w.materialize = late_enqueue
        ctx, _, err = run(w, first=0.05)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics.get("delete_after_s"), 0.1)
        self.assertIn("nothing was queued", ctx.notes[0])

    def test_an_early_eviction_sends_the_next_delete_later_then_passes(self):
        w = World(["early", "serialized"])
        ctx, _, err = run(w, first=0.05)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics.get("exercised_attempt"), 2)
        # attempts counts completions: a materialization that ran once was not retried (gate effc832a8 noted
        # "retried 1 time(s) for another reason: None" on every attempt)
        self.assertFalse([n for n in ctx.notes if "retried" in n], ctx.notes)
        # aimed 1.2 s later (picked 0.05 s after the DELETE, materialization 0.5..2.0 s), held to MAX_DELAY_S 0.4
        self.assertEqual(ctx.metrics.get("delete_after_s"), 0.4)

    def test_the_flag_goes_on_once_for_every_attempt_and_back_once(self):
        # Gate of 2026-12-09: six attempts each turned the flag on (a 25 s config refresh) and off again; 363 s.
        w = World(["early", "early", "serialized"])
        pauses = []
        ctx, _, err = run(w, pauses=pauses)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics.get("exercised_attempt"), 3)
        self.assertEqual(w.flag_at_delete, [True, True, True])
        self.assertEqual(w.config_calls, [PREWARM_OFF, ("PUT", True), ("DELETE", None), PREWARM_UNSET])
        self.assertEqual(pauses, [te.CONFIG_REFRESH_S, te.CONFIG_REFRESH_S])  # prewarm off, the flag's one turn-on

    def test_a_skip_whose_flag_put_back_failed_is_a_failure(self):
        # The flag is on across attempts, so a later attempt's skip (object storage 503) can leave it on.
        w = World(["early", "serialized"])
        real_req, calls = w.req, []

        def req(method, path, body=None, headers=None):
            if method == "DELETE" and path.startswith(f"/internal/admin/config/{te.FLAG}"):
                return 500, {"error": "down"}, 1.0
            return real_req(method, path, body, headers)
        w.req = req

        def presign(c):
            calls.append(1)
            if len(calls) > 1:
                raise Skip("object storage answered 503")
            return "build-contexts/synthetic", "https://s3.invalid/x"
        ctx, _, err = run(w, presign=presign)
        self.assertIsInstance(err, Fail)
        self.assertIn(f"restoring {te.FLAG} -> 500", str(err))

    def test_a_late_eviction_sends_the_next_delete_sooner(self):
        w = World(["late", "serialized"])
        ctx, _, err = run(w, first=0.05)
        self.assertIsNone(err)
        # aimed 1.05 s sooner (picked 0.05 s after a materialization that ran -2.0..0 s), held to MIN_DELAY_S 0.0125
        self.assertEqual(ctx.metrics.get("delete_after_s"), 0.0125)

    def test_another_templates_eviction_on_the_host_is_not_the_checks(self):
        w = World(["serialized"], foreign=True)
        _, _, err = run(w)
        self.assertIsNone(err)
        self.assertIn("cmd_foreign_1", w.rows)

    def test_no_operator_key_skips_before_anything(self):
        w = World()
        ctx, _, err = run(w, key=False)
        self.assertIsInstance(err, Skip)
        self.assertEqual(ctx.calls, [])

    def test_a_control_plane_without_the_flag_fails_before_changing_anything(self):
        w = World(has_flag=False)
        _, _, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("predates", str(err))
        self.assertEqual((w.templates, w.config_calls), (0, []))

    def test_a_refused_flag_write_deletes_the_template_and_puts_everything_back(self):
        # A write that failed may still have landed (a timeout): the value as read is written back anyway.
        w = World(put_code=403)
        _, dropped, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertEqual(dropped, ["tpl_synthetic_1"])
        self.assertEqual(w.config_calls, [PREWARM_OFF, ("PUT", True), ("DELETE", None), PREWARM_UNSET])

    def test_a_materialization_that_ends_first_is_never_a_pass_and_every_template_goes(self):
        w = World(["fast"])
        _, dropped, err = run(w)
        self.assertIsInstance(err, Fail)
        self.assertIn("before the delete", str(err))
        self.assertEqual(dropped, [f"tpl_synthetic_{i}" for i in range(1, te.ATTEMPTS + 1)])
        self.assertEqual(w.deleted, [])

    def test_values_already_set_are_left_or_put_back_as_stored(self):
        w = World(["serialized"], flag={"key": te.FLAG, "value": True, "source": "db"}, prewarm={te.PREWARM: False})
        _, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(w.config_calls, [])
        w = World(["serialized"], flag={"key": te.FLAG, "value": False, "source": "db"}, prewarm={te.PREWARM: True})
        _, _, err = run(w)
        self.assertIsNone(err)
        self.assertEqual(w.config_calls, [PREWARM_OFF, ("PUT", True), ("PUT", False), ("PATCH", {"set": {te.PREWARM: True}})])


class Parts(unittest.TestCase):
    SEEN = {"materialize": (200, {"status": "ready"}), "delete": (200, {"state": "deprecated"})}

    def rows(self):
        mat = {"id": "cmd_m", "op": "template.materialize", "status": "done", "attempts": 0, "createdAt": iso(100),
               "pickedAt": iso(100), "finishedAt": iso(110)}
        return mat, [{"id": "cmd_e", "op": "template.evict", "status": "done", "createdAt": iso(101),
                      "pickedAt": iso(101), "finishedAt": iso(110.2)}]

    def test_a_reported_deferral_is_a_clean_meeting(self):
        mat, ev = self.rows()
        self.assertEqual(te.judge(self.SEEN, mat, ev, [], [{"kind": "template_evict_deferred"}]), (True, []))

    def test_overlapping_timestamps_alone_are_no_meeting(self):
        mat, ev = self.rows()
        self.assertEqual(te.judge(self.SEEN, mat, ev, [], []), (False, []))

    def test_a_met_eviction_or_materialization_that_did_not_end_done_is_a_problem(self):
        mat, ev = self.rows()
        ev[0].update(status="failed", errorMessage="template.evict deferred: materialize in flight: deadline")
        self.assertIn("template.evict deferred", te.judge(self.SEEN, mat, ev, [], [{}])[1][0])
        mat, ev = self.rows()
        mat.update(status="failed", errorMessage="boom")
        self.assertIn("ended failed", te.judge(self.SEEN, mat, ev, [], [{}])[1][0])
        seen = dict(self.SEEN, materialize=(502, {"status": "failed", "code": "materialize_failed"}))
        self.assertIn("answered 502", te.judge(seen, *self.rows(), [], [{}])[1][0])

    def test_race_and_deferral_events_count_only_for_the_checks_commands(self):
        evs = [{"ts": iso(105), "kind": "cmd_retry", "context": {"commandId": "cmd_m2", "retriedFrom": "cmd_m", "reason": RENAME_ENOENT}},
               {"ts": iso(105), "kind": "cmd_failed", "context": {"commandId": "cmd_x", "errorMessage": "directory not empty"}},
               {"ts": iso(105), "kind": "cmd_failed", "context": {"commandId": "cmd_e", "errorMessage": "permission denied"}},
               {"ts": iso(106), "kind": "template_evict_deferred", "context": {"commandId": "cmd_e", "deferredMs": 900}},
               {"ts": iso(106), "kind": "template_evict_deferred", "context": {"commandId": "cmd_y", "deferredMs": 900}}]
        ids = te.lineage({"cmd_m", "cmd_e"}, evs)
        self.assertEqual(ids, {"cmd_m", "cmd_m2", "cmd_e"})
        self.assertEqual(len(te.race_events(evs, ids)), 1)
        self.assertEqual(len(te.deferrals(evs, {"cmd_e"})), 1)

    def test_a_miss_with_host_times_aims_the_next_delete_at_the_middle(self):
        # gate 88c101b81 (2026-12-07): the materialization ran 30 ms; an eviction picked 0.2 s after its middle
        mat = {"pickedAt": iso(1000.300), "finishedAt": iso(1000.330)}
        off, win = te.aim(mat, [{"pickedAt": iso(1000.515)}])
        self.assertAlmostEqual(off, 0.2, places=3)
        self.assertAlmostEqual(win, 0.03, places=3)
        self.assertEqual(te.next_delay(0.5, {"dir": -1, "offset_s": off}), 0.3)
        # 0.1 s before the middle: 0.1 s later, not doubled
        self.assertEqual(te.next_delay(0.25, {"dir": 1, "offset_s": -0.1}), 0.35)
        self.assertEqual(te.aim(mat, []), (None, None))
        self.assertEqual(te.aim({"pickedAt": None}, [{"pickedAt": iso(1.0)}]), (None, None))

    def test_a_materialization_that_answered_first_puts_the_next_delete_inside_its_answer(self):
        self.assertEqual(te.next_delay(0.5, {"dir": -1, "answer_s": 0.08}), 0.04)
        self.assertEqual(te.next_delay(0.05, {"dir": -1, "answer_s": 0.4}), 0.025)   # never later than halving
        self.assertEqual(te.next_delay(0.5, {"dir": -1, "answer_s": 0.0}), 0.01)     # held to MIN_DELAY_S
        self.assertEqual(te.next_delay(0.125, {"dir": 1}), 0.25)                     # no times: doubled

    def test_the_aim_is_bracketed_between_the_last_early_and_late_delays(self):
        # Gate bc9c001b5 (2026-12-08), replayed: DELETEs at <0.19 s beat the enqueue (503, later), ones at >0.25 s
        # came after the writer (the host's times say 0.17 s sooner). Without the bracket the aim swung 0.18 <-> 0.36.
        def world(d):
            if d < 0.19:
                return {"dir": 1}
            if d > 0.25:
                return {"dir": -1, "offset_s": d - 0.182}
            return None
        delay, lo, hi, tried = 0.3566, None, None, []
        for _ in range(te.ATTEMPTS):
            tried.append(delay)
            got = world(delay)
            if got is None:
                break
            delay, lo, hi = te.step(delay, got, lo, hi)
        self.assertIsNone(world(tried[-1]), f"never inside the window: {tried}")
        self.assertLessEqual(len(tried), 5, tried)

    def test_a_bracket_whose_ends_cross_keeps_the_newer_end(self):
        d, lo, hi = te.step(0.3, {"dir": 1}, 0.1, 0.25)    # 0.3 came too early, though 0.25 came too late before
        self.assertEqual((lo, hi), (0.3, None))
        self.assertEqual(d, 0.6)                            # no bracket: doubled
        d, lo, hi = te.step(0.2, {"dir": -1}, 0.3, None)   # and back: 0.2 too late drops the 0.3 early end
        self.assertEqual((lo, hi), (None, 0.2))

    def test_an_aim_well_inside_the_bracket_is_kept(self):
        d, lo, hi = te.step(0.4, {"dir": -1, "offset_s": 0.1}, 0.1, None)
        self.assertEqual((d, lo, hi), (0.3, 0.1, 0.4))

    def test_a_short_window_grows_the_next_patch(self):
        self.assertEqual(te.next_patch_mb(128, 0.03), te.MAX_PATCH_MB)    # 30 ms needs 10x: held to the cap
        self.assertEqual(te.next_patch_mb(128, 0.2), 192)                # 0.3 / 0.2 of 128
        self.assertEqual(te.next_patch_mb(100, 0.29), 104)               # rounded up
        self.assertEqual(te.next_patch_mb(128, 0.5), 128)                # wide enough: unchanged
        self.assertEqual(te.next_patch_mb(256, None), 256)               # no times: unchanged
        self.assertEqual(te.next_patch_mb(0, 0.01), 0)                   # the fake's empty patch stays empty

    def test_a_miss_says_which_way_the_next_delete_moves(self):
        mat, ev = self.rows()
        self.assertEqual(te.miss(self.SEEN, mat, ev)[1], 1)    # picked at 101 of 100..110: too early
        ev[0]["pickedAt"] = iso(109)
        self.assertEqual(te.miss(self.SEEN, mat, ev)[1], -1)   # picked at 109: too late
        self.assertEqual(te.miss(dict(self.SEEN, delete=None), None, [])[1], -1)


if __name__ == "__main__":
    unittest.main()

"""Local tests for checks_hot_pause: the registered check run end to end against a fake control plane that
answers as apps/api does (a granted, flagged org's /pause in place; the host's end of the window seen on GET).
They do not replace the live check (the pre-prod gate runs it on the lane)."""
import tempfile
import types
import unittest

import checks_hot_pause as c
from core import REGISTRY, Fail, Skip

ORG = "org_fake"
UNTIL = "2026-12-25T00:00:04.000Z"


class FakeCP:
    """A control plane plus one host. `hot`: the host keeps a granted pause in place; `miss`: how many granted
    pauses it stops as before first (a control plane the grant has not reached, a host at its memory line);
    `spill_saved`: what the stop at the window's end saves; `gets_to_spill`: GETs until the host reports it."""

    def __init__(self, *, flag=None, window=None, hot=True, miss=0, spill_saved=True, has_flag=True,
                 patch_answer_old=None, patch_fails_after=False, runs_on_delete=False, overrides_hidden=False,
                 hot_resume=True, wrong_restore=False, delete_fails=False, key=True, gets_to_spill=3,
                 stop_opt_in=None, stop_disk_only=False, knows_stop_field=True, set_put_back_fails=False,
                 knows_fast_field=True, running_after=True):
        f = tempfile.NamedTemporaryFile("w", delete=False)
        f.write("operator-key")
        f.close()
        self.t = types.SimpleNamespace(meta={"admin_key_file": f.name if key else "/nonexistent/key"})
        self.flag = flag                      # None: never stored (its default, off)
        self.entry = {} if window is None else {c.FIELD: window, "inflight": 5}
        if stop_opt_in is not None:
            self.entry[c.STOP_FIELD] = stop_opt_in
        self.stop_disk_only = stop_disk_only   # a /stop that saved only the disk (memory_saved false)
        self.knows_stop_field = knows_stop_field  # False: an API that predates the opt-in refuses the field
        self.set_put_back_fails = set_put_back_fails
        self.knows_fast_field = knows_fast_field
        self.running_after = running_after  # False: GET after a resume still says stopped (a broken resume)
        self.hot, self.miss, self.spill_saved, self.has_flag = hot, miss, spill_saved, has_flag
        self.hot_resume, self.wrong_restore, self.delete_fails = hot_resume, wrong_restore, delete_fails
        self.gets_to_spill = gets_to_spill
        # patch_answer_old: what the PATCH answers as "old" (None: the truth); patch_fails_after: the window PATCH
        # lands and then answers 500; runs_on_delete: a delete that lets the guest run again first.
        self.patch_answer_old, self.patch_fails_after = patch_answer_old, patch_fails_after
        self.runs_on_delete, self.overrides_hidden = runs_on_delete, overrides_hidden
        self.patches = 0
        self.box = {}
        self.calls, self.times, self.metrics, self.notes = [], {}, {}, []
        self.pauses = self.counter = 0

    # ── the API ──────────────────────────────────────────────────────────────
    def req(self, method, path, body=None, **kw):
        self.calls.append((method, path, body))
        base = path.split("?")[0]
        if base == "/v1/me":
            return 200, {"orgId": ORG}, 3
        if base == "/internal/admin/config.json":
            rows = [{"key": "flags.other", "value": 1, "source": "default"}]
            if self.has_flag:
                rows.append({"key": c.FLAG, "value": bool(self.flag), "source": "db" if self.flag is not None else "default"})
            if not self.overrides_hidden:
                rows.append({"key": c.OVERRIDES, "value": {ORG: dict(self.entry), "org_other": {c.FIELD: 9}} if self.entry
                             else {"org_other": {c.FIELD: 9}}, "source": "db"})
            return 200, {"config": rows}, 3
        if base == f"/internal/admin/config/{c.FLAG}":
            if method == "PUT":
                self.flag = body["value"]
                return 200, {"ok": True}, 3
            if self.delete_fails:
                return 500, {"error": "boom"}, 3
            self.flag = None
            return 200, {"ok": True}, 3
        if base == f"/internal/admin/org-overrides/{ORG}":
            fields = list((body.get("set") or {})) + list(body.get("unset") or [])
            if not self.knows_stop_field and c.STOP_FIELD in fields:
                return 400, {"error": f'field "{c.STOP_FIELD}" is not patchable'}, 3
            if not self.knows_fast_field and c.FAST_FIELD in fields:
                return 400, {"error": f'field "{c.FAST_FIELD}" is not patchable'}, 3
            if self.set_put_back_fails and self.patches >= 1:
                return 500, {"error": "boom"}, 3
            self.patches += 1
            old = dict(self.entry)
            for k, v in (body.get("set") or {}).items():
                self.entry[k] = v
            for k in body.get("unset") or []:
                self.entry.pop(k, None)
            if self.patch_fails_after and self.patches == 1:
                return 500, {"error": "the write landed, the answer did not"}, 3
            return 200, {"ok": True, "old": old if self.patch_answer_old is None else self.patch_answer_old,
                         "entry": dict(self.entry)}, 3
        sid = base.split("/")[3] if base.startswith("/v1/sandboxes/") else None
        b = self.box.get(sid)
        if b is None or b.get("deleted"):
            return 404, {"error": "not found"}, 3
        if method == "DELETE" and base == f"/v1/sandboxes/{sid}":
            if self.runs_on_delete:
                b.update(state="running", hot=False)
                b["deleting"] = True
                return 202, {"id": sid}, 30
            b.update(deleted=True)
            return 200, {"id": sid, "state": "deleted"}, 30
        if base.endswith("/pause"):
            self.pauses += 1
            granted = self.flag is True and (self.entry.get(c.FIELD) or 0) > 0
            if granted and self.hot and self.pauses > self.miss:
                b.update(state="stopped", hot=True, gets=0, saved=None)
                return 200, {"id": sid, "state": "stopped", "memory_saved": None, "memory_in_place": True,
                             "hot_pause_until": UNTIL}, 41
            b.update(state="stopped", hot=False, saved=True)
            return 200, {"id": sid, "state": "stopped", "memory_saved": True}, 900
        if base.endswith("/stop"):
            # A /stop pauses in place only for a granted org that also opted its /stop in (hotPauseStop).
            granted = self.flag is True and (self.entry.get(c.FIELD) or 0) > 0 and self.entry.get(c.STOP_FIELD) is True
            if granted and self.hot and not self.stop_disk_only:
                b.update(state="stopped", hot=True, gets=0, saved=None)
                return 200, {"id": sid, "state": "stopped", "memory_saved": None, "memory_in_place": True,
                             "hot_pause_until": UNTIL}, 44
            b.update(state="stopped", hot=False, saved=not self.stop_disk_only)
            return 200, {"id": sid, "state": "stopped", "memory_saved": not self.stop_disk_only}, 900
        if base.endswith("/resume"):
            was_hot = b["hot"]
            b.update(state="running", hot=False)
            if was_hot:
                ans = {"id": sid, "state": "running", "restore": "memory", "ram_restored": True}
                if self.hot_resume:
                    ans["hot_resume"] = True
                return 200, ans, 38
            restore = "memory" if b["saved"] else "disk_only"
            if self.wrong_restore:
                restore = "disk_only" if restore == "memory" else "memory"
            return 200, {"id": sid, "state": "running", "restore": restore, "ram_restored": restore == "memory"}, 430
        if base.endswith("/exec"):
            return (409, {"code": "sandbox_not_running"}, 3) if b["state"] != "running" else (200, {"exitCode": 0}, 3)
        if method == "GET":
            if b["hot"]:
                b["gets"] += 1
                if b["gets"] >= self.gets_to_spill:   # the window ran out: the host stopped it and reported it
                    b.update(hot=False, saved=self.spill_saved)
            state = b["state"] if self.running_after or b["state"] != "running" else "stopped"
            return 200, {"id": sid, "state": state, "hotPausedUntil": UNTIL if b["hot"] else None,
                         "memory_saved": b.get("saved")}, 3
        return 404, {}, 3

    # ── the ctx ──────────────────────────────────────────────────────────────
    def create(self, **kw):
        sid = f"sbx_fake{len(self.box)}"
        self.box[sid] = {"state": "running", "hot": False, "saved": None, "gets": 0}
        return sid, 500

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        if cmd == c.COUNTER:
            return ("4242\n",)
        if cmd.startswith("kill -0"):
            return ("alive\n",)
        if cmd == "cat /root/hp.cnt":
            self.counter += 3
            return (f"{self.counter}\n",)
        if cmd == "cat /root/hp.txt":
            return ("kept\n",)
        return ("",)

    def time(self, name, ms):
        self.times.setdefault(name, []).append(ms)

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)


def run(cp):
    return REGISTRY["lifecycle.hot_pause_resume"].fn(cp)


class HotPauseCheck(unittest.TestCase):
    def setUp(self):
        self._sleep = c._sleep
        c._sleep = lambda ctx, s: None

    def tearDown(self):
        c._sleep = self._sleep

    def test_registered_serial_and_heavy(self):
        k = REGISTRY["lifecycle.hot_pause_resume"]
        self.assertTrue(k.serial)
        self.assertEqual(k.cost, "heavy")

    def test_in_place_then_spilled_and_everything_put_back(self):
        cp = FakeCP()
        run(cp)
        self.assertEqual(cp.times["hot_pause_api"], [41, 41])
        self.assertEqual(cp.times["hot_resume_api"], [38])
        self.assertEqual(cp.times["spilled_resume_api"], [430])
        self.assertIn("hot_spill_reported", cp.times)
        self.assertEqual(cp.metrics["spilled_restore"], "memory")
        # Never stored before: deleted, not left at false; the org had no window: unset.
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})
        self.assertIn(("DELETE", f"/internal/admin/config/{c.FLAG}", None), cp.calls)

    def test_puts_back_a_stored_flag_and_an_earlier_window(self):
        cp = FakeCP(flag=False, window=30)
        run(cp)
        self.assertIs(cp.flag, False)
        self.assertEqual(cp.entry, {c.FIELD: 30, "inflight": 5})

    def test_a_pause_not_kept_in_place_is_tried_again(self):
        cp = FakeCP(miss=1)
        run(cp)
        self.assertTrue(any("try 2" in n for n in cp.notes), cp.notes)

    def test_never_in_place_fails_never_skips(self):
        cp = FakeCP(hot=False)
        with self.assertRaises(Fail) as e:
            run(cp)
        self.assertIn(f"no pause of {c.PAUSE_TRIES}", str(e.exception))
        self.assertEqual(cp.pauses, c.PAUSE_TRIES)
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})

    def test_a_resume_in_the_window_must_say_hot_resume(self):
        with self.assertRaises(Fail) as e:
            run(FakeCP(hot_resume=False))
        self.assertIn("hot_resume", str(e.exception))

    def test_a_spill_that_saved_no_memory_fails(self):
        cp = FakeCP(spill_saved=False)
        with self.assertRaises(Fail) as e:
            run(cp)
        self.assertIn("must save the memory", str(e.exception))
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})

    def test_a_resume_that_does_not_restore_the_saved_memory_fails(self):
        with self.assertRaises(Fail) as e:
            run(FakeCP(wrong_restore=True))
        self.assertIn("the resume restored", str(e.exception))

    def test_the_window_before_is_read_first_not_taken_from_the_patch_answer(self):
        # The PATCH answers a wrong "old" ({}): the window that was there is put back all the same.
        cp = FakeCP(window=30, patch_answer_old={})
        run(cp)
        self.assertEqual(cp.entry, {c.FIELD: 30, "inflight": 5})

    def test_a_patch_that_lands_then_errors_still_puts_the_window_back(self):
        cp = FakeCP(window=30, patch_fails_after=True)
        with self.assertRaises(Fail):
            run(cp)
        self.assertEqual(cp.entry, {c.FIELD: 30, "inflight": 5})

    def test_unreadable_overrides_change_nothing(self):
        cp = FakeCP(window=30, overrides_hidden=True)
        with self.assertRaises(Fail):
            run(cp)
        self.assertFalse([x for x in cp.calls if x[0] in ("PUT", "PATCH", "DELETE")])

    def test_a_delete_while_hot_paused_ends_the_box(self):
        cp = FakeCP()
        run(cp)
        sid = next(iter(cp.box))
        self.assertTrue(cp.box[sid].get("deleted"))
        self.assertIn(("DELETE", f"/v1/sandboxes/{sid}", None), cp.calls)

    def test_a_delete_that_lets_the_guest_run_again_fails(self):
        with self.assertRaises(Fail) as e:
            run(FakeCP(runs_on_delete=True))
        self.assertIn("ran again", str(e.exception))

    def test_a_window_never_reported_fails(self):
        mono = [0.0]
        real = c.time.monotonic
        c.time.monotonic = lambda: mono.__setitem__(0, mono[0] + 5) or mono[0]
        try:
            with self.assertRaises(Fail) as e:
                run(FakeCP(gets_to_spill=10 ** 9))
        finally:
            c.time.monotonic = real
        self.assertIn("did not report the end", str(e.exception))

    def test_what_it_cannot_put_back_fails_it(self):
        with self.assertRaises(Fail) as e:
            run(FakeCP(delete_fails=True))
        self.assertIn("not put back", str(e.exception))

    def test_an_api_without_the_flag_skips_and_writes_nothing(self):
        cp = FakeCP(has_flag=False)
        with self.assertRaises(Skip):
            run(cp)
        self.assertFalse([x for x in cp.calls if x[0] in ("PUT", "PATCH", "DELETE")])

    def test_no_operator_credential_skips(self):
        with self.assertRaises(Skip):
            run(FakeCP(key=False))

    def test_is_hot(self):
        self.assertTrue(c.is_hot({"memory_saved": None, "memory_in_place": True, "hot_pause_until": UNTIL}))
        self.assertFalse(c.is_hot({"memory_saved": True}))
        self.assertFalse(c.is_hot({"memory_saved": True, "memory_in_place": True, "hot_pause_until": UNTIL}))


def run_stop(cp):
    return REGISTRY["lifecycle.hot_pause_stop"].fn(cp)


class HotPauseStopCheck(unittest.TestCase):
    def setUp(self):
        self._sleep = c._sleep
        c._sleep = lambda ctx, s: None

    def tearDown(self):
        c._sleep = self._sleep

    def test_registered_serial_and_heavy(self):
        k = REGISTRY["lifecycle.hot_pause_stop"]
        self.assertTrue(k.serial)
        self.assertEqual(k.cost, "heavy")

    def test_a_plain_stop_in_place_then_hot_resume_and_everything_put_back(self):
        cp = FakeCP()
        run_stop(cp)
        self.assertEqual(cp.times["hot_stop_api"], [44])
        self.assertEqual(cp.times["hot_stop_resume_api"], [38])
        self.assertIn(("PATCH", f"/internal/admin/org-overrides/{ORG}", {"set": {c.FIELD: c.WINDOW_S, c.STOP_FIELD: True}}), cp.calls)
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})

    def test_puts_back_an_earlier_window_and_opt_in(self):
        cp = FakeCP(flag=True, window=30, stop_opt_in=False)
        run_stop(cp)
        self.assertIs(cp.flag, True)
        self.assertEqual(cp.entry, {c.FIELD: 30, "inflight": 5, c.STOP_FIELD: False})

    def test_a_stop_never_in_place_fails(self):
        cp = FakeCP(hot=False)
        with self.assertRaises(Fail) as e:
            run_stop(cp)
        self.assertIn(f"no /stop of {c.PAUSE_TRIES}", str(e.exception))
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})

    def test_a_stop_that_saved_only_the_disk_fails_at_once(self):
        cp = FakeCP(stop_disk_only=True)
        with self.assertRaises(Fail) as e:
            run_stop(cp)
        self.assertIn("memory_saved false", str(e.exception))
        self.assertEqual(cp.entry, {})

    def test_a_resume_in_the_window_must_say_hot_resume(self):
        with self.assertRaises(Fail) as e:
            run_stop(FakeCP(hot_resume=False))
        self.assertIn("hot_resume", str(e.exception))

    def test_no_operator_credential_skips(self):
        with self.assertRaises(Skip):
            run_stop(FakeCP(key=False))

    def test_an_api_without_the_opt_in_skips_and_changes_nothing(self):
        cp = FakeCP(knows_stop_field=False)
        with self.assertRaises(Skip):
            run_stop(cp)
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})
        self.assertFalse([x for x in cp.calls if x[0] == "PUT"])

    def test_put_back_is_one_patch_of_both_fields(self):
        cp = FakeCP(window=30)
        run_stop(cp)
        self.assertEqual(cp.entry, {c.FIELD: 30, "inflight": 5})
        last = [x for x in cp.calls if x[0] == "PATCH"][-1]
        self.assertEqual(last[2], {"set": {c.FIELD: 30}, "unset": [c.STOP_FIELD]})

    def test_a_failed_put_back_fails_the_check(self):
        with self.assertRaises(Fail) as e:
            run_stop(FakeCP(set_put_back_fails=True))
        self.assertIn("not put back", str(e.exception))


def run_fast(cp):
    return REGISTRY["lifecycle.hot_resume_fast"].fn(cp)


class HotResumeFastCheck(unittest.TestCase):
    def setUp(self):
        self._sleep = c._sleep
        c._sleep = lambda ctx, s: None

    def tearDown(self):
        c._sleep = self._sleep

    def test_registered_serial_and_heavy(self):
        k = REGISTRY["lifecycle.hot_resume_fast"]
        self.assertTrue(k.serial)
        self.assertEqual(k.cost, "heavy")

    def test_a_hot_resume_and_everything_put_back(self):
        cp = FakeCP()
        run_fast(cp)
        self.assertEqual(cp.times["hot_fast_resume_api"], [38])
        self.assertIn(("PATCH", f"/internal/admin/org-overrides/{ORG}",
                       {"set": {c.FIELD: c.WINDOW_S, c.VIA_START: True, c.FAST_FIELD: True}}), cp.calls)
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})

    def test_puts_back_what_the_org_had(self):
        cp = FakeCP(flag=True, window=30)
        cp.entry[c.VIA_START] = True
        run_fast(cp)
        self.assertIs(cp.flag, True)
        self.assertEqual(cp.entry, {c.FIELD: 30, "inflight": 5, c.VIA_START: True})
        last = [x for x in cp.calls if x[0] == "PATCH"][-1]
        self.assertEqual(last[2], {"set": {c.FIELD: 30, c.VIA_START: True}, "unset": [c.FAST_FIELD]})

    def test_a_resume_that_is_not_hot_fails(self):
        with self.assertRaises(Fail) as e:
            run_fast(FakeCP(hot_resume=False))
        self.assertIn("hot_resume", str(e.exception))

    def test_a_box_not_running_after_fails(self):
        with self.assertRaises(Fail) as e:
            run_fast(FakeCP(running_after=False))
        self.assertIn("state=", str(e.exception))

    def test_an_api_without_the_setting_skips_and_changes_nothing(self):
        cp = FakeCP(knows_fast_field=False)
        with self.assertRaises(Skip):
            run_fast(cp)
        self.assertIsNone(cp.flag)
        self.assertEqual(cp.entry, {})
        self.assertFalse([x for x in cp.calls if x[0] == "PUT"])

    def test_no_operator_credential_skips(self):
        with self.assertRaises(Skip):
            run_fast(FakeCP(key=False))


if __name__ == "__main__":
    unittest.main()

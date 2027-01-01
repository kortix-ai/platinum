"""checks_snapshot_pipelined.py grants its org the completePipelinedSnapshot override with the operator key and must put the org
back whenever it tried to set it, inside ctx.cleanup_phase(): after a deadline in the settle wait, after a set whose answer was lost, and after
an answer without the field, without hiding why the check failed. A refused set (not patchable) wrote nothing and is
not undone. Offline: the admin calls and the ctx are faked. unittest only (the guard runner has no pytest)."""
import contextlib
import types
import unittest
from unittest import mock

import checks_snapshot_pipelined as m
import core
from dynamic_cases import Incomplete


class FakeOverride:
    """The admin PATCH: records every body it sends; `first` decides what the set does. Past the case's deadline
    (ctx.expired) a request outside ctx.cleanup_phase() raises Incomplete before anything is sent, as Ctx.req's
    guard does on the lane."""
    def __init__(self, first="ok", stored=None, entry=True):
        self.first, self.stored, self.entry, self.calls = first, stored, entry, []

    def __call__(self, ctx, admin, org, body):
        if ctx.expired and not ctx.cleaning:
            raise Incomplete("deadline")
        self.calls.append(body)
        if len(self.calls) == 1:
            if self.first == "lost":
                raise core.Fail("PATCH /internal/admin/org-overrides/org_x -> 0: timed out")
            if self.first == "refused":
                raise core.Fail("PATCH /internal/admin/org-overrides/org_x -> 400: completePipelinedSnapshot is not patchable")
            old = {} if self.stored is None else {m.FIELD: self.stored}
            return {"ok": True, "old": old, "entry": {m.FIELD: True} if self.entry else {}}
        return {"ok": True, "old": {}, "entry": {}}


class PutBack(unittest.TestCase):
    def setUp(self):
        self.notes = []

        def create():
            raise core.Fail("no capacity for the check's sandbox")
        self.ctx = types.SimpleNamespace(
            t=types.SimpleNamespace(meta={}), run_id="r1", expired=False, cleaning=False,
            req=lambda *a, **k: (200, {"orgId": "org_x"}, 1.0), create=create,
            metric=lambda *a: None, note=self.notes.append)

        @contextlib.contextmanager
        def cleanup_phase(timeout=None):
            self.ctx.cleaning = True
            try:
                yield
            finally:
                self.ctx.cleaning = False
        self.ctx.cleanup_phase = cleanup_phase
        for name, value in (("_operator_key", lambda ctx: "ADMINKEY"), ("request_pause", lambda ctx, s: None)):
            p = mock.patch.object(m, name, value)
            p.start()
            self.addCleanup(p.stop)

    def run_check(self, api, pause=None):
        patches = [mock.patch.object(m, "_override", api)]
        if pause:
            patches.append(mock.patch.object(m, "request_pause", pause))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        return m.pipelined_contract(self.ctx)

    def test_a_deadline_in_the_settle_wait_puts_the_org_back(self):
        def pause(ctx, s):
            ctx.expired = True  # every later request outside cleanup_phase raises, as on the lane
            raise Incomplete("deadline")
        api = FakeOverride()
        with self.assertRaises(Incomplete):
            self.run_check(api, pause)
        self.assertEqual(api.calls, [{"set": {m.FIELD: True}}, {"unset": [m.FIELD]}])

    def test_a_set_whose_answer_was_lost_is_undone(self):
        api = FakeOverride(first="lost")
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("timed out", str(e.exception))
        self.assertEqual(api.calls, [{"set": {m.FIELD: True}}, {"unset": [m.FIELD]}])

    def test_an_answer_without_the_field_is_still_undone(self):
        api = FakeOverride(entry=False)
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("no capacity", str(e.exception))
        self.assertEqual(api.calls, [{"set": {m.FIELD: True}}, {"unset": [m.FIELD]}])

    def test_the_stored_value_is_what_comes_back(self):
        api = FakeOverride(stored=False)
        with self.assertRaises(core.Fail):
            self.run_check(api)
        self.assertEqual(api.calls, [{"set": {m.FIELD: True}}, {"set": {m.FIELD: False}}])

    def test_a_refused_set_wrote_nothing_and_is_not_undone(self):
        api = FakeOverride(first="refused")
        with self.assertRaises(core.Fail) as e:
            self.run_check(api)
        self.assertIn("no capacity", str(e.exception))
        self.assertEqual(api.calls, [{"set": {m.FIELD: True}}])


if __name__ == "__main__":
    unittest.main()

"""sandbox.stop_pipelined_contract (checks_stop_complete_pipelined.py) turns its org's completePipelinedStop on with
the operator key and must put back what was stored, after any failure, without hiding why the check failed. It
never Skips: without the key, or on an API that has no such override, it checks the contract as the API is set.
Offline: the API is faked at the ctx. unittest only (the guard runner has no pytest)."""
import os
import tempfile
import types
import unittest
from unittest import mock

import checks_stop_complete_pipelined as sc
import core


class Api:
    """The admin and public API, as the check calls them through ctx.req."""

    def __init__(self, stored=None, patchable=True, restore_ok=True, set_answer=None, set_raises=None):
        self.stored, self.patchable, self.restore_ok, self.patches = stored, patchable, restore_ok, []
        self.set_answer, self.set_raises = set_answer, set_raises

    def req(self, method, path, body=None, **kw):
        if method == "GET" and path == "/v1/me":
            return 200, {"orgId": "org_x"}, 1.0
        if method == "PATCH" and path.startswith("/internal/admin/org-overrides/"):
            self.patches.append(body)
            if not self.patchable:
                return 400, {"error": f"{sc.FIELD} is not patchable"}, 1.0
            if len(self.patches) == 1:
                if self.set_raises:
                    raise self.set_raises
                if self.set_answer:
                    return self.set_answer
                return 200, {"ok": True, "old": {} if self.stored is None else {sc.FIELD: self.stored}}, 1.0
            return (200, {"ok": True, "old": {}}, 1.0) if self.restore_ok else (503, {"error": "unavailable"}, 1.0)
        raise AssertionError(f"unexpected {method} {path}")


class Check(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.key = os.path.join(self.tmp.name, "admin.key")
        with open(self.key, "w") as f:
            f.write("ADMINKEY\n")
        self.metrics, self.notes = {}, []
        p = mock.patch.object(sc, "request_pause", lambda ctx, s: None)
        p.start()
        self.addCleanup(p.stop)

    def ctx(self, api, admin=True, create=None):
        """A ctx whose requests, once its case guard has expired (`expired`), raise Incomplete as Ctx.req does,
        except inside cleanup_phase (core.py), which permits a bounded teardown."""
        import contextlib
        import dynamic_cases

        def no_capacity():
            raise core.Fail("no capacity for the check's sandbox")
        ctx = types.SimpleNamespace(
            t=types.SimpleNamespace(meta={"admin_key_file": self.key} if admin else {}), run_id="r1",
            create=create or no_capacity, metric=self.metrics.__setitem__, note=self.notes.append,
            expired=False, in_cleanup=False)

        def req(*a, **k):
            if ctx.expired and not ctx.in_cleanup:
                raise dynamic_cases.Incomplete("deadline")
            return api.req(*a, **k)

        @contextlib.contextmanager
        def cleanup_phase(timeout=None):
            ctx.in_cleanup = True
            try:
                yield
            finally:
                ctx.in_cleanup = False
        ctx.req, ctx.cleanup_phase = req, cleanup_phase
        return ctx

    def test_nothing_stored_is_put_back_as_nothing_after_a_failure(self):
        api = Api(stored=None)
        with self.assertRaises(core.Fail) as e:
            sc.stop_pipelined_contract(self.ctx(api))
        self.assertIn("no capacity", str(e.exception))
        self.assertEqual(api.patches, [{"set": {sc.FIELD: True}}, {"unset": [sc.FIELD]}])

    def test_a_stored_value_is_put_back(self):
        api = Api(stored=False)
        with self.assertRaises(core.Fail):
            sc.stop_pipelined_contract(self.ctx(api))
        self.assertEqual(api.patches, [{"set": {sc.FIELD: True}}, {"set": {sc.FIELD: False}}])

    def test_a_failed_restore_does_not_hide_why_the_check_failed(self):
        api = Api(stored=None, restore_ok=False)
        with self.assertRaises(core.Fail) as e:
            sc.stop_pipelined_contract(self.ctx(api))
        self.assertIn("no capacity", str(e.exception))
        self.assertIn("restore_failed", self.metrics)

    def test_no_operator_key_still_checks_the_contract(self):
        api, created = Api(), []

        def create():
            created.append(1)
            raise core.Fail("drove the contract")
        with self.assertRaises(core.Fail) as e:
            sc.stop_pipelined_contract(self.ctx(api, admin=False, create=create))
        self.assertEqual((str(e.exception), created, api.patches), ("drove the contract", [1], []))
        self.assertEqual(self.metrics.get("override"), "not set")

    def test_an_api_without_the_override_still_checks_the_contract(self):
        api, created = Api(patchable=False), []

        def create():
            created.append(1)
            raise core.Fail("drove the contract")
        with self.assertRaises(core.Fail) as e:
            sc.stop_pipelined_contract(self.ctx(api, create=create))
        self.assertEqual((str(e.exception), created, len(api.patches)), ("drove the contract", [1], 1))
        self.assertTrue(any("could not be set" in n for n in self.notes))

    def test_a_deadline_during_the_settle_pause_still_puts_the_override_back(self):
        # The load lane runs checks under a case guard: its deadline or cancel raises out of request_pause.
        import dynamic_cases
        api = Api(stored=None)

        def deadline(ctx, s):
            ctx.expired = True  # from here the guard refuses every request outside the teardown phase
            raise dynamic_cases.Incomplete("deadline")
        with mock.patch.object(sc, "request_pause", deadline):
            with self.assertRaises(dynamic_cases.Incomplete):
                sc.stop_pipelined_contract(self.ctx(api))
        self.assertEqual(api.patches, [{"set": {sc.FIELD: True}}, {"unset": [sc.FIELD]}])

    def test_a_set_whose_answer_was_lost_is_unset_after(self):
        for answer, raises in (((502, {"error": "bad gateway"}, 1.0), None), (None, TimeoutError("read timed out"))):
            api, created = Api(set_answer=answer, set_raises=raises), []

            def create():
                created.append(1)
                raise core.Fail("drove the contract")
            with self.assertRaises((core.Fail, TimeoutError)):
                sc.stop_pipelined_contract(self.ctx(api, create=create))
            self.assertEqual(api.patches, [{"set": {sc.FIELD: True}}, {"unset": [sc.FIELD]}])

    def audit_ctx(self, pages):
        """A ctx whose operator audit read answers `pages` in turn (the last one again)."""
        seen = []

        def req(method, path, body=None, **kw):
            seen.append(path)
            return 200, {"rows": pages[min(len(seen), len(pages)) - 1]}, 1.0
        return types.SimpleNamespace(req=req), seen

    @staticmethod
    def row(sid, mark):
        return {"action": "host.sandbox.stop.done", "resourceId": sid,
                "metadata": {"commandId": "cmd_1", **({"completedIn": mark} if mark else {})}}

    def test_two_trip_marks_pass_when_every_stop_carries_the_mark(self):
        ctx, seen = self.audit_ctx([[self.row("sbx_a", "two-trip"), self.row("sbx_a", "two-trip"),
                                     {"action": "sandbox.stop", "resourceId": "sbx_a"}]])
        self.assertEqual(sc._two_trip_marks(ctx, "K", "sbx_a", 2), ["two-trip", "two-trip"])
        self.assertIn("/internal/admin/audit.json?q=sbx_a", seen[0])

    def test_a_report_that_fell_back_fails_the_check(self):
        ctx, _ = self.audit_ctx([[self.row("sbx_a", "two-trip"), self.row("sbx_a", None)]])
        with self.assertRaises(core.Fail) as e:
            sc._two_trip_marks(ctx, "K", "sbx_a", 2)
        self.assertIn("ordinary way", str(e.exception))

    def test_a_missing_report_fails_after_waiting_for_it(self):
        ctx, seen = self.audit_ctx([[], [self.row("sbx_a", "two-trip")]])
        self.assertEqual(sc._two_trip_marks(ctx, "K", "sbx_a", 1, timeout_s=5), ["two-trip"])
        self.assertEqual(len(seen), 2)
        ctx, _ = self.audit_ctx([[]])
        with self.assertRaises(core.Fail):
            sc._two_trip_marks(ctx, "K", "sbx_a", 1, timeout_s=0)

    def test_never_skips(self):
        src = open(sc.__file__).read()
        self.assertNotIn("raise Skip", src)
        self.assertNotIn("import Skip", src.replace("from core import Fail, check, request_pause", ""))


if __name__ == "__main__":
    unittest.main()

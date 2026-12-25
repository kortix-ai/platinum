"""sandbox.resume_via_start_contract (checks_resume_via_start.py) turns its org's resumeViaStart on with the operator
key and must take it back whatever ends the check: a failure, a case guard cancelling the settle wait (the load
lane's Incomplete), or a set whose answer was lost. Offline: the admin API and the ctx are faked. unittest only
(the guard runner has no pytest)."""
import contextlib
import unittest
from unittest import mock

import checks_resume_via_start as rvs
from core import Fail


class Incomplete(BaseException):
    """What the load lane's case guard raises from a wait it cancels (dynamic_cases.Incomplete)."""


class Ctx:
    class t:  # noqa: N801 - the shape the check reads
        meta = {"admin_key_file": "/dev/null"}

    def __init__(self):
        self.notes, self.cleaning = [], False

    @contextlib.contextmanager
    def cleanup_phase(self, timeout=None):
        self.cleaning = True
        try:
            yield
        finally:
            self.cleaning = False

    def req(self, method, path, *a, **k):
        return 200, {"orgId": "org_rvs"}, 1

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, *a):
        pass

    def create(self):
        raise Fail("no sandboxes offline")


class Override:
    def __init__(self, lose_set=False, old=None):
        self.lose_set, self.old, self.sent = lose_set, old, []

    def __call__(self, ctx, admin, org, body):
        self.sent.append(body)
        if "set" in body and body["set"].get(rvs.FIELD) is True:
            if self.lose_set:
                raise Fail("PATCH /internal/admin/org-overrides/org_rvs -> 502: upstream reset")
            return {"ok": True, "entry": {rvs.FIELD: True}, "old": {} if self.old is None else {rvs.FIELD: self.old}}
        return {"ok": True}


class TakesItBack(unittest.TestCase):
    def run_check(self, override, pause=lambda ctx, s: None):
        with mock.patch.object(rvs, "_operator_key", lambda ctx: "op"), \
             mock.patch.object(rvs, "_override", override), mock.patch.object(rvs, "request_pause", pause):
            rvs.resume_via_start_contract(Ctx())

    def test_a_failed_check_restores_the_override(self):
        o = Override()
        with self.assertRaises(Fail):
            self.run_check(o)
        self.assertEqual(o.sent, [{"set": {rvs.FIELD: True}}, {"unset": [rvs.FIELD]}])

    def test_a_cancelled_settle_wait_restores_the_override(self):
        o = Override()

        def cancelled(ctx, s):
            raise Incomplete("cancelled")
        with self.assertRaises(Incomplete):
            self.run_check(o, cancelled)
        self.assertEqual(o.sent, [{"set": {rvs.FIELD: True}}, {"unset": [rvs.FIELD]}])

    def test_a_set_whose_answer_was_lost_is_taken_back(self):
        o = Override(lose_set=True)
        with self.assertRaises(Fail):
            self.run_check(o)
        self.assertEqual(o.sent, [{"set": {rvs.FIELD: True}}, {"unset": [rvs.FIELD]}])

    def test_a_stored_value_is_put_back(self):
        o = Override(old=False)
        with self.assertRaises(Fail):
            self.run_check(o)
        self.assertEqual(o.sent[-1], {"set": {rvs.FIELD: False}})

    def test_an_api_without_the_override_checks_the_contract_anyway(self):
        def not_patchable(ctx, admin, org, body):
            raise Fail('PATCH -> 400: field "resumeViaStart" is not patchable')
        ctx = Ctx()
        with mock.patch.object(rvs, "_operator_key", lambda ctx: "op"), mock.patch.object(rvs, "_override", not_patchable):
            with self.assertRaises(Fail) as e:   # the contract ran (and failed offline at create), no Skip
                rvs.resume_via_start_contract(ctx)
        self.assertIn("no sandboxes offline", str(e.exception))
        self.assertTrue(any("not an org override" in n for n in ctx.notes))


class LaneGuard(unittest.TestCase):
    """The real client under the load lane's case guard (loadlab_engine._prepare_case): a deadline or a stop during
    the settle wait, or a set whose answer was lost, still sends the put-back (test_ch_exit.py's pattern)."""

    def test_real_client_restores_after_deadline_cancel_or_lost_set_answer(self):
        import io
        import json
        import threading
        import time
        from core import Ctx as RealCtx, Target
        from dynamic_cases import Guard, Incomplete as LaneIncomplete
        for mode in ("deadline", "cancel", "lost"):
            with self.subTest(mode=mode):
                ctx = RealCtx(Target("lane", "http://lane.invalid", "synthetic", allow=("light",), meta={"lane": True}), "owned")
                cancel = threading.Event()
                ctx._case_guard = Guard(time.monotonic() + 100, cancel)
                ctx._case_local = threading.local()
                ctx._case_cleanup_guard = lambda timeout=None: Guard(time.monotonic() + (timeout or 30))
                patches = []

                class Response(io.BytesIO):
                    status = 200

                def transport(req, **kw):
                    if req.get_method() == "GET":
                        return Response(json.dumps({"orgId": "org_rvs"}).encode())
                    body = json.loads(req.data)
                    patches.append(body)
                    if "set" in body and body["set"].get(rvs.FIELD) is True:
                        if mode == "deadline":
                            ctx._case_guard.deadline = time.monotonic() - 1
                        if mode == "cancel":
                            cancel.set()
                        if mode == "lost":
                            raise OSError("answer lost after the commit")
                        return Response(json.dumps({"ok": True, "entry": {rvs.FIELD: True}, "old": {}}).encode())
                    return Response(b'{"ok": true}')
                with mock.patch.object(rvs, "_operator_key", lambda ctx: "synthetic-test-key"), \
                        mock.patch("urllib.request.urlopen", side_effect=transport):
                    with self.assertRaises((LaneIncomplete, Fail)):
                        rvs.resume_via_start_contract(ctx)
                self.assertEqual(patches, [{"set": {rvs.FIELD: True}}, {"unset": [rvs.FIELD]}])


if __name__ == "__main__":
    unittest.main()

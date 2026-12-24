"""Offline controls for the live lane check; not a claim of a live VMM crash run."""
import unittest
from contextlib import nullcontext
import io
import json
import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock, patch

import checks_ch_exit as c
from core import Fail, Skip, REGISTRY, Ctx, Target
from dynamic_cases import Guard, Incomplete


class CHExitCheck(unittest.TestCase):
    def ctx(self, evidence="pid=123 exit status 0", severity="warn"):
        ctx = Mock()
        ctx.t = SimpleNamespace(api="http://lane.invalid", meta={"lane": True}, allow=("destructive",))
        ctx.cleanup_phase.side_effect = lambda **kw: nullcontext()
        ctx.run_id = "owned"
        ctx.create.return_value = ("sbx_owned", 1)
        def req(method, path, body=None, **kw):
            if path == "/internal/admin/config.json":
                return 200, {"config": [{"key": c.FLAG, "value": False}]}, 1
            if method == "PUT":
                return 200, {"old": False}, 1
            if method == "POST":
                return 502, {}, 1  # poweroff kills the exec transport
            return 200, [{"kind": "ch_died", "severity": severity, "context": {"chExit": evidence}}], 1
        ctx.req.side_effect = req
        return ctx

    def run_check(self, ctx):
        with patch.object(c, "_admin_key", return_value="synthetic-test-key"), patch.object(c.time, "sleep"), \
                patch.object(c.g, "state_of", return_value="failed-start"):
            c.ch_exit_evidence(ctx)

    def test_real_client_restores_after_deadline_cancel_or_lost_enable_reply(self):
        for mode in ("deadline", "cancel", "lost"):
            with self.subTest(mode=mode):
                ctx = Ctx(Target("lane", "http://lane.invalid", "synthetic", allow=("destructive",), meta={"lane": True}), "owned")
                cancel = threading.Event()
                ctx._case_guard = Guard(time.monotonic() + 100, cancel)
                ctx._case_local = threading.local()
                ctx._case_cleanup_guard = lambda timeout=None: Guard(time.monotonic() + (timeout or 30))
                puts = []
                class Response(io.BytesIO):
                    status = 200
                def transport(req, **kw):
                    if req.method == "GET":
                        return Response(json.dumps({"config": [{"key": c.FLAG, "value": False}]}).encode())
                    value = json.loads(req.data)["value"]
                    puts.append(value)
                    if value:
                        if mode == "deadline": ctx._case_guard.deadline = time.monotonic() - 1
                        if mode == "cancel": cancel.set()
                        if mode == "lost": raise OSError("reply lost after commit")
                    return Response(b'{}')
                with patch.object(c, "_admin_key", return_value="synthetic-test-key"), patch.object(c.time, "sleep"), \
                        patch("urllib.request.urlopen", side_effect=transport):
                    with self.assertRaises((Incomplete, Fail)):
                        c.ch_exit_evidence(ctx)
                self.assertEqual(puts, [True, False])

    def test_registered_serial_destructive(self):
        spec = REGISTRY["hosts.ch_exit_evidence"]
        self.assertEqual((spec.kind, spec.cost, spec.serial), ("correctness", "destructive", True))

    def test_reads_only_its_created_guest_and_restores_flag(self):
        ctx = self.ctx()
        self.run_check(ctx)
        ctx.create.assert_called_once_with(name="pdev-krtx-3466-owned")
        ctx.metric.assert_any_call("retained_exit_status_fields", 1)
        self.assertEqual(ctx.req.call_args.args[:3], ("PUT", "/internal/admin/config/flags.ch_exit_evidence", {"value": False}))
        self.assertTrue(any("/sandboxes/sbx_owned/events" in x.args[1] for x in ctx.req.call_args_list))

    def test_missing_oversized_or_non_status_evidence_fails_and_restores(self):
        for evidence in (None, "x" * 257, "unrelated"):
            with self.subTest(evidence=evidence):
                ctx = self.ctx(evidence)
                with self.assertRaises(Fail):
                    self.run_check(ctx)
                self.assertEqual(ctx.req.call_args.args[2], {"value": False})

    def test_a_paged_clean_exit_fails(self):
        with self.assertRaises(Fail):
            self.run_check(self.ctx(severity="error"))

    def test_never_mutates_prod_or_a_shared_dev_target(self):
        for api, meta in (("https://api.platinum.dev", {"lane": True}), ("https://api-dev.platinum.dev", {})):
            ctx = self.ctx(); ctx.t.api, ctx.t.meta = api, meta
            with self.assertRaises(Skip):
                self.run_check(ctx)
            ctx.req.assert_not_called(); ctx.create.assert_not_called()


if __name__ == "__main__":
    unittest.main()

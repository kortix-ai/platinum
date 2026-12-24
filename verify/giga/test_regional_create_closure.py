"""Offline regression for the owner closure endpoint check."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_regional_create_closure as check_module
from core import Fail, Skip


class RegionalCreateClosureCheckTest(unittest.TestCase):
    def run_check(self, answers):
        calls = []
        ctx = SimpleNamespace(metrics={}, t=SimpleNamespace(meta={}))

        def http(_ctx, method, path, **kwargs):
            calls.append((method, path, kwargs.get("key"), kwargs.get("data")))
            return answers[len(calls) - 1]

        with patch.object(check_module, "_http", http), patch.object(check_module.g, "admin_token", lambda _ctx: "admin-key"):
            code = None
            try:
                check_module.regional_create_closure_auth(ctx)
            except (Fail, Skip) as exc:
                code = exc
        return calls, ctx.metrics, code

    def test_refusals_pass_and_record_status(self):
        calls, metrics, err = self.run_check([
            (401, {}, b'{"error":"unauthorized"}'),
            (400, {}, b'{"error":"invalid"}'),
            (409, {}, b'{"error":"wrong region","code":"wrong_region"}'),
        ])
        self.assertIsNone(err)
        self.assertEqual(metrics, {"regional_create_closure_misdirected_status": 409})
        self.assertEqual([(c[0], c[1]) for c in calls], [("POST", "/internal/regional-creates/close")] * 3)
        self.assertEqual([c[2] for c in calls], [False, "admin-key", "admin-key"])

    def test_open_anonymous_route_or_misdirected_write_fails(self):
        for answers in (
            [(200, {}, b"{}"), (400, {}, b"{}"), (409, {}, b'{"code":"wrong_region"}')],
            [(401, {}, b"{}"), (404, {}, b"{}"), (409, {}, b'{"code":"wrong_region"}')],
            [(401, {}, b"{}"), (400, {}, b"{}"), (200, {}, b"{}")],
            [(401, {}, b"{}"), (400, {}, b"{}"), (409, {}, b'{"code":"stale"}')],
        ):
            with self.subTest(answers=answers[2]):
                _, _, err = self.run_check(answers)
                self.assertIsInstance(err, Fail)

    def test_missing_admin_credential_skips(self):
        ctx = SimpleNamespace(metrics={}, t=SimpleNamespace(meta={}))
        with patch.object(check_module, "_http", lambda *a, **k: (401, {}, b"")), \
                patch.object(check_module.g, "admin_token", side_effect=Skip("no admin token")):
            with self.assertRaises(Skip):
                check_module.regional_create_closure_auth(ctx)


if __name__ == "__main__":
    unittest.main()

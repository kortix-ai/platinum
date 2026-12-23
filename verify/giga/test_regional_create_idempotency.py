"""Offline regression for resource ownership when the live oracle detects duplicates."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_regional_create_idempotency as check_module
from core import Fail


class RegionalCreateOracleTest(unittest.TestCase):
    def run_check(self, duplicate_at=None):
        adopted, deleted, calls = set(), set(), []
        ctx = SimpleNamespace(
            t=SimpleNamespace(template="tpl_synthetic", shape=(1, 512, 2),
                              meta={"regional_create_idempotency_enabled": True}),
            metrics={}, reserve=lambda: None, adopt=adopted.add,
            req=lambda *args: (200, {}, 0),
        )

        def request(_ctx, method, path, body=None, **kwargs):
            if method == "DELETE":
                deleted.add(path.rsplit("/", 1)[-1])
                return 200, {}, 0
            calls.append(body)
            n = len(calls)
            if duplicate_at == n:
                return 201, {"id": "sbx_duplicate"}, 0
            if n == 3:
                return 422, {"code": "idempotency_key_reused"}, 0
            return 201, {"id": "sbx_original"}, 0

        with patch.object(check_module, "mutating"), patch.object(check_module, "call", request):
            if duplicate_at:
                with self.assertRaises(Fail):
                    check_module.regional_create_idempotency(ctx)
            else:
                check_module.regional_create_idempotency(ctx)
        return adopted, deleted, ctx.metrics

    def test_success_reports_only_distinct_returned_ids(self):
        adopted, deleted, metrics = self.run_check()
        self.assertEqual(adopted, {"sbx_original"})
        self.assertEqual(deleted, adopted)
        self.assertEqual(metrics, {"regional_distinct_returned_sandbox_ids": 1})

    def test_duplicate_from_retry_or_changed_body_is_adopted_before_failure(self):
        for n in (2, 3):
            with self.subTest(request=n):
                adopted, deleted, _ = self.run_check(n)
                self.assertEqual(adopted, {"sbx_original", "sbx_duplicate"})
                self.assertEqual(deleted, adopted)


if __name__ == "__main__":
    unittest.main()

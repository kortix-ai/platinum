"""The recovery eval must never replace a real operator grant."""
import unittest
from types import SimpleNamespace

from checks_volume_stored_budget import _exact_grant
from core import Skip


class ExistingGrant(unittest.TestCase):
    def test_existing_grant_skips_without_any_mutation(self):
        calls = []
        class Ctx:
            t = SimpleNamespace(name="local", api="http://127.0.0.1:3088", meta={"stored_budget_isolated_org": "org_owned"})
            def req(self, method, path, body=None):
                calls.append((method, path))
                if path == "/v1/me":
                    return 200, {"role": "admin", "orgId": "org_owned"}, 0
                if path.endswith("/volume-limits"):
                    return 200, {"override": {}, "effective": {}}, 0
                if path == "/internal/admin/config.json":
                    return 200, {"config": [{"key": "limits.org_overrides", "value": {"org_owned": {
                        "volStoredBudget": {"volumeId": "vol_01KZE200000000000000000010", "bytes": 8589934592}
                    }}}]}, 0
                raise AssertionError("unexpected request")
        with self.assertRaisesRegex(Skip, "already exists"):
            _exact_grant(Ctx())
        self.assertTrue(all(method == "GET" for method, _ in calls))

    def test_shared_org_with_stale_readback_never_reaches_mutation(self):
        for api, meta in (("https://api-dev.platinum.dev", {}),
                          ("http://127.0.0.1:3088", {}),
                          ("http://127.0.0.1:3088", {"stored_budget_isolated_org": "org_other"})):
            with self.subTest(api=api, meta=meta):
                calls = []
                class Ctx:
                    t = SimpleNamespace(name="local", api=api, meta=meta)
                    def req(self, method, path, body=None):
                        calls.append((method, path))
                        if path == "/v1/me":
                            return 200, {"role": "admin", "orgId": "org_owned"}, 0
                        # An empty stale cache cannot authorize a shared-org test.
                        if path == "/internal/admin/config.json":
                            return 200, {"config": []}, 0
                        raise AssertionError("unexpected request")
                with self.assertRaises(Skip):
                    _exact_grant(Ctx())
                self.assertTrue(all(path == "/v1/me" and method == "GET" for method, path in calls))


if __name__ == "__main__":
    unittest.main()

"""The recovery eval must never replace a real operator grant."""
import unittest
from types import SimpleNamespace

from checks_volume_stored_budget import _exact_grant
from core import Skip


class ExistingGrant(unittest.TestCase):
    def test_existing_grant_skips_without_any_mutation(self):
        calls = []
        class Ctx:
            t = SimpleNamespace(name="local", api="http://127.0.0.1:3088")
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


if __name__ == "__main__":
    unittest.main()

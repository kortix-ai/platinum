import datetime as dt
import unittest
from expire import API, MAX_AGE, expired, sweep

NOW = dt.datetime(2026, 9, 28, tzinfo=dt.timezone.utc)
ROW = {"id": "sbx_FIXTURE", "orgId": "qa", "name": "ci-12345678-1234-1234-1234-123456789abc",
       "createdAt": (NOW - MAX_AGE).isoformat(), "metadata": {"ci": "platinum-ci", "repo": "fixture/repo"}}


class ExpirationTest(unittest.TestCase):
    def test_only_expired_owned_ci_resources_are_eligible(self):
        self.assertTrue(expired(ROW, "qa", "fixture/repo", NOW))
        for change in [{"orgId": "other"}, {"metadata": {}}, {"name": "customer"},
                       {"api_url": "https://api.platinum.dev"}, {"deletedAt": "already"},
                       {"createdAt": NOW.isoformat()}, {"createdAt": "invalid"}]:
            self.assertFalse(expired({**ROW, **change}, "qa", "fixture/repo", NOW))
        self.assertFalse(expired(ROW, "qa", "another/repo", NOW))
        self.assertFalse(expired(ROW, "qa", "fixture/repo", NOW - dt.timedelta(seconds=1)))

    def test_pages_are_collected_before_deleting_and_ownership_is_rechecked(self):
        calls = []
        class Fixture:
            def request(self, method, path):
                calls.append((method, path))
                if path == "/v1/auth/me":
                    return {"orgId": "qa"}
                if "offset=0" in path:
                    return {"rows": [ROW], "has_more": True}
                if "offset=1" in path:
                    return {"rows": [{**ROW, "id": "sbx_CHANGED"}], "has_more": False}
                if method == "DELETE":
                    return None
                return ROW if path.endswith("FIXTURE") else {**ROW, "metadata": {}}
        self.assertEqual(sweep(Fixture(), "qa", "fixture/repo", NOW),
                         {"expired": 2, "delete_admitted": ["sbx_FIXTURE"]})
        self.assertEqual([path for method, path in calls if method == "DELETE"],
                         ["/v1/sandboxes/sbx_FIXTURE"])
        self.assertLess(calls.index(("GET", "/v1/sandboxes?paginated=true&limit=200&offset=1")),
                        calls.index(("DELETE", "/v1/sandboxes/sbx_FIXTURE")))

    def test_production_lane_matches_only_its_own_rows(self):
        prod, age = "https://api.platinum.dev", dt.timedelta(minutes=250)
        row = {**ROW, "api_url": prod, "createdAt": (NOW - age).isoformat()}
        self.assertTrue(expired(row, "qa", "fixture/repo", NOW, prod, age))
        self.assertFalse(expired(row, "qa", "fixture/repo", NOW - dt.timedelta(seconds=1), prod, age))
        for other in [API, "https://us-east.api.platinum.dev"]:
            self.assertFalse(expired({**row, "api_url": other}, "qa", "fixture/repo", NOW, prod, age))

    def test_wrong_credential_stops_before_listing(self):
        class Fixture:
            def request(self, method, path):
                if path != "/v1/auth/me":
                    raise AssertionError("must stop before listing")
                return {"orgId": "other"}
        with self.assertRaises(RuntimeError):
            sweep(Fixture(), "qa", "fixture/repo", NOW)


if __name__ == "__main__":
    unittest.main()

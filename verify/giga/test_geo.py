"""Local oracle tests for checks_geo against a fake API; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_geo as c
from core import Fail, REGISTRY, Skip


def ctx(api="http://lane", name="lane"):
    x = Mock()
    x.t.api, x.t.name, x.t.key = api, name, "ORGKEY"
    return x


class FakeApi:
    """geo.json, the admin write and delete, and the push, as api/adminGeo.ts answers."""

    def __init__(self, push_open_to_org_key=False, replace=True, delete=True, oldest_first=True):
        self.rows, self.writes = {}, 0
        self.push_open_to_org_key, self.replace, self.delete, self.oldest_first = push_open_to_org_key, replace, delete, oldest_first

    def __call__(self, ctx_, method, path, body=None, token=None, timeout=30):
        if path == c.PUSH:
            if token == "ORGKEY" and self.push_open_to_org_key:
                return 200, {"stored": 1}, 1.0
            return 401, {"error": {"code": "unauthorized"}}, 1.0
        if token != "ADMIN":
            return 403, {"error": {"code": "forbidden"}}, 1.0
        if method == "GET" and path == c.READ:
            weeks = sorted(self.rows.values(), key=lambda w: w["from"], reverse=not self.oldest_first)
            return 200, {"weeks": weeks, "updated_at": "2026-11-23T06:00:00Z" if weeks else None}, 2.0
        if method == "PUT" and path == c.WRITE:
            w = body["weeks"][0]
            if w["from"] != c.week_doc(int(w["week"][-2:]))["from"]:
                return 400, {"error": {"code": "invalid_geo_weeks"}}, 1.0
            self.writes += 1
            if self.replace or w["week"] not in self.rows:
                self.rows[w["week"]] = {**w, "source": "admin:u1", "updated_at": "x"}
            return 200, {"stored": 1, "weeks": [w["week"]]}, 3.0
        if method == "DELETE" and path.startswith(c.WRITE + "/"):
            wk = path.rsplit("/", 1)[1]
            if self.delete and wk in self.rows:
                del self.rows[wk]
            return 200, {"deleted": wk}, 1.0
        raise AssertionError((method, path))


class GeoChecks(unittest.TestCase):
    def run_check(self, fake, **kw):
        with patch.object(c, "_req", side_effect=fake), patch.object(c.g, "admin_token", return_value="ADMIN"):
            c.geo_report(ctx(**kw))

    def test_registered_as_light_correctness(self):
        self.assertEqual((REGISTRY["admin.geo_report"].kind, REGISTRY["admin.geo_report"].cost), ("correctness", "light"))

    def test_the_lane_flow_round_trips_a_week_and_removes_it(self):
        fake = FakeApi()
        self.run_check(fake)
        self.assertEqual(fake.writes, 2)
        self.assertEqual(fake.rows, {}, "the 1999 week is deleted at the end")

    def test_prod_is_read_only(self):
        fake = FakeApi()
        self.run_check(fake, api="https://api.platinum.dev", name="prod")
        self.assertEqual(fake.writes, 0)

    def test_a_push_an_org_key_can_open_fails(self):
        with self.assertRaises(Fail):
            self.run_check(FakeApi(push_open_to_org_key=True))

    def test_a_write_that_does_not_replace_or_a_delete_that_keeps_the_row_fails(self):
        fake = FakeApi(replace=False)
        with self.assertRaises(Fail):
            self.run_check(fake)
        self.assertEqual(fake.rows, {}, "the week is deleted even when the check fails")
        with self.assertRaises(Fail):
            self.run_check(FakeApi(delete=False))

    def test_weeks_newest_first_fail_the_shape(self):
        fake = FakeApi(oldest_first=False)
        fake.rows = {w["week"]: {**w, "source": "ingest", "updated_at": "x"} for w in (c.week_doc(3), c.week_doc(4))}
        with self.assertRaises(Fail):
            self.run_check(fake)

    def test_without_an_admin_token_only_the_refusals_run(self):
        with patch.object(c, "_req", side_effect=FakeApi()), patch.object(c.g, "admin_token", side_effect=Skip("none")):
            with self.assertRaises(Skip):
                c.geo_report(ctx())


if __name__ == "__main__":
    unittest.main()

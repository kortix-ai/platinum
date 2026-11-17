"""Local oracle tests for checks_growth against a fake API; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_growth as c
from core import Fail, REGISTRY

SUMMARY = {k: 0 for k in c.SUMMARY_KEYS}


def ctx(api="http://lane", name="lane"):
    x = Mock()
    x.t.api, x.t.name, x.t.key = api, name, "ORGKEY"
    return x


class FakeApi:
    """growth.json + the card link routes it needs, as adminGrowth.ts / cardLinksAdmin.ts answer."""

    def __init__(self, count_opens=True, extra_key=False):
        self.cards, self.count_opens, self.extra_key = {}, count_opens, extra_key

    def report(self, days):
        camps = [{**{k: None for k in c.CAMPAIGN_KEYS}, "kind": "card", "id": cid, "code": f"/cm/{cid}",
                  "uses": v["open"] if self.count_opens else 0, "uses_in_window": v["open"] if self.count_opens else 0,
                  "self": v["self"], "book": 0} for cid, v in self.cards.items()]
        opens = [{"card_id": cid, "action": "open", "city": "Berlin"} for cid, v in self.cards.items() if v["open"]]
        r = {"days": days, "from": "x", "generated_at": "x", "came_back_after_hours": 12, "truncated": False,
             "summary": dict(SUMMARY), "signups": [], "campaigns": camps, "recent_opens": opens}
        if self.extra_key:
            r["emails_csv"] = ""
        return r

    def __call__(self, ctx_, method, path, body=None, token=None, timeout=30):
        if path.startswith("/internal/") and token != "ADMIN":
            return 403, {"error": "admin only"}, 1.0
        if path.startswith(c.PATH):
            raw = path.split("days=")[1]
            days = 7 if not raw.isdigit() else min(90, max(1, int(raw)))
            return 200, self.report(days), 2.0
        if path == "/internal/admin/card-links":
            self.cards["k7m2qx"] = {"open": 0, "self": 0, "enabled": True}
            return 201, {"card_link": {"id": "k7m2qx"}}, 1.0
        if path.endswith("/disable"):
            self.cards["k7m2qx"]["enabled"] = False
            return 200, {"card_link": {"enabled": False}}, 1.0
        if path.endswith("/scan"):
            self.cards["k7m2qx"]["self" if body.get("choice") == "self" else "open"] += 1
            return 202, {"recorded": True}, 1.0
        raise AssertionError(path)


class GrowthChecks(unittest.TestCase):
    def run_check(self, fake, **kw):
        with patch.object(c, "_req", side_effect=fake), patch.object(c.g, "admin_token", return_value="ADMIN"), \
             patch.object(c.time, "gmtime", return_value=Mock(tm_sec=10)):
            c.growth_report(ctx(**kw))

    def test_registered_as_light_correctness(self):
        self.assertEqual((REGISTRY["admin.growth_report"].kind, REGISTRY["admin.growth_report"].cost), ("correctness", "light"))

    def test_the_lane_flow_passes_and_disables_its_card(self):
        fake = FakeApi()
        self.run_check(fake)
        self.assertEqual(fake.cards["k7m2qx"], {"open": 1, "self": 1, "enabled": False})

    def test_prod_is_read_only(self):
        fake = FakeApi()
        self.run_check(fake, api="https://api.platinum.dev", name="prod")
        self.assertEqual(fake.cards, {}, "no card is made on prod")

    def test_an_uncounted_open_or_a_new_field_fails(self):
        fake = FakeApi(count_opens=False)
        with self.assertRaises(Fail):
            self.run_check(fake)
        self.assertFalse(fake.cards["k7m2qx"]["enabled"], "the card is disabled even when the check fails")
        with self.assertRaises(Fail):
            self.run_check(FakeApi(extra_key=True))


if __name__ == "__main__":
    unittest.main()

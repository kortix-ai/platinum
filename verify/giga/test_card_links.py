"""Local oracle tests for checks_card_links against a fake API; they do not replace the live check."""
import re
import unittest
from unittest.mock import Mock, patch

import checks_card_links as c
from core import Fail, REGISTRY, Skip


class FakeApi:
    """The card link routes as apps/api/src/api/cardLinksAdmin.ts answers them, in memory."""

    def __init__(self, cap=c.SCANS_PER_MINUTE, leak_notes=False, no_route=False):
        self.cards, self.scans, self.cap = {}, {}, cap
        self.leak_notes, self.no_route = leak_notes, no_route

    def __call__(self, ctx, method, path, body=None, token=None, timeout=30):
        if self.no_route and path.startswith("/v1/public/"):
            return 401, {"error": "unauthorized"}, 1.0
        if path.startswith("/internal/"):
            if token != "ADMIN":
                return 403, {"error": "admin only"}, 1.0
            if path == "/internal/admin/card-links" and method == "POST":
                cid = "k7m2qx"
                self.cards[cid] = {"id": cid, "enabled": True, "scan_count": 0, "last_scan_at": None, **body}
                self.scans[cid] = []
                return 201, {"card_link": self.cards[cid]}, 1.0
            cid = path.split("/")[4]
            if path.endswith("/scans"):
                return 200, {"card_link": self.cards[cid], "scans": self.scans[cid]}, 1.0
            if path.endswith("/disable"):
                self.cards[cid]["enabled"] = False
                return 200, {"card_link": self.cards[cid]}, 1.0
        m = re.match(r"^/v1/public/card-links/([^/]+)(/scan)?$", path)
        cid = m.group(1)
        card = self.cards.get(cid)
        if not card or not card["enabled"]:
            return 404, {"error": "not found"}, 1.0
        if not m.group(2):
            keys = ["label", "offer", "subject", "body"] + (["notes"] if self.leak_notes else [])
            return 200, {k: card.get(k, "") for k in keys}, 1.0
        if len(self.scans[cid]) >= self.cap:
            return 202, {"recorded": False, "reason": "capped"}, 1.0
        action = body.get("choice", "open")
        self.scans[cid].append({"id": str(len(self.scans[cid])), "scanned_at": "t", "action": action,
                                "device": body.get("device"), "city": body.get("city"), "country": body.get("country")})
        if action == "open":
            card["scan_count"] += 1
            card["last_scan_at"] = "t"
        return 202, {"recorded": True}, 1.0


def ctx(api="https://api-dev.platinum.dev", name="dev"):
    x = Mock()
    x.t.api, x.t.name, x.t.key = api, name, "ORGKEY"
    return x


class CardLinksChecks(unittest.TestCase):
    def run_admin(self, fake, **kw):
        x = ctx(**kw)
        with patch.object(c, "_req", side_effect=fake), patch.object(c.g, "admin_token", return_value="ADMIN"), \
             patch.object(c.time, "gmtime", return_value=Mock(tm_sec=10)):
            c.card_links_admin_scan(x)
        return x

    def test_registered_as_light_correctness(self):
        for cid in ("web.card_links_public_contract", "web.card_links_admin_scan"):
            self.assertEqual((REGISTRY[cid].kind, REGISTRY[cid].cost), ("correctness", "light"))

    def test_the_admin_flow_passes_and_disables_its_card(self):
        fake = FakeApi()
        x = self.run_admin(fake)
        self.assertFalse(fake.cards["k7m2qx"]["enabled"])
        x.metric.assert_any_call("card_link_read_ms", 1.0)

    def test_never_on_prod(self):
        with self.assertRaises(Skip):
            self.run_admin(FakeApi(), api="https://api.platinum.dev", name="prod")

    def test_a_leaked_field_a_missing_cap_or_a_missing_route_fails(self):
        with self.assertRaises(Fail):
            self.run_admin(FakeApi(leak_notes=True))
        with self.assertRaises(Fail):
            self.run_admin(FakeApi(cap=100))
        fake = FakeApi(no_route=True)
        with self.assertRaises(Fail):
            self.run_admin(fake)
        self.assertFalse(fake.cards["k7m2qx"]["enabled"], "the card is disabled even when the check fails")

    def test_the_public_contract(self):
        with patch.object(c, "_req", side_effect=FakeApi()):
            c.card_links_public_contract(ctx(api="https://api.platinum.dev", name="prod"))
        with patch.object(c, "_req", side_effect=FakeApi(no_route=True)), self.assertRaises(Fail):
            c.card_links_public_contract(ctx())


if __name__ == "__main__":
    unittest.main()

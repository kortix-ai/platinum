"""Local oracle tests for checks_referrals against a fake API; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_referrals as c
from core import Fail, REGISTRY, Skip

TERMS = {"commission_pct": 10, "window_months": 12, "cap_per_referral_usd": 500, "hold_days": 30, "min_payout_usd": 25}


class FakeApi:
    """The referral routes as apps/api/src/api/referrals.ts answers them, in memory, with knobs to break them."""

    def __init__(self, attribute=True, leak_email=False, org_key_ok=False, no_hit_route=False, signups_open=True, client_amount=False):
        self.users, self.codes, self.refs, self.hits = {}, {}, [], {}
        self.attribute, self.leak_email, self.org_key_ok = attribute, leak_email, org_key_ok
        self.no_hit_route, self.signups_open, self.client_amount = no_hit_route, signups_open, client_amount
        self.deleted = []

    def _who(self, cookie):
        if not cookie:
            return None
        for part in cookie.split("; "):
            if part.startswith("pt.session_token="):
                return part.split("=", 1)[1]
        return None

    def page(self, uid):
        code = self.codes.setdefault(uid, "k7m2q9x" + str(len(self.codes) + 2))
        mine = [r for r in self.refs if r[0] == uid]
        email = lambda e: e if self.leak_email else e[0] + "•••@" + e.split("@")[1][0] + "•••." + e.rsplit(".", 1)[1]
        return {
            "enabled": True, "code": code,
            "links": {"query": f"https://dev.platinum.dev/?r={code}", "short": f"https://dev.platinum.dev/r/{code}"},
            "terms": TERMS,
            "stats": {"landings_30d": self.hits.get(code, 0), "signups": len(mine), "paying": 0, "earned_micros": 0,
                      "pending_micros": 0, "available_micros": 0, "in_payout_micros": 0, "paid_micros": 0},
            "referred": [{"id": "ref_1", "email": email(self.users[r[1]]), "joined_at": "t", "window_ends_at": "t",
                          "status": "signed_up", "earned_micros": 0} for r in mine],
            "payouts": [], "open_payout_id": None, "can_request": False,
        }

    def __call__(self, ctx, method, path, body=None, token=None, cookie=None, timeout=30):
        if path == "/v1/auth/config":
            return 200, {"signupsOpen": self.signups_open}, 1.0, []
        if path == "/v1/referrals/hit":
            if self.no_hit_route:
                return 401, {"error": "unauthorized"}, 1.0, []
            code = body["code"].lower()
            if code in self.codes.values():
                self.hits[code] = self.hits.get(code, 0) + 1
            return 202, {"ok": True}, 1.0, []
        if path == "/api/auth/sign-up/email":
            uid = f"u{len(self.users)}"
            self.users[uid] = body["email"]
            if cookie and self.attribute:
                code = cookie.split("pt_ref=")[1]
                owner = next((u for u, cd in self.codes.items() if cd == code), None)
                if owner:
                    self.refs.append((owner, uid))
            return 200, {"user": {"id": uid}}, 1.0, [f"pt.session_token={uid}", "pt.session_data=x"]
        if path == "/api/auth/delete-user":
            self.deleted.append(self._who(cookie))
            return 200, {"success": True}, 1.0, []
        if path.startswith("/internal/admin/referral-payouts"):
            if token != "ADMIN":
                return 403, {"error": "admin only"}, 1.0, []
            return 200, {"state": "all", "payouts": [], "totals": [], "earnings": {}}, 1.0, []
        uid = self._who(cookie)
        if token and not uid:
            if self.org_key_ok:
                return 200, self.page("orgkey"), 1.0, []
            return 403, {"error": "personal", "code": "session_required"}, 1.0, []
        if path == "/v1/referrals" and method == "GET":
            return 200, self.page(uid), 1.0, []
        if path == "/v1/referrals/payouts":
            if self.client_amount:
                return 201, {"payout": {"amount_micros": body.get("amount_micros")}}, 1.0, []
            return 400, {"code": "nothing_available", "available_micros": 0, "min_micros": 25_000_000}, 1.0, []
        return 404, None, 1.0, []


def ctx(api="https://api-dev.platinum.dev", name="dev"):
    x = Mock()
    x.t.api, x.t.name, x.t.key = api, name, "ORGKEY"
    return x


class ReferralChecks(unittest.TestCase):
    def run_flow(self, fake, **kw):
        with patch.object(c, "_req", side_effect=fake), patch.object(c.g.time, "sleep", return_value=None):
            c.referrals_signup_attribution(ctx(**kw))

    def test_registered_as_light_correctness(self):
        for cid in ("referrals.contract", "referrals.signup_attribution"):
            self.assertEqual((REGISTRY[cid].kind, REGISTRY[cid].cost, REGISTRY[cid].category), ("correctness", "light", "account"))

    def test_the_flow_passes_and_deletes_both_accounts(self):
        fake = FakeApi()
        self.run_flow(fake)
        self.assertEqual(sorted(fake.deleted), ["u0", "u1"])
        self.assertEqual(fake.refs, [("u0", "u1")])

    def test_no_attribution_a_leaked_email_or_a_client_amount_fails(self):
        for broken in (FakeApi(attribute=False), FakeApi(leak_email=True), FakeApi(client_amount=True)):
            with self.assertRaises(Fail):
                self.run_flow(broken)
            self.assertEqual(len(broken.deleted), 2, "both accounts are deleted even when the check fails")

    def test_never_on_prod_and_skips_when_signups_are_closed(self):
        with self.assertRaises(Skip):
            self.run_flow(FakeApi(), api="https://api.platinum.dev", name="prod")
        with self.assertRaises(Skip):
            self.run_flow(FakeApi(signups_open=False))

    def test_the_contract(self):
        with patch.object(c, "_req", side_effect=FakeApi()), patch.object(c.g, "admin_token", return_value="ADMIN"):
            c.referrals_contract(ctx(api="https://api.platinum.dev", name="prod"))
        for broken in (FakeApi(no_hit_route=True), FakeApi(org_key_ok=True)):
            with patch.object(c, "_req", side_effect=broken), patch.object(c.g, "admin_token", side_effect=Skip("none")), \
                 self.assertRaises(Fail):
                c.referrals_contract(ctx())


if __name__ == "__main__":
    unittest.main()

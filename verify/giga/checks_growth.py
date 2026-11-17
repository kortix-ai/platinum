"""Admin growth, live: GET /internal/admin/growth.json (apps/api/src/api/adminGrowth.ts), the
admin panel's growth section (new users, whether they came back, how they got credit, and every
campaign: promotion codes and the mailed cards' QR links).

  admin.growth_report   An org key is refused (401/403). With an admin token: one read answers
                        with the documented shape, bad `days` clamp (999 -> 90, junk -> 7). Off
                        prod it also makes a giga-tmp card link, records one open and one "self"
                        click signed out, and finds them in that card's campaign row: uses 1,
                        uses_in_window 1, self 1. It reads a window no panel uses (8-29 days), so
                        the 60 s analytics cache cannot hand back a report made before the open.
                        The card is disabled at the end (cards are never deleted).

Prod: read-only (the refusal, the shape, the clamp and the read time); no card is made.
"""
from __future__ import annotations

import secrets
import time

import gutil as g
from checks_card_links import _not_prod, _req
from core import Fail, Skip, check

PATH = "/internal/admin/growth.json"
TOP_KEYS = ["came_back_after_hours", "campaigns", "days", "from", "generated_at", "recent_opens",
            "signups", "summary", "truncated"]
SUMMARY_KEYS = ["came_back", "card_opens_in_window", "cash_in_window_usd", "cash_payments_in_window",
                "internal", "judged", "paid", "paid_usd", "promo", "promo_claims_in_window",
                "ran_sandbox", "signups", "spent_usd", "verified"]
SIGNUP_KEYS = ["api_keys", "came_back", "email", "grant_usd", "internal", "last_key_use_at",
               "last_login_at", "last_sandbox_at", "last_seen_at", "last_usage_at", "paid_usd",
               "promo_usd", "promotions", "sandboxes", "signed_up_at", "source", "spent_usd",
               "user_id", "verified"]
CAMPAIGN_KEYS = ["book", "cap", "code", "created_at", "credit_usd", "email", "enabled", "ends_at",
                 "expired_unused_usd", "granted_usd", "group", "id", "kind", "last_use_at", "name",
                 "paid", "paid_usd", "public", "self", "used_compute", "uses", "uses_in_window"]


def _shape(report, days):
    """The documented shape, or a Fail naming the first difference."""
    if not isinstance(report, dict) or sorted(report) != TOP_KEYS:
        raise Fail(f"growth.json keys {sorted(report) if isinstance(report, dict) else report!r}, wanted {TOP_KEYS}")
    if report["days"] != days:
        raise Fail(f"growth.json days {report['days']!r}, wanted {days}")
    if sorted(report["summary"]) != SUMMARY_KEYS:
        raise Fail(f"summary keys {sorted(report['summary'])}, wanted {SUMMARY_KEYS}")
    s = report["summary"]
    if not (0 <= s["came_back"] <= s["judged"] <= s["signups"]) or s["paid"] > s["signups"]:
        raise Fail(f"summary counts do not nest: {s!r}")
    for row in report["signups"]:
        if sorted(row) != SIGNUP_KEYS:
            raise Fail(f"signup row keys {sorted(row)}, wanted {SIGNUP_KEYS}")
        if row["source"] not in ("paid", "promo", "grant", "none"):
            raise Fail(f"signup source {row['source']!r}")
    for row in report["campaigns"]:
        if sorted(row) != CAMPAIGN_KEYS or row["kind"] not in ("promo", "card"):
            raise Fail(f"campaign row {row!r}, wanted keys {CAMPAIGN_KEYS} and kind promo|card")


@check("admin.growth_report", "admin", kind="correctness", cost="light")
def growth_report(ctx):
    """Growth report: refused to an org key; shape and clamp; a fresh card open shows in its row."""
    status, _, _ = _req(ctx, "GET", PATH, token=ctx.t.key)
    if status not in (401, 403):
        raise Fail(f"an org key on GET {PATH} -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusal ran")

    status, report, ms = _req(ctx, "GET", f"{PATH}?days=7", token=admin)
    if status != 200:
        raise Fail(f"GET {PATH}?days=7 -> {status} {report!r}")
    _shape(report, 7)
    ctx.metric("growth_read_ms", round(ms, 1))
    ctx.metric("growth_signups_7d", report["summary"]["signups"])
    for raw, want in (("999", 90), ("junk", 7)):
        status, r, _ = _req(ctx, "GET", f"{PATH}?days={raw}", token=admin)
        if status != 200 or not isinstance(r, dict) or r.get("days") != want:
            raise Fail(f"GET {PATH}?days={raw} -> {status} days={r.get('days') if isinstance(r, dict) else r!r}, wanted {want}")

    if ctx.t.name == "prod" or ctx.t.api.rstrip("/") == "https://api.platinum.dev":
        return
    _not_prod(ctx)
    status, b, _ = _req(ctx, "POST", "/internal/admin/card-links", {
        "label": f"giga-tmp growth {secrets.token_hex(3)}", "offer": "Run one growth check on Platinum.",
        "body": "Let's run one growth check.", "notes": "verify/giga checks_growth.py",
    }, token=admin)
    if status != 201:
        raise Fail(f"admin create of a card link -> {status} {b!r}")
    cid = b["card_link"]["id"]
    try:
        if time.gmtime().tm_sec > 50:   # the open and the click inside one minute's scan cap
            time.sleep(61 - time.gmtime().tm_sec)
        for body in ({"device": "iPhone", "city": "Berlin", "country": "DE"}, {"device": "iPhone", "choice": "self"}):
            status, r, _ = _req(ctx, "POST", f"/v1/public/card-links/{cid}/scan", body)
            if status != 202 or r != {"recorded": True}:
                raise Fail(f"scan {body!r} -> {status} {r!r}, wanted 202 recorded")
        days = 8 + secrets.randbelow(22)   # 8..29: a window the panel never caches
        status, report, ms = _req(ctx, "GET", f"{PATH}?days={days}", token=admin)
        if status != 200:
            raise Fail(f"GET {PATH}?days={days} -> {status} {report!r}")
        _shape(report, days)
        ctx.metric("growth_fresh_read_ms", round(ms, 1))
        row = next((c for c in report["campaigns"] if c["kind"] == "card" and c["id"] == cid), None)
        if row is None:
            raise Fail(f"card {cid} is missing from growth.json campaigns ({len(report['campaigns'])} rows)")
        got = (row["uses"], row["uses_in_window"], row["self"], row["book"], row["code"])
        if got != (1, 1, 1, 0, f"/cm/{cid}"):
            raise Fail(f"card {cid} row uses/in-window/self/book/code {got}, wanted (1, 1, 1, 0, '/cm/{cid}')")
        if not any(o["card_id"] == cid and o["action"] == "open" and o["city"] == "Berlin" for o in report["recent_opens"]):
            raise Fail(f"recent_opens lacks the open of {cid}")
    finally:
        _req(ctx, "POST", f"/internal/admin/card-links/{cid}/disable", token=admin)

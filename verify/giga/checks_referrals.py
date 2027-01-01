"""The referral program, live: the API behind platinum.dev/?r=<code> and the dashboard's Referrals page
(apps/api/src/referrals.ts, apps/api/src/api/referrals.ts, docs/referrals.md).

  referrals.contract             every target (prod included; writes nothing): a landing on an unknown code
                                 answers 202 {ok: true} and counts nothing; an org API key is refused the
                                 personal routes (403 session_required) and the admin payouts list (401/403);
                                 with an admin token the payouts list answers its documented shape.
  referrals.signup_attribution   off prod: a fresh referrer signs up and reads its page (a code made on first
                                 read, both links, the live terms); one landing is counted; a second user signs
                                 up carrying the pt_ref cookie, the way the web proxy leaves it, and the
                                 referrer's page then shows exactly one signup with a masked email and status
                                 signed_up. The referred user sees only its own page. A payout with nothing
                                 available is refused (the amount is the server's, never the client's). Both
                                 accounts are deleted at the end.

Prod: contract only. No user, code or payout is ever made there.
"""
from __future__ import annotations

import json
import re
import secrets
import urllib.error
import urllib.request

import gutil as g
from core import Fail, Skip, check, clock

CODE_RE = re.compile(r"^[23456789abcdefghjkmnpqrstuvwxyz]{8}$")
MASK_RE = re.compile(r"^[a-z0-9]•••@[a-z0-9]•••(\.[a-z]+)?$")
TOP_KEYS = ["can_request", "code", "enabled", "links", "open_payout_id", "payouts", "referred", "stats", "terms"]
STAT_KEYS = ["available_micros", "earned_micros", "in_payout_micros", "landings_30d", "paid_micros", "paying",
             "pending_micros", "signups"]
TERM_KEYS = ["cap_per_referral_usd", "commission_pct", "hold_days", "min_payout_usd", "window_months"]
ADMIN_KEYS = ["earnings", "payouts", "state", "totals"]
PASSWORD = "giga referral check " + "x" * 8


def _req(ctx, method, path, body=None, token=None, cookie=None, timeout=30):
    """(status, JSON or None, ms, set-cookie name=value pairs). Never prints a credential."""
    h = {"User-Agent": "giga-eval/1"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    if token:
        h["Authorization"] = f"Bearer {token}"
    if cookie:
        h["Cookie"] = cookie
        h["Origin"] = ctx.t.api          # better-auth trusts its own origin for a cookie-bearing write
    req = urllib.request.Request(ctx.t.api + path, data=data, method=method, headers=h)
    t0 = clock()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code, raw, hdrs = r.status, r.read(), r.headers
    except urllib.error.HTTPError as e:
        code, raw, hdrs = e.code, e.read(), e.headers
    ms = (clock() - t0) * 1000
    ctx.time("referral_req", ms)
    cookies = [c.split(";")[0] for c in (hdrs.get_all("Set-Cookie") or [])] if hdrs else []
    try:
        return code, json.loads(raw or b"null"), ms, cookies
    except ValueError:
        return code, None, ms, cookies


def _is_prod(ctx):
    return ctx.t.name == "prod" or ctx.t.api.rstrip("/") == "https://api.platinum.dev"


def _unknown_code():
    return "".join("23456789abcdefghjkmnpqrstuvwxyz"[b % 31] for b in secrets.token_bytes(8))


@check("referrals.contract", "account", kind="correctness", cost="light")
def referrals_contract(ctx):
    """An unknown code's landing is 202 and counts nothing; org keys are refused; the admin list's shape."""
    status, b, ms, _ = _req(ctx, "POST", "/v1/referrals/hit", {"code": _unknown_code()})
    if status == 429:
        raise Skip("referral landings throttled by an earlier run (per-IP bucket)")
    if status != 202 or b != {"ok": True}:
        raise Fail(f"POST /v1/referrals/hit (unknown code) -> {status} {b!r}, wanted 202 {{'ok': True}} (401 = the public route is missing)")
    ctx.metric("referral_hit_ms", round(ms, 1))
    for method, path, body in (("GET", "/v1/referrals", None),
                               ("POST", "/v1/referrals/payouts", {"method": "credits", "org_id": "org_x"})):
        status, b, _, _ = _req(ctx, method, path, body, token=ctx.t.key)
        if status != 403 or not isinstance(b, dict) or b.get("code") != "session_required":
            raise Fail(f"{method} {path} with an org API key -> {status} {b!r}, wanted 403 session_required "
                       "(a referral balance is a person's, not an org key's)")
    status, _, _, _ = _req(ctx, "GET", "/internal/admin/referral-payouts", token=ctx.t.key)
    if status not in (401, 403):
        raise Fail(f"an org key on GET /internal/admin/referral-payouts -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        return
    status, b, ms, _ = _req(ctx, "GET", "/internal/admin/referral-payouts?state=all", token=admin)
    if status != 200 or not isinstance(b, dict) or sorted(b) != ADMIN_KEYS:
        raise Fail(f"admin GET /internal/admin/referral-payouts -> {status} keys {sorted(b) if isinstance(b, dict) else b!r}, wanted {ADMIN_KEYS}")
    ctx.metric("referral_admin_list_ms", round(ms, 1))


def _sign_up(ctx, email, cookie=None):
    """(status, session cookie header) for a new account; the session is what the personal routes accept."""
    status, b, _, cookies = _req(ctx, "POST", "/api/auth/sign-up/email",
                                 {"email": email, "password": PASSWORD, "name": "Giga Referral"}, cookie=cookie)
    return status, b, "; ".join(c for c in cookies if "session" in c)


def _delete(ctx, session):
    if session:
        _req(ctx, "POST", "/api/auth/delete-user", {"password": PASSWORD}, cookie=session)


@check("referrals.signup_attribution", "account", kind="correctness", cost="light")
def referrals_signup_attribution(ctx):
    """A referrer's code, one counted landing, a cookie-bearing signup attributed and masked, no cross-user read."""
    if _is_prod(ctx):
        raise Skip("makes two accounts and a referral code: never on prod (referrals.contract runs there)")
    status, cfg, _, _ = _req(ctx, "GET", "/v1/auth/config")
    if status == 200 and isinstance(cfg, dict) and cfg.get("signupsOpen") is False:
        raise Skip(f"sign-ups are closed on {ctx.t.name} (GET /v1/auth/config signupsOpen false): referrals.contract covers it")
    tag = secrets.token_hex(4)
    a_email, b_email = f"giga-referrer-{tag}@example.com", f"giga-referred-{tag}@example.com"
    a_sess = b_sess = ""
    try:
        status, b, a_sess = _sign_up(ctx, a_email)
        if status != 200 or not a_sess:
            raise Fail(f"referrer sign-up -> {status} {b!r} (session cookie {'set' if a_sess else 'missing'})")
        status, page, ms, _ = _req(ctx, "GET", "/v1/referrals", cookie=a_sess)
        if status != 200 or not isinstance(page, dict) or sorted(page) != TOP_KEYS:
            raise Fail(f"GET /v1/referrals -> {status} keys {sorted(page) if isinstance(page, dict) else page!r}, wanted {TOP_KEYS}")
        ctx.metric("referral_page_ms", round(ms, 1))
        if not page["enabled"]:
            raise Skip(f"the referral program is off on {ctx.t.name} (referrals.enabled false)")
        code = page["code"]
        if not CODE_RE.match(code or ""):
            raise Fail(f"code {code!r} is not 8 characters of the unambiguous alphabet")
        links = page["links"] or {}
        if not (str(links.get("query", "")).endswith(f"/?r={code}") and str(links.get("short", "")).endswith(f"/r/{code}")):
            raise Fail(f"links {links!r} do not carry the code {code}")
        if sorted(page["stats"]) != STAT_KEYS or sorted(page["terms"]) != TERM_KEYS:
            raise Fail(f"stats/terms keys {sorted(page['stats'])} / {sorted(page['terms'])}")
        if (page["stats"]["signups"], page["stats"]["landings_30d"], page["referred"], page["payouts"]) != (0, 0, [], []):
            raise Fail(f"a new referrer's page is not empty: {page['stats']!r}")
        status, again, _, _ = _req(ctx, "GET", "/v1/referrals", cookie=a_sess)
        if status != 200 or again.get("code") != code:
            raise Fail(f"a second read changed the code: {code} -> {again.get('code') if isinstance(again, dict) else again!r}")

        status, hit, _, _ = _req(ctx, "POST", "/v1/referrals/hit", {"code": code.upper()})
        if status == 429:
            raise Skip("referral landings throttled by an earlier run (per-IP bucket)")
        if status != 202:
            raise Fail(f"landing on {code} -> {status} {hit!r}")

        status, b, b_sess = _sign_up(ctx, b_email, cookie=f"pt_ref={code}")
        if status != 200 or not b_sess:
            raise Fail(f"referred sign-up with pt_ref={code} -> {status} {b!r}")
        # attribution runs after the signup answers (it never holds the signup up)
        seen = g.until(lambda: (lambda r: r[1] if r[0] == 200 and r[1]["stats"]["signups"] >= 1 else None)(
            _req(ctx, "GET", "/v1/referrals", cookie=a_sess)), 15, step=0.5, what="the referral to show on the referrer's page")
        st = seen["stats"]
        if (st["signups"], st["landings_30d"]) != (1, 1):
            raise Fail(f"after one landing and one signup: signups {st['signups']}, landings_30d {st['landings_30d']}, wanted 1 and 1")
        row = seen["referred"][0]
        if not MASK_RE.match(row["email"]) or row["email"] != "g•••@e•••.com" or b_email in json.dumps(seen):
            raise Fail(f"the referred account reads {row['email']!r} (and the full address must never appear), wanted g•••@e•••.com")
        if (row["status"], row["earned_micros"]) != ("signed_up", 0):
            raise Fail(f"referred row {row!r}, wanted status signed_up and 0 earned")

        status, theirs, _, _ = _req(ctx, "GET", "/v1/referrals", cookie=b_sess)
        if status != 200 or theirs.get("code") == code or theirs["stats"]["signups"] != 0 or theirs["referred"] != []:
            raise Fail(f"the referred user's page leaks the referrer's: {status} code {theirs.get('code')!r} stats {theirs.get('stats')!r}")
        status, pay, _, _ = _req(ctx, "POST", "/v1/referrals/payouts",
                                 {"method": "paypal", "email": "giga@example.com", "amount_micros": 999_000_000}, cookie=a_sess)
        if status != 400 or not isinstance(pay, dict) or pay.get("code") != "nothing_available" or pay.get("available_micros") != 0:
            raise Fail(f"a payout with nothing available -> {status} {pay!r}, wanted 400 nothing_available with available_micros 0")
    finally:
        _delete(ctx, b_sess)
        _delete(ctx, a_sess)

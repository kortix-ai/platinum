"""Printed promo codes, live: the claim page's preview, one claim per person, credit that expires,
and compute-only promo credit (a free org gets no inference).

  billing.promo_preview_contract   signed out, on every target (prod included): an unknown or
                                   malformed code is the same 404, never a hint
  billing.promo_claim_once         off prod, with an admin token: mint a PUBLIC giga-tmp code
                                   ($1, credit lifetime 120 s, its own claim group), preview it
                                   signed out (exact keys: never the campaign name or cap), read
                                   claim-status (not claimed), claim it with the run's key, read
                                   claim-status again (claimed here, same expiry), refuse the
                                   second claim with a reason, and disable the code in a finally
  billing.promo_free_org_no_inference
                                   with a FREE org's key (GIGA_FREE_KEY / meta.free_key_file: an
                                   org that never paid cash): /v1/inference answers 402
                                   payment_required before any model is called

Nothing here creates a charge. The only money that moves is the $1 test grant on a non-prod
target, which expires 120 s after the claim.
"""
from __future__ import annotations

import json
import os
import secrets
import time
import urllib.error
import urllib.request

import gutil as g
from core import Fail, Skip, check, clock

PREVIEW_KEYS = ["code", "credit_ttl_seconds", "credit_usd", "ends_at", "starts_at", "status"]


def _req(ctx, method, path, body=None, token=None, timeout=30):
    """(status, JSON or None) with an optional bearer; never prints the token."""
    h = {"User-Agent": "giga-eval/1"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    if token:
        h["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(ctx.t.api + path, data=data, method=method, headers=h)
    t0 = clock()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        code, raw = e.code, e.read()
    ctx.time("promo_req", (clock() - t0) * 1000)
    try:
        return code, json.loads(raw or b"null")
    except ValueError:
        return code, None


def _not_prod(ctx):
    if ctx.t.name == "prod" or ctx.t.api.rstrip("/") in ("https://api.platinum.dev",):
        raise Skip("promo claims mint and redeem a code: never on prod")


def _iso(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + seconds))


def _epoch(iso):
    from datetime import datetime
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


@check("billing.promo_preview_contract", "billing")
def promo_preview_contract(ctx):
    """The claim page's signed-out read: an unknown code and a malformed one are the same 404."""
    # All within the route's 1-64 character path segment: a longer one is not a code path at all and
    # goes through the normal auth gate (401), which says nothing about promotions.
    for code in (f"giganone{secrets.token_hex(4)}", "a", "x" * 60):
        status, b = _req(ctx, "GET", f"/v1/auth/promotions/{code}/preview")
        if status == 429:
            raise Skip("preview throttled (20/burst per IP) by an earlier run")
        if status != 404:
            raise Fail(f"preview of a code that does not exist -> {status} {b!r}, wanted 404")


@check("billing.promo_claim_once", "billing")
def promo_claim_once(ctx):
    """A public code: preview shape, one claim with an expiry, a second claim refused with its reason."""
    _not_prod(ctx)
    admin = g.admin_token(ctx)
    code = f"GIGA{secrets.token_hex(3).upper()}"
    group = f"giga-tmp-{secrets.token_hex(4)}"
    status, b = _req(ctx, "POST", "/internal/admin/promotions", {
        "name": "giga-tmp promo claim", "credit_usd": 1, "code": code, "public": True,
        "starts_at": _iso(-60), "ends_at": _iso(3600), "max_redemptions": 5,
        "credit_ttl_seconds": 120, "claim_group": group,
    }, token=admin)
    if status != 201:
        raise Fail(f"admin create of a public code -> {status} {b!r}")
    pid = b["promotion"]["id"]
    try:
        # Promotions follow billing (flags.promotions = billing live). A target without live billing
        # answers the preview and the redeem 404 by design: nothing here to judge.
        status, acct = _req(ctx, "GET", "/v1/billing/account", token=ctx.t.key)
        if status == 200 and isinstance(acct, dict) and acct.get("promotions_available") is False:
            raise Skip("promotions are off on this target (billing is not live)")
        status, p = _req(ctx, "GET", f"/v1/auth/promotions/{code.lower()}/preview")
        if status != 200:
            raise Fail(f"preview of a live public code -> {status} {p!r}")
        if sorted(p) != PREVIEW_KEYS:
            raise Fail(f"preview exposes {sorted(p)}, wanted exactly {PREVIEW_KEYS} (never name/cap/count)")
        if p["credit_usd"] != 1 or p["credit_ttl_seconds"] != 120 or p["status"] != "active":
            raise Fail(f"preview says {p!r}")

        # The claim page reads this before it draws the Claim button.
        unclaimed = {"claimed": False, "on_this_org": False, "expires_at": None, "expired": False}
        status, s0 = _req(ctx, "GET", f"/v1/billing/promotions/{code.lower()}/claim-status", token=ctx.t.key)
        if status != 200 or s0 != unclaimed:
            raise Fail(f"claim-status before any claim -> {status} {s0!r}, wanted {unclaimed!r}")

        t0 = time.time()
        status, r = _req(ctx, "POST", "/v1/billing/promotions/redeem", {"code": code}, token=ctx.t.key)
        if status == 403 and (r or {}).get("code") in ("sign_in_required", "email_unverified"):
            # A key with no verified person behind it may not claim: that IS the rule.
            return
        if status != 200:
            raise Fail(f"first claim -> {status} {r!r}")
        exp = r.get("expires_at")
        if not exp:
            raise Fail(f"a claim of an expiring code returned no expires_at: {r!r}")
        life = _epoch(exp) - t0
        if not (60 < life < 180):
            raise Fail(f"credit lifetime {life:.0f} s, wanted ~120 s")
        status, s1 = _req(ctx, "GET", f"/v1/billing/promotions/{code}/claim-status", token=ctx.t.key)
        claimed = {"claimed": True, "on_this_org": True, "expires_at": exp, "expired": False}
        if status != 200 or s1 != claimed:
            raise Fail(f"claim-status after the claim -> {status} {s1!r}, wanted {claimed!r}")
        status, r2 = _req(ctx, "POST", "/v1/billing/promotions/redeem", {"code": code}, token=ctx.t.key)
        if status != 409 or (r2 or {}).get("code") != "already_claimed":
            raise Fail(f"second claim by the same person -> {status} {r2!r}, wanted 409 already_claimed")
    finally:
        _req(ctx, "POST", f"/internal/admin/promotions/{pid}/disable", token=admin)


def _free_key(ctx):
    k = os.environ.get("GIGA_FREE_KEY")
    p = ctx.t.meta.get("free_key_file")
    if not k and p and os.path.exists(os.path.expanduser(p)):
        k = open(os.path.expanduser(p)).read().strip()
    if not k:
        raise Skip("no free-org key (GIGA_FREE_KEY or meta.free_key_file)")
    return k


@check("billing.promo_free_org_no_inference", "billing")
def promo_free_org_no_inference(ctx):
    """A free org (never paid cash; promo or trial credit only) is compute-only: inference is a 402."""
    key = _free_key(ctx)
    status, m = _req(ctx, "GET", "/v1/inference/models", token=key)
    if status == 404:
        raise Skip("inference is not enabled on this target")
    ids = [x.get("id") for x in ((m or {}).get("data") or []) if isinstance(x, dict) and x.get("id")]
    if not ids:
        raise Skip("no inference model is listed on this target")
    status, b = _req(ctx, "POST", "/v1/inference/chat/completions",
                     {"model": ids[0], "messages": [{"role": "user", "content": "hi"}], "max_tokens": 1}, token=key)
    if status != 402 or (b or {}).get("code") != "payment_required":
        raise Fail(f"free org inference -> {status} {b!r}, wanted 402 payment_required")

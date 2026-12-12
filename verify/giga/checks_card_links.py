"""QR card links, live: the API behind platinum.dev/cm/<id> (apps/api/src/api/cardLinksAdmin.ts).

  web.card_links_public_contract   signed out, on every target (prod included): a card id nobody made
                                   is a 404 for the read and for the scan record, and a malformed id
                                   is a 404 too. Writes nothing.
  web.card_links_admin_scan        off prod, with an admin token: an org key is refused the admin
                                   routes (403); an admin makes a giga-tmp card (generated id in the
                                   alphabet), reads it signed out (exactly label, offer, subject,
                                   body), records an open and a "book" choice, sees scan_count 1 and
                                   both records with only coarse fields (no IP, no User-Agent), hits
                                   the per-card-per-minute cap, then disables it: read and scan 404.

The card stays as a disabled row (cards are never deleted: a printed id must resolve forever).
"""
from __future__ import annotations

import json
import secrets
import time
import urllib.error
import urllib.request

import gutil as g
from core import Fail, Skip, check, clock

ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"
PUBLIC_KEYS = ["body", "label", "offer", "subject"]
SCAN_KEYS = ["action", "city", "country", "device", "id", "scanned_at"]
SCANS_PER_MINUTE = 5   # apps/api/src/cardLinks.ts


def _req(ctx, method, path, body=None, token=None, timeout=30):
    """(status, JSON or None, ms) with an optional bearer; never prints the token."""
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
    ms = (clock() - t0) * 1000
    ctx.time("card_link_req", ms)
    try:
        return code, json.loads(raw or b"null"), ms
    except ValueError:
        return code, None, ms


def _unknown_id():
    return "".join(ALPHABET[b & 31] for b in secrets.token_bytes(6))


def _not_prod(ctx):
    if ctx.t.name == "prod" or ctx.t.api.rstrip("/") in ("https://api.platinum.dev",):
        raise Skip("makes a card link (a row that is never deleted): never on prod")


@check("web.card_links_public_contract", "web", kind="correctness", cost="light")
def card_links_public_contract(ctx):
    """Signed out: an unknown card id is a 404 for the read and the scan record; a malformed one too."""
    for cid in (_unknown_id(), "ABCDEF", "o0l1ab"):
        status, b, ms = _req(ctx, "GET", f"/v1/public/card-links/{cid}")
        if status == 429:
            raise Skip("card link reads throttled by an earlier run (per-IP bucket)")
        if status != 404:
            raise Fail(f"GET /v1/public/card-links/{cid} -> {status} {b!r}, wanted 404 (401 = the public route is missing)")
        ctx.time("card_link_read_ms", ms)
        status, b, _ = _req(ctx, "POST", f"/v1/public/card-links/{cid}/scan", {"device": "iPhone"})
        if status == 429:
            raise Skip("card link scans throttled by an earlier run (per-IP bucket)")
        if status != 404:
            raise Fail(f"POST /v1/public/card-links/{cid}/scan -> {status} {b!r}, wanted 404")


@check("web.card_links_admin_scan", "web", kind="correctness", cost="light")
def card_links_admin_scan(ctx):
    """An admin makes a card; signed out it reads, records an open and a choice, caps, and disables."""
    _not_prod(ctx)
    admin = g.admin_token(ctx)
    status, b, _ = _req(ctx, "GET", "/internal/admin/card-links", token=ctx.t.key)
    if status not in (401, 403):
        raise Fail(f"an org key on GET /internal/admin/card-links -> {status}, wanted 403")

    status, b, _ = _req(ctx, "POST", "/internal/admin/card-links", {
        "label": f"giga-tmp {secrets.token_hex(3)}", "offer": "Run one giga check on Platinum.",
        "body": "Let's run one giga check.", "notes": "verify/giga checks_card_links.py",
    }, token=admin)
    if status != 201:
        raise Fail(f"admin create of a card link -> {status} {b!r}")
    cid = b["card_link"]["id"]
    if len(cid) != 6 or any(ch not in ALPHABET for ch in cid):
        raise Fail(f"generated id {cid!r} is not 6 characters of {ALPHABET}")
    try:
        status, p, ms = _req(ctx, "GET", f"/v1/public/card-links/{cid}")
        if status != 200 or not isinstance(p, dict) or sorted(p) != PUBLIC_KEYS:
            raise Fail(f"signed-out read -> {status} {p!r}, wanted exactly {PUBLIC_KEYS} (never notes or counts)")
        ctx.metric("card_link_read_ms", round(ms, 1))

        # Keep the open, the choice and the cap burst inside one wall-clock minute.
        if time.gmtime().tm_sec > 45:
            time.sleep(61 - time.gmtime().tm_sec)
        status, r, ms = _req(ctx, "POST", f"/v1/public/card-links/{cid}/scan", {"device": "iPhone", "city": "Berlin", "country": "DE"})
        if status != 202 or r != {"recorded": True}:
            raise Fail(f"scan record -> {status} {r!r}, wanted 202 recorded")
        ctx.metric("card_link_scan_ms", round(ms, 1))
        status, r, _ = _req(ctx, "POST", f"/v1/public/card-links/{cid}/scan", {"device": "iPhone", "choice": "book"})
        if status != 202 or r != {"recorded": True}:
            raise Fail(f"choice record -> {status} {r!r}, wanted 202 recorded")

        status, s, _ = _req(ctx, "GET", f"/internal/admin/card-links/{cid}/scans", token=admin)
        if status != 200:
            raise Fail(f"admin scans -> {status} {s!r}")
        if s["card_link"]["scan_count"] != 1 or not s["card_link"]["last_scan_at"]:
            raise Fail(f"after one open and one choice: {s['card_link']!r}, wanted scan_count 1 and a last_scan_at")
        rows = s["scans"]
        if sorted(x["action"] for x in rows) != ["book", "open"] or any(sorted(x) != SCAN_KEYS for x in rows):
            raise Fail(f"scan records {rows!r}, wanted an open and a book with exactly {SCAN_KEYS}")
        opened = next(x for x in rows if x["action"] == "open")
        if (opened["device"], opened["city"], opened["country"]) != ("iPhone", "Berlin", "DE"):
            raise Fail(f"the open recorded {opened!r}")

        answers = [_req(ctx, "POST", f"/v1/public/card-links/{cid}/scan", {"device": "Mac"})[1] for _ in range(SCANS_PER_MINUTE)]
        recorded = sum(1 for a in answers if a == {"recorded": True})
        capped = sum(1 for a in answers if a == {"recorded": False, "reason": "capped"})
        if recorded != SCANS_PER_MINUTE - 2 or capped != 2:
            raise Fail(f"{SCANS_PER_MINUTE} more records in the same minute: {recorded} recorded, {capped} capped; "
                       f"wanted {SCANS_PER_MINUTE - 2} and 2 (cap {SCANS_PER_MINUTE}/min)")
    finally:
        status, d, _ = _req(ctx, "POST", f"/internal/admin/card-links/{cid}/disable", token=admin)
    if status != 200 or d["card_link"]["enabled"] is not False:
        raise Fail(f"disable -> {status} {d!r}")
    status, _, _ = _req(ctx, "GET", f"/v1/public/card-links/{cid}")
    if status != 404:
        raise Fail(f"a disabled card's read -> {status}, wanted 404")
    status, _, _ = _req(ctx, "POST", f"/v1/public/card-links/{cid}/scan", {"device": "iPhone"})
    if status != 404:
        raise Fail(f"a disabled card's scan -> {status}, wanted 404")

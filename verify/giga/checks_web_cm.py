"""platinum.dev/cm/<id>: the QR printed on a mailed card (apps/web/app/cm/[id], PR #3246).

The web origin is the target's: api.platinum.dev -> platinum.dev, api-staging -> staging,
api-dev -> dev. A target with no public web (the load lane) skips, and so does a web that
answers with Vercel's SSO wall (Dev and Staging previews are behind it). Read-only, no key:
anonymous GETs exactly as a phone that scanned the card makes them. Safe on prod.
"""
from __future__ import annotations

import time
import urllib.error
import urllib.parse
import urllib.request

from core import Fail, Skip, check

WEB = {
    "api.platinum.dev": "https://platinum.dev",
    "api-staging.platinum.dev": "https://staging.platinum.dev",
    "api-dev.platinum.dev": "https://dev.platinum.dev",
}
# One printed id and what its page must show (apps/web/lib/cm-links.ts; test_web_cm.py keeps them in step).
CARD_ID = "gs9yr6"
MUST = (
    "sandboxes to Platinum. You won",                           # the card's offer, one line (React escapes the apostrophe)
    'href="/dashboard?ref=cm_gs9yr6">Start on your own<',        # self-serve is the primary action (ref: a sign-up from a card)
    'href="mailto:hello@platinum.dev?subject=n8n%20%C3%97%20Platinum',   # the reply is a plain link
    ">Or reply to us<",
    "This link is unique to your card: we record that it was opened, nothing else.",
    'content="noindex, nofollow"',
)
NEVER = ('http-equiv="refresh"',)   # the page must not navigate anywhere on its own
UNKNOWN_ID = "zzzzzz"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def web_origin(api: str) -> str | None:
    host = urllib.parse.urlsplit(api).hostname or ""
    return WEB.get(host)


def _get(url: str, timeout=30):
    """(status, {header: value} lower-cased, body text, wall ms) with redirects NOT followed."""
    req = urllib.request.Request(url, headers={"User-Agent": "giga-eval/1 (Mozilla/5.0 compatible)"})
    t0 = time.perf_counter()
    try:
        r = _OPENER.open(req, timeout=timeout)
        code, hdrs, body = r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        code, hdrs, body = e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, e.read() or b""
    return code, hdrs, body.decode("utf-8", "replace"), (time.perf_counter() - t0) * 1000.0


def _fetch(url: str):
    """_get, following one redirect that stays on platinum.dev (prod's apex answers 307 to www),
    never an SSO wall: a phone follows the same hop."""
    code, hdrs, body, ms = _get(url)
    loc = hdrs.get("location", "")
    host = urllib.parse.urlsplit(urllib.parse.urljoin(url, loc)).hostname or ""
    if 300 <= code < 400 and (host == "platinum.dev" or host.endswith(".platinum.dev")):
        code, hdrs, body, ms2 = _get(urllib.parse.urljoin(url, loc))
        ms += ms2
    return code, hdrs, body, ms


def _behind_sso(code: int, hdrs: dict) -> bool:
    loc = hdrs.get("location", "")
    return code in (401, 403) or (300 <= code < 400 and ("vercel.com" in loc or "sso" in loc.lower()))


@check("web.cm_qr_link", "web", kind="correctness", cost="light")
def web_cm_qr_link(ctx):
    """A printed card's /cm/<id> answers 200 with its offer, self-serve first, the reply only as a
    mailto link, the unique-link notice and noindex; an unknown id is the site's 404."""
    origin = web_origin(ctx.t.api)
    if not origin:
        raise Skip(f"no public web origin for {ctx.t.api} (the card page lives on the web app)")
    code, hdrs, body, ms = _fetch(f"{origin}/cm/{CARD_ID}")
    if _behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    ctx.metric("cm_page_ms", round(ms, 1))
    if code != 200:
        raise Fail(f"GET {origin}/cm/{CARD_ID} -> {code}, wanted 200 (the QR on a printed card)")
    missing = [m for m in MUST if m not in body]
    if missing:
        raise Fail(f"/cm/{CARD_ID} is missing {missing}")
    found = [n for n in NEVER if n in body]
    if found:
        raise Fail(f"/cm/{CARD_ID} navigates on its own: {found}")
    code, hdrs, _, _ = _fetch(f"{origin}/cm/{UNKNOWN_ID}")
    if _behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 404:
        raise Fail(f"GET {origin}/cm/{UNKNOWN_ID} -> {code}, wanted the site's 404")

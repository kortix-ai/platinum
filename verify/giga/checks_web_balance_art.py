"""The credit balance card's art, as a browser downloads it (#3755, apps/web/app/dashboard/page.tsx EaArt.wallet).

The Billing page's credit balance card draws a stack of dollar notes, the top one engraved with a "$" in a ring.
The engraving is set in one font string that only this piece uses; minified, it survives as a literal in the
/dashboard JavaScript. This check reads the served /dashboard the way a browser does: it answers 200 and one of the
scripts it loads carries that string. The voxel wallet it replaced had no engraving, so a rollback fails it.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_cm as web
from core import Fail, Skip, check

# The "$" engraving's font, written once in EaArt.wallet.
MARKER = "700 1.75px -apple-system, Inter, sans-serif"
_SCRIPT = re.compile(r'<script[^>]+src="([^"]+\.js[^"]*)"')


def scripts(body: str) -> list[str]:
    """The script srcs /dashboard loads, each once, in page order."""
    out = []
    for src in _SCRIPT.findall(body):
        src = src.replace("&amp;", "&")
        if src not in out:
            out.append(src)
    return out


@check("web.balance_art", "web", kind="correctness", cost="light")
def web_balance_art(ctx):
    """/dashboard answers 200 and ships the dollar-note art of the credit balance card."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_art(ctx, local)
    return _assert_art(ctx, origin)


def _assert_art(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}/dashboard")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/dashboard -> {code}, wanted 200")
    srcs = scripts(body)
    if not srcs:
        raise Fail("/dashboard loads no script")
    bad = []
    for src in srcs:
        scode, _, sbody, _ = web._fetch(urllib.parse.urljoin(f"{origin}/dashboard", src))
        if scode != 200:
            bad.append(f"{src} -> {scode}")
        elif MARKER in sbody:
            ctx.metric("balance_art_scripts_read", srcs.index(src) + 1)
            ctx.metric("balance_art_ms", round((time.perf_counter() - t0) * 1000.0, 1))
            return
    if bad:
        raise Fail(f"/dashboard scripts that do not load: {bad[:4]}")
    raise Fail(f"none of the {len(srcs)} scripts /dashboard loads carries the credit balance note engraving "
               f"({MARKER!r}, EaArt.wallet in app/dashboard/page.tsx)")

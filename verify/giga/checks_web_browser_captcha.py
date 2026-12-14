"""The CAPTCHA chip in the browser view's address bar, as a browser downloads it (apps/web/app/dashboard/BrowserView.tsx).

The full-size view of a browser created with CAPTCHA solving reads the browser's CAPTCHA report
(GET /v1/browsers/:id/captcha?limit=1) and shows a chip at the address bar's right end: "Solving CAPTCHA…" while
its newest solve is pending, "CAPTCHA solved" for 3 s once it worked, "CAPTCHA needs you" (a button that takes
control) once it failed (app/dashboard/browser-view.ts captchaChip). The three labels, the report's path and the
chip's class survive minification as literals in the /dashboard JavaScript. This check reads the served
/dashboard the way a browser does: it answers 200 and its scripts carry every marker. A rollback fails it. None
of the labels names a CAPTCHA vendor or the solver, and the check fails if one does.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, anonymous, safe on prod. The chip's states against real CAPTCHAs are driven
in a real browser on Dev by the PR's E2E (its evidence file); this check proves the shipped app carries them.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_balance_art as art
import checks_web_cm as web
from core import Fail, Skip, check

MARKERS = (
    "Solving CAPTCHA…",
    "CAPTCHA solved",
    "CAPTCHA needs you",
    ": take control to solve it",
    "/captcha?limit=1",
    "bv-chip needs",
)
# What a person reads in the chip never names a vendor or the solver.
VENDOR = re.compile(r"(Solving|CAPTCHA (solved|needs you))[^\"']{0,40}(recaptcha|hcaptcha|turnstile|cloudflare|google|solver)", re.I)


def missing_markers(js: str) -> list[str]:
    """The markers the scripts do not carry; [] = the chip is there."""
    return [m for m in MARKERS if m not in js]


@check("web.browser_captcha_chip", "web", kind="correctness", cost="light")
def web_browser_captcha_chip(ctx):
    """/dashboard answers 200 and ships the address bar's CAPTCHA chip."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_chip(ctx, local)
    return _assert_chip(ctx, origin)


def _assert_chip(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}/dashboard")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/dashboard -> {code}, wanted 200")
    srcs = art.scripts(body)
    if not srcs:
        raise Fail("/dashboard loads no script")
    js, bad = [], []
    for src in srcs:
        scode, _, sbody, _ = web._fetch(urllib.parse.urljoin(f"{origin}/dashboard", src))
        if scode != 200:
            bad.append(f"{src} -> {scode}")
        else:
            js.append(sbody)
    if bad:
        raise Fail(f"/dashboard scripts that do not load: {bad[:4]}")
    text = "\n".join(js)
    missing = missing_markers(text)
    ctx.metric("captcha_chip_markers", len(MARKERS) - len(missing))
    ctx.metric("captcha_chip_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    problems = []
    if missing:
        problems.append(f"none of the {len(srcs)} scripts /dashboard loads carries {missing}")
    if VENDOR.search(text):
        problems.append(f"a chip label names a vendor: {VENDOR.search(text).group(0)!r}")
    if problems:
        raise Fail("; ".join(problems) + " (app/dashboard/BrowserView.tsx, browser-view.ts CAPTCHA_CHIP_TEXT)")

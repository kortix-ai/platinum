"""The New browser launch screen, as a browser downloads it (apps/web/app/dashboard/NewBrowserPanel.tsx).

The Browsers tab's "New browser" opens a launch screen in two columns (#4016): what the browser is on the left
(Location on a globe, profile, timeout, switches, your own proxy, Advanced), code to connect to it on the right,
and "Launch & open" under the run's cost. It replaced a side panel that listed every option (#3907), which had
replaced a modal with a name and a profile only. The screen's control names, and the request fields its body
builder (app/dashboard/browser-create.ts) sets, survive minification as literals in the /dashboard JavaScript.
This check reads the served /dashboard the way a browser does: it answers 200, its scripts carry every marker,
and none carries the old modal's hint. A rollback fails it.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import time
import urllib.parse

import checks_web_balance_art as art
import checks_web_cm as web
from core import Fail, Skip, check

# What only the launch screen ships: its launch button and its control names, one per option (none was in
# #3907's panel): the custom proxy, the timeout's end, Location's country search, the fingerprint's country
# ("Follow Location") and the Connect column's copy; and the POST /v1/browsers fields the old modal never set
# (it sent name and profile_id only); max_duration_minutes is in every body the screen builds.
MARKERS = (
    "Launch & open",
    "Use my own proxy",
    "When the timeout ends",
    "Search countries",
    "Follow Location",
    "Copy for agents",
    "max_duration_minutes",
    "idle_timeout_minutes",
    "web_bot_auth",
    "headful",
)
# The name-only modal's hint, gone with it.
OLD_MODAL = "Starting a browser can take up to a minute and a half."


def missing_markers(js: str) -> list[str]:
    """The markers the scripts do not carry; [] = the launch screen is there."""
    return [m for m in MARKERS if m not in js]


@check("web.browser_create_panel", "web", kind="correctness", cost="light")
def web_browser_create_panel(ctx):
    """/dashboard answers 200 and ships the New browser launch screen."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_panel(ctx, local)
    return _assert_panel(ctx, origin)


def _assert_panel(ctx, origin: str):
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
    ctx.metric("browser_create_markers", len(MARKERS) - len(missing))
    ctx.metric("browser_create_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    problems = []
    if missing:
        problems.append(f"none of the {len(srcs)} scripts /dashboard loads carries {missing}")
    if OLD_MODAL in text:
        problems.append("the name-only New browser modal is still shipped")
    if problems:
        raise Fail("; ".join(problems) + " (app/dashboard/NewBrowserPanel.tsx)")

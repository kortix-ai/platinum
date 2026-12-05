"""The New browser launch screen, as a browser downloads it (apps/web/app/dashboard/NewBrowserPanel.tsx).

The Browsers tab's "New browser" opens a launch screen with every option POST /v1/browsers takes: name, saved
profile, display, network (direct, the managed residential proxy, your own proxy), fingerprint, region, idle
timeout and Web Bot Auth, beside a Connect pane with code for those settings. It used to open a modal with a name
and a profile only. The screen's section and control names, and the request fields its body builder
(app/dashboard/browser-create.ts) sets, survive
minification as literals in the /dashboard JavaScript. This check reads the served /dashboard the way a browser
does: it answers 200, its scripts carry every marker, and none carries the old modal's hint. A rollback fails it.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import time
import urllib.parse

import checks_web_balance_art as art
import checks_web_cm as web
from core import Fail, Skip, check

# What only the launch screen ships: its settings heading, three control names, the copy action, and the
# POST /v1/browsers fields the old modal never set (it sent name and profile_id only).
MARKERS = (
    "Browser settings",
    "Web Bot Auth",
    "Use my own proxy",
    "Copy for agents",
    "idle_timeout_minutes",
    "web_bot_auth",
    "headful",
)
# The name-only modal's hint, gone with it.
OLD_MODAL = "Starting a browser can take up to a minute and a half."


def missing_markers(js: str) -> list[str]:
    """The markers the scripts do not carry; [] = the panel is there."""
    return [m for m in MARKERS if m not in js]


@check("web.browser_create_panel", "web", kind="correctness", cost="light")
def web_browser_create_panel(ctx):
    """/dashboard answers 200 and ships the New browser panel with every POST /v1/browsers option."""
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
        raise Fail("; ".join(problems) + " (NewBrowserPanel in app/dashboard/BrowsersTab.tsx)")

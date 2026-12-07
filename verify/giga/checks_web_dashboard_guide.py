"""The dashboard's getting-started guide, as a browser downloads it (apps/web/app/dashboard/agent-guide.tsx).

A pixel cube in the dashboard's corner says one line and copies one prompt for the person's coding agent. It opens by itself for
someone with no API key yet, and on `/dashboard?new` or ⌘K "Set up with your agent" for anyone. The prompt carries
no key: the agent runs `pt login`, which asks the person to approve in the browser (lib/agent-guide.ts). The
guide's strings, its prompt and its storage key survive minification as literals in the /dashboard JavaScript.
This check reads the served /dashboard the way a browser does: it answers 200 and its scripts carry every marker.
A rollback fails it.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import time
import urllib.parse

import checks_web_balance_art as art
import checks_web_cm as web
from core import Fail, Skip, check

# The bubble's heading and button, the ⌘K command, the per-person storage key, and the prompt's login step and
# its no-key rule.
MARKERS = (
    "Lost? Let your agent set it up.",
    "Copy prompt",
    "Set up with your agent",
    "pt.guide.hidden.",
    "for this project, then show me where it helps.",
    "Never ask me to paste an API key into this chat.",
)


def missing_markers(js: str) -> list[str]:
    """The markers the scripts do not carry; [] = the guide is there."""
    return [m for m in MARKERS if m not in js]


@check("web.dashboard_guide", "web", kind="correctness", cost="light")
def web_dashboard_guide(ctx):
    """/dashboard answers 200 and ships the getting-started guide with its key-free agent prompt."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_guide(ctx, local)
    return _assert_guide(ctx, origin)


def _assert_guide(ctx, origin: str):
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
    missing = missing_markers("\n".join(js))
    ctx.metric("dashboard_guide_markers", len(MARKERS) - len(missing))
    ctx.metric("dashboard_guide_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if missing:
        raise Fail(f"none of the {len(srcs)} scripts /dashboard loads carries {missing} (app/dashboard/agent-guide.tsx)")

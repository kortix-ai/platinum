"""The dashboard's GPU views, as a browser downloads them (apps/web/components/gpu.tsx).

An organization with GPU access sees its GPUs in the dashboard. A visitor with no session sees none of it, so this
check reads what the served /dashboard ships: it answers 200 and its stylesheets carry each GPU view's rules. A
rollback, or a build that drops one of them, fails it. What each view shows, and that it is hidden without GPU
access, is held by apps/web/test/gpu-*.test.mjs.

Origins as in checks_web_dashboard. Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import re

import checks_web_cm as web
import checks_web_dashboard as dashboard
from core import check

# Each GPU view and a rule only it has.
VIEWS = (
    ("GPU model picker of New sandbox", re.compile(r"\.gpu-sizes\b")),
    ("GPU column of the Sandboxes list", re.compile(r"\.gpu-tag\b")),
    ("GPU limit of the Organization page", re.compile(r"\.gpu-pips\b")),
    ("GPU card of the Usage page", re.compile(r"\.dx-gpu-card\b")),
)


@check("web.dashboard_gpu", "web", kind="correctness", cost="light")
def web_dashboard_gpu(ctx):
    """/dashboard answers 200 and ships the styles of every GPU view."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return dashboard._assert_dashboard(ctx, local, VIEWS, "components/gpu.css, app/dashboard/shell.css")
    return dashboard._assert_dashboard(ctx, origin, VIEWS, "components/gpu.css, app/dashboard/shell.css")

"""The dashboard's shared components, as a browser downloads them (#3736, apps/web/app/dashboard).

The dashboard redesign moved every page onto shared components: the Alert (default, success, warning and
destructive banners), NumberField (− / + steppers in place of the browser's spin buttons), and CodeTabs (the code
block with language tabs and Copy). They are styled in components/base (Tailwind, in the app stylesheet) and components/ui/ui.css, which /dashboard links. This check reads
the served /dashboard the way a browser does: it answers 200 and its stylesheets carry each component's rules.
Before the redesign none of the three existed, so a rollback, or a build that drops ui.css from the dashboard,
fails it.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_cm as web
from core import Fail, Skip, check

# Each shared component and a rule only it has. Matched with optional whitespace, so minified CSS passes too.
COMPONENTS = (
    # The Alert's destructive tone (components/base/alert.tsx compiles to a `--alert: var(--ui-danger)` rule).
    ("Alert", re.compile(r"--alert:\s*var\(--ui-danger\)")),
    ("NumberField", re.compile(r"\.ui-number-step\b")),
    ("CodeTabs", re.compile(r"\.ui-codetabs-tab\b")),
)
_STYLESHEET = re.compile(r'<link[^>]+rel="stylesheet"[^>]*href="([^"]+\.css[^"]*)"|<link[^>]+href="([^"]+\.css[^"]*)"[^>]*rel="stylesheet"')


def stylesheets(body: str) -> list[str]:
    """The stylesheet hrefs /dashboard links, each once, in page order."""
    out = []
    for a, b in _STYLESHEET.findall(body):
        href = (a or b).replace("&amp;", "&")
        if href not in out:
            out.append(href)
    return out


# The Organization page on the Account page's grouped settings rows (#3751, app/dashboard/OrganizationTab.tsx):
# the group head that carries an action (Members + Invite) and the usage meter. Neither rule existed before.
SETTINGS_ROWS = (
    ("group head", re.compile(r"\.dx-sgroup-head\b")),
    ("usage meter", re.compile(r"\.dx-meter-track\b")),
)


def missing_components(css: str, components=COMPONENTS) -> list[str]:
    """The shared components whose rules the CSS does not carry; [] = all there."""
    return [name for name, rule in components if not rule.search(css)]


@check("web.dashboard_components", "web", kind="correctness", cost="light")
def web_dashboard_components(ctx):
    """/dashboard answers 200 and ships the Alert, NumberField and CodeTabs styles."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_dashboard(ctx, local)
    return _assert_dashboard(ctx, origin)


@check("web.dashboard_settings_rows", "web", kind="correctness", cost="light")
def web_dashboard_settings_rows(ctx):
    """/dashboard answers 200 and ships the Organization page's settings-row and usage-meter styles."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_dashboard(ctx, local, SETTINGS_ROWS, "app/dashboard/shell.css")
    return _assert_dashboard(ctx, origin, SETTINGS_ROWS, "app/dashboard/shell.css")


def _assert_dashboard(ctx, origin: str, components=COMPONENTS, source="components/base, components/ui/ui.css"):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}/dashboard")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    ctx.metric("dashboard_page_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if code != 200:
        raise Fail(f"GET {origin}/dashboard -> {code}, wanted 200")
    sheets = stylesheets(body)
    if not sheets:
        raise Fail("/dashboard links no stylesheet")
    css, bad = [], []
    for href in sheets:
        scode, _, sbody, _ = web._fetch(urllib.parse.urljoin(f"{origin}/dashboard", href))
        if scode != 200:
            bad.append(f"{href} -> {scode}")
        else:
            css.append(sbody)
    ctx.metric("dashboard_stylesheets", len(sheets))
    if bad:
        raise Fail(f"/dashboard stylesheets that do not load: {bad[:4]}")
    missing = missing_components("\n".join(css), components)
    if missing:
        raise Fail(f"/dashboard ships no styles for {', '.join(missing)} ({source}): "
                   f"the shared components are missing from the build")

"""The operator panel as it is served: its own sign-in stands before it (checks_web_site.py never opens it)."""
import re
from contextlib import nullcontext
from urllib.parse import urljoin

import checks_web_cm as web
from checks_web_balance_art import scripts
from core import Fail, Skip, check

# The dashboard's rail and tabs in the panel, and the switches of an organization that it must keep.
MARKERS = ("ax-tabs", "ax-rail-status", "dx-rail-subitem", "gpus in use", "gpu access", "gpu-enabled")


def _script(src):
    status, _, js, _ = web._fetch(src)
    if status != 200:
        raise Fail(f"panel script returned {status}")
    return js


@check("web.admin_panel", "web", kind="correctness", cost="light")
def admin_panel(ctx):
    """/admin answers, and its scripts hold the rail, the tabs and the GPU switch."""
    origin = web.web_origin(ctx.t.api)
    with nullcontext(origin) if origin else web._local_origin(ctx.note) as base:
        url = f"{base}/admin"
        code, headers, body, _ = web._fetch(url)
        if web._behind_sso(code, headers):
            raise Skip("the panel is behind SSO")
        if code != 200:
            raise Fail(f"GET /admin returned {code}")
        found = set()
        first = [urljoin(url, src) for src in scripts(body)]
        seen, more = set(first), []
        for src in first:
            js = _script(src)
            found.update(m for m in MARKERS if m in js)
            # The panel is loaded after the page: a script of the page names its files.
            more += [f"{base}/_next/{f}" for f in re.findall(r"static/chunks/[\w.~-]+\.js", js)]
        for src in dict.fromkeys(more):
            if src not in seen and len(found) < len(MARKERS):
                js = _script(src)
                found.update(m for m in MARKERS if m in js)
        ctx.metric("web_admin_panel", len(found))
        if len(found) != len(MARKERS):
            raise Fail(f"the panel lacks {[m for m in MARKERS if m not in found]}")

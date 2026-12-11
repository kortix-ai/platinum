"""The public subprocessor list (apps/web/app/subprocessors/page.tsx, data in apps/web/lib/legal.ts) and the DPA row in
Organization settings (apps/web/app/dashboard/OrganizationTab.tsx, group "Compliance").

The list is a legal statement: the Platinum DPA's signed register names the same vendors. The check reads what a
visitor gets:

1. GET /subprocessors answers 200 with both groups ("Core infrastructure and services", "Used only when you enable
   a feature"), at least MIN_ROWS vendor rows, and a way to get the DPA (the signing link or legal@kortix.com).
2. The site footer on that page links /subprocessors.
3. The served /dashboard scripts carry the DPA row ("Data processing addendum (DPA)" survives minification).

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, safe on prod.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_balance_art as art
import checks_web_cm as web
from core import Fail, Skip, check

MIN_ROWS = 10
GROUPS = ("Core infrastructure and services", "Used only when you enable a feature")
DPA_ROW = "Data processing addendum (DPA)"
_ROW = re.compile(r'<th scope="row"[^>]*>([^<]+)</th>')
_FOOTER = re.compile(r'<footer class="pt-site-foot".*?</footer>', re.S)


def page_problems(html: str) -> tuple[list[str], int]:
    """(problems, vendor rows) for the served /subprocessors HTML."""
    problems = [f"missing the group {g!r}" for g in GROUPS if g not in html]
    rows = _ROW.findall(html)
    if len(rows) < MIN_ROWS:
        problems.append(f"{len(rows)} vendor rows, wanted at least {MIN_ROWS}")
    if "legal@kortix.com" not in html and "/d/" not in html:
        problems.append("no way to get the DPA: neither the signing link nor legal@kortix.com")
    foot = _FOOTER.search(html)
    if not foot or 'href="/subprocessors"' not in foot.group(0):
        problems.append("the site footer does not link /subprocessors")
    return problems, len(rows)


@check("web.subprocessors", "web", kind="correctness", cost="light")
def web_subprocessors(ctx):
    """/subprocessors lists the vendors with a way to the DPA, the footer links it, and /dashboard ships the DPA row."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("site served by this checkout: local next start (no public web on this target)")
            return _assert_site(ctx, local)
    return _assert_site(ctx, origin)


def _assert_site(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}/subprocessors")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/subprocessors -> {code}, wanted 200")
    problems, rows = page_problems(body)
    ctx.metric("subprocessor_rows", rows)
    ctx.metric("subprocessors_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if problems:
        raise Fail(f"/subprocessors: {problems[:3]}")

    code, _, body, _ = web._fetch(f"{origin}/dashboard")
    if code != 200:
        raise Fail(f"GET {origin}/dashboard -> {code}, wanted 200")
    srcs = art.scripts(body)
    js, bad = [], []
    for src in srcs:
        scode, _, sbody, _ = web._fetch(urllib.parse.urljoin(f"{origin}/dashboard", src))
        (js.append(sbody) if scode == 200 else bad.append(f"{src} -> {scode}"))
    if bad:
        raise Fail(f"/dashboard scripts that do not load: {bad[:4]}")
    has_row = DPA_ROW in "\n".join(js)
    ctx.metric("dpa_row_markers", 1 if has_row else 0)
    if not has_row:
        raise Fail(f"none of the {len(srcs)} scripts /dashboard loads carries {DPA_ROW!r} (OrganizationTab.tsx Compliance)")

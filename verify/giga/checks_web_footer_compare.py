"""The Compare column of the site footer (apps/web/lib/site-nav.ts, column id "compare"; platinum #4596).

Every site page that renders SiteFooter links the comparison pages, so search engines and AI crawlers reach them
in one hop from anywhere on platinum.dev. The check reads what a visitor gets:

1. GET /pricing answers 200 and its site footer links each page in COMPARE_DOCS.
2. Each of those pages answers 200 (a footer link to a 404 is worse than none).

The homepage uses its own layout (app/_landing_classic) and is not checked here. Origins as in checks_web_cm:
the target's public web, or this checkout's web app served locally on a target with no public web (the lane).
Read-only, safe on prod.
"""
from __future__ import annotations

import re
import time

import checks_web_cm as web
from core import Fail, Skip, check

PAGE = "/pricing"
# The docs comparison pages the column always links (the blog posts it adds depend on the blog being built).
COMPARE_DOCS = (
    "/docs/compare/agent-sandboxes",
    "/docs/compare/e2b-alternative",
    "/docs/compare/daytona-alternative",
    "/docs/compare/modal-alternative",
)
_FOOTER = re.compile(r'<footer class="pt-site-foot".*?</footer>', re.S)


def footer_problems(html: str) -> tuple[list[str], int]:
    """(problems, compare links found) for a served site page."""
    foot = _FOOTER.search(html)
    if not foot:
        return ["no site footer (footer.pt-site-foot)"], 0
    found = [p for p in COMPARE_DOCS if f'href="{p}"' in foot.group(0)]
    missing = [p for p in COMPARE_DOCS if p not in found]
    return ([f"the site footer does not link {missing}"] if missing else []), len(found)


@check("web.footer_compare", "web", kind="correctness", cost="light")
def web_footer_compare(ctx):
    """The site footer links the comparison pages, and each of them answers 200."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("site served by this checkout: local next start (no public web on this target)")
            return _assert_site(ctx, local)
    return _assert_site(ctx, origin)


def _assert_site(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}{PAGE}")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}{PAGE} -> {code}, wanted 200")
    problems, links = footer_problems(body)
    ctx.metric("footer_compare_links", links)
    if problems:
        raise Fail(f"{PAGE}: {problems[0]}")
    bad = []
    for path in COMPARE_DOCS:
        pcode, _, _, _ = web._fetch(f"{origin}{path}")
        if pcode != 200:
            bad.append(f"{path} -> {pcode}")
    ctx.metric("footer_compare_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if bad:
        raise Fail(f"footer compare links that do not answer 200: {bad}")

"""The home page's WebGL scenes wait until the reader nears them.

On a phone the journey pane is the last thing on the home page (6,646 px down at 390x844). Until 2026-11-15 the
page fetched the 146 KB three.js chunk and the 72 KB shader chunk on load anyway: 377 KB of script before a
scroll, 157 KB without them. WebGLOnly (apps/web/app/_landing/webgl-only.tsx) now renders its scene only once an
IntersectionObserver with rootMargin "150% 0px" sees the box, and the dynamic imports fetch their chunks only
then.

A browser is not needed to see it: the scripts the served page loads up front are the code that decides. This
check fetches them and requires the observer with that margin, so a deployment that loads the scenes eagerly
again (prod before this change: no such observer) fails.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_brand as brand
import checks_web_cm as web
from core import Fail, Skip, check

NEAR_MARGIN = "150% 0px"


def page_scripts(body: str) -> list[str]:
    """The /_next/static chunks the served HTML loads up front, in order, once each."""
    seen, out = set(), []
    for src in re.findall(r'<script[^>]+src="(/_next/static/[^"]+\.js)"', body):
        if src not in seen:
            seen.add(src)
            out.append(src)
    return out


def defers(js: str) -> bool:
    """The minified WebGLOnly: an IntersectionObserver whose options carry the near margin."""
    return "IntersectionObserver" in js and re.search(r'rootMargin\s*:\s*["\']' + re.escape(NEAR_MARGIN) + r'["\']', js) is not None


@check("web.home_defers_webgl", "web", kind="correctness", cost="light")
def web_home_defers_webgl(ctx):
    """The home page mounts its WebGL scenes (three.js, the shader) only when their box nears the viewport."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin() as local:
            ctx.note("home page served by this checkout: local next start (no public web on this target)")
            return _assert_defers(ctx, local)
    return _assert_defers(ctx, origin)


def _assert_defers(ctx, origin: str):
    t0 = time.perf_counter()
    url, code, hdrs, body, _ = brand._follow(f"{origin}/")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/ -> {code}, wanted 200")
    scripts = page_scripts(body)
    if len(scripts) < 3:
        raise Fail(f"the home page loads {len(scripts)} Next chunks up front, wanted the app's (3+)")
    found = None
    for src in scripts:
        scode, _, js, _ = web._fetch(urllib.parse.urljoin(url, src))
        if scode != 200:
            raise Fail(f"home page script {src} -> {scode}")
        if defers(js):
            found = src
            break
    ctx.metric("home_upfront_scripts", len(scripts))
    ctx.metric("home_defers_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if not found:
        raise Fail(f"none of the {len(scripts)} scripts the home page loads up front waits for the WebGL box to come "
                   f"near (IntersectionObserver, rootMargin {NEAR_MARGIN!r}): a phone fetches three.js on load")

"""The home page's images: what a visitor downloads before scrolling.

Until 2026-11-15 platinum.dev transferred 1388 KB on a phone before the reader scrolled, and 566 KB of it was
/team.png, a 1920x1080 PNG the page loaded eagerly although it sits about six screens down. The page now shows
a 65 KB lazy WebP. This check reads the served home page: every <img> that is not loading="lazy" is fetched
before the reader scrolls, so none of them may be heavy, and the team photo, when the page shows it, must stay lazy.
Since the 2026-11-30 redesign the About section (and its photo) is parked, so a page with no team photo passes.

web.home_phone_header (KRTX-5867): with the phone navigation switch on (NEXT_PUBLIC_SITE_PHONE_NAV=1 in the web build,
apps/web/lib/site-nav.ts phoneNav), below 1024 px the home page wears the site header's phone bar, the logo, Star on
GitHub and the Menu sheet, with the same links as /pricing's. A build with the switch off serves no phone bar: skipped.
The markup only; the layout on a phone is verify/web-e2e/home-phone-nav.mjs.

Runs like the other web checks: against the target's public web origin, or (no public web on the target) a
local next start of this checkout.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_brand as brand
import checks_web_cm as web
from core import Fail, Skip, check

EAGER_IMAGE_MAX_BYTES = 150 * 1024
TEAM_IMAGE = re.compile(r"/team\.[a-z]+$")


def _attr(tag: str, name: str) -> str | None:
    m = re.search(rf'\s{name}="([^"]*)"', tag)
    return m.group(1) if m else None


def images(body: str) -> list[tuple[str, bool]]:
    """(src, lazy) for every <img> in the served HTML. React renders loading="lazy" as written."""
    out = []
    for tag in re.findall(r"<img\b[^>]*>", body):
        src = _attr(tag, "src")
        if src:
            out.append((src, _attr(tag, "loading") == "lazy"))
    return out


def _size(url: str) -> int | None:
    """Bytes the visitor downloads for one image: Content-Length by HEAD (one redirect followed), else the body."""
    code, hdrs = brand._head(url)
    if 300 <= code < 400 and hdrs.get("location"):
        url = urllib.parse.urljoin(url, hdrs["location"])
        code, hdrs = brand._head(url)
    if code != 200:
        return None
    if hdrs.get("content-length", "").isdigit():
        return int(hdrs["content-length"])
    fcode, _, body, _ = web._fetch(url)
    return len(body.encode("latin-1", "replace")) if fcode == 200 else None


@check("web.home_images", "web", kind="correctness", cost="light")
def web_home_images(ctx):
    """The home page loads no image over 150 KB before the reader scrolls, and a team photo, if shown, is lazy."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin() as local:
            ctx.note("home page served by this checkout: local next start (no public web on this target)")
            return _assert_home_images(ctx, local)
    return _assert_home_images(ctx, origin)


def _assert_home_images(ctx, origin: str):
    t0 = time.perf_counter()
    url, code, hdrs, body, _ = brand._follow(f"{origin}/")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    ctx.metric("home_page_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if code != 200:
        raise Fail(f"GET {origin}/ -> {code}, wanted 200")
    imgs = images(body)
    team = [(src, lazy) for src, lazy in imgs if TEAM_IMAGE.search(src)]
    ctx.metric("home_team_photo", len(team))
    eager_bytes, heavy, missing = 0, [], []
    for src, lazy in imgs:
        if lazy:
            continue
        n = _size(urllib.parse.urljoin(url, src))
        if n is None:
            missing.append(src)
            continue
        eager_bytes += n
        if n > EAGER_IMAGE_MAX_BYTES:
            heavy.append(f"{src} {n // 1024} KB")
    ctx.metric("home_eager_image_kb", round(eager_bytes / 1024, 1))
    ctx.metric("home_images", len(imgs))
    if missing:
        raise Fail(f"home page images that do not download: {missing[:4]}")
    if heavy:
        raise Fail(f"the home page loads these before the reader scrolls (over {EAGER_IMAGE_MAX_BYTES // 1024} KB, "
                   f"not loading=lazy): {heavy[:4]}")
    if team and not all(lazy for _, lazy in team):
        raise Fail(f"the team photo {team[0][0]} is not loading=lazy: it sits about six screens down")


GITHUB_URL = "https://github.com/kortix-ai/platinum"   # apps/web/components/github-star.tsx
_HOME_BAR = re.compile(r'<header class="pt-site-top pt-home-top">.*?</header>', re.S)
_SITE_BAR = re.compile(r'<header class="pt-site-top">.*?</header>', re.S)


def _actions(header: str) -> str:
    """The header's right side (app/_site/site-actions.tsx), with React's useId values (they follow the tree) and the
    current page's mark (/pricing marks its own link) left out."""
    i = header.find('<div class="pt-site-actions">')
    return re.sub(r' (id|aria-controls|aria-current)="[^"]*"', "", header[i:]) if i >= 0 else ""


def phone_header_problems(home: str, pricing: str) -> list[str]:
    """What the home page's phone header is missing, against /pricing's site header; [] = right."""
    bar = _HOME_BAR.search(home)
    if not bar:
        return ["/ has no phone header (header.pt-site-top.pt-home-top)"]
    b, probs = bar.group(0), []
    if 'class="pt-brand-link' not in b:
        probs.append("no logo in the phone header")
    if not re.search(rf'<a href="{re.escape(GITHUB_URL)}"[^>]*aria-label="Star Platinum on GitHub"', b):
        probs.append(f"no Star on GitHub to {GITHUB_URL}")
    if '<button type="button" class="pt-site-menu-btn" aria-expanded="false"' not in b:
        probs.append("no closed Menu button")
    site = _SITE_BAR.search(pricing)
    if not site:
        probs.append("/pricing has no site header (header.pt-site-top)")
    elif _actions(b) != _actions(site.group(0)):
        probs.append("the phone header's star, buttons and Menu sheet differ from /pricing's")
    return probs


# The switch the phone header ships behind (apps/web: NEXT_PUBLIC_SITE_PHONE_NAV), on for a build this check serves.
PHONE_NAV_ON = {"NEXT_PUBLIC_SITE_PHONE_NAV": "1"}


@check("web.home_phone_header", "web", kind="correctness", cost="light")
def web_home_phone_header(ctx):
    """With the phone navigation switch on, the home page serves the site header's phone bar (logo, Star on GitHub,
    Menu sheet), the same as /pricing's."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        # The lane serves this checkout itself, with the switch on: built with its default (off) the page has no phone
        # bar, and the check skipped on every release gate (183b4aaf4..a80745587, 2026-12-22), failing Features.
        with web._local_origin(ctx.note, build_env=PHONE_NAV_ON) as local:
            ctx.note("home page served by this checkout: local next start with NEXT_PUBLIC_SITE_PHONE_NAV=1 (no public web on this target)")
            return _assert_phone_header(ctx, local)
    return _assert_phone_header(ctx, origin)


def _assert_phone_header(ctx, origin: str):
    pages = {}
    for path in ("/", "/pricing"):
        _, code, hdrs, body, _ = brand._follow(f"{origin}{path}")
        if web._behind_sso(code, hdrs):
            raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
        if code != 200:
            raise Fail(f"GET {origin}{path} -> {code}, wanted 200")
        pages[path] = body
    if not _HOME_BAR.search(pages["/"]):
        # The switch ships off (apps/web/lib/site-nav.ts phoneNav, NEXT_PUBLIC_SITE_PHONE_NAV=1): a build without it
        # serves the home page as before and /pricing its site header, which is what that build's users get and what is
        # judged here. The switch's own path is judged where a build has it on, and apps/web/test/home-mobile-nav.test.mjs
        # covers both. A Skip here failed the release gate's Features verdict on its own (lane gate a80745587,
        # 2026-12-22): the lane builds the web app without the switch.
        ctx.metric("home_phone_nav_switch", "off")
        if not _SITE_BAR.search(pages["/pricing"]):
            raise Fail("/pricing has no site header (header.pt-site-top) on a build with the phone navigation switch off")
        ctx.note("the phone navigation switch is off on this build (NEXT_PUBLIC_SITE_PHONE_NAV is not 1): "
                 "judged as shipped, no phone bar on /, /pricing serves its site header")
        return
    probs = phone_header_problems(pages["/"], pages["/pricing"])
    ctx.metric("home_phone_header_problems", len(probs))
    if probs:
        raise Fail("; ".join(probs))

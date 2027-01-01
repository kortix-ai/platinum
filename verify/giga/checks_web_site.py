"""platinum.dev's shared site chrome, changelog and share images (#3725, apps/web/app/_site, app/changelog, app/og).

What a visitor meets, read the way a browser or a link unfurler fetches it:
- /changelog answers 200 with its week rows and entries, and every entry title that links into the site lands on a
  page that answers 200 and, for a #anchor, carries that heading id;
- the public pages wear the one site header (sign-in link) and the one footer (its Products, Resources, Company and
  Legal columns, with the changelog and privacy links);
- the share images: /og and the five /og/<product> covers are 1200x630 PNGs, an unknown product is a 404,
  /changelog's og:image names /og, and the image every page above names is a 1200x630 PNG;
- the landing states its boot time as "under a second" or the measured "0.6 s", and never the old "400 ms" claim.
Origins as in checks_web_cm: the target's web, or this checkout's web app served locally on a target with no public
web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import re
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

import checks_web_cm as web
from core import Fail, Skip, check

# The pages that wear SiteShell (app/_site/site-chrome.tsx). /blog joins them when it answers 200: it is a 404
# until a post is published (lib/blog-source.ts hasPosts).
CHROME_PAGES = ("/changelog", "/contact", "/design-system", "/privacy", "/terms")
FOOT_COLUMNS = (("products", "Products"), ("resources", "Resources"), ("company", "Company"), ("legal", "Legal"))
FOOT_LINKS = ('href="/changelog"', 'href="/privacy"', 'href="/terms"', 'href="/design-system"')
HEADER_MUST = ('<header class="pt-site-top"', 'href="/dashboard#login"', 'href="/dashboard#signup"')
OG_PRODUCTS = ("sandboxes", "volumes", "runners", "inference", "browsers")   # lib/og-copy.ts, brand order
OG_SIZE = (1200, 630)
CHANGES_MIN = 10   # lib/changelog.ts held 22 entries at #3725
API_PATHS = ("/status", "/v1/")   # served by the API through the site's proxy (lib/api-proxy.ts), not by the web app

_ITEM = re.compile(r'<li class="pt-cl-item"')
_WEEK = re.compile(r'<section id="week-\d{4}-\d{2}-\d{2}" class="pt-cl-week"')
_TITLE_LINK = re.compile(r'<a href="([^"]+)" class="pt-cl-title"')
_OG_IMAGE = re.compile(r'<meta property="og:image" content="([^"]+)"')
_FOOTER = re.compile(r'<footer class="pt-site-foot".*?</footer>', re.S)
_OLD_BOOT = re.compile(r'(?<![\w-])400 ?ms(?![\w-])')   # the copy's claim, not a class like "text-green-400 ms-auto"


def changelog_problems(body: str) -> list[str]:
    """What /changelog is missing; [] = right."""
    # the heading's key word sits in <strong> (the landing's head style), so its words are read with tags removed
    text = re.sub(r"<[^>]+>", "", body)
    probs = [f"missing {m!r}" for m in ("<title>Changelog", "What shipped.") if m not in (body if m.startswith("<") else text)]
    if not _WEEK.search(body):
        probs.append("no week row (section#week-YYYY-MM-DD)")
    n = len(_ITEM.findall(body))
    if n < CHANGES_MIN:
        probs.append(f"{n} entries, wanted at least {CHANGES_MIN}")
    return probs


def entry_links(body: str) -> list[str]:
    """The in-site hrefs the entry titles link to, API-served paths left out, each once in page order."""
    out = []
    for href in _TITLE_LINK.findall(body):
        href = href.replace("&amp;", "&")
        if href.startswith("/") and not href.startswith(API_PATHS) and href not in out:
            out.append(href)
    return out


def chrome_problems(body: str) -> list[str]:
    """What a SiteShell page's header and footer are missing; [] = right."""
    probs = [f"header missing {m!r}" for m in HEADER_MUST if m not in body]
    foot = _FOOTER.search(body)
    if not foot:
        return probs + ["no site footer (footer.pt-site-foot)"]
    f = foot.group(0)
    probs += [f"footer missing the {label} column" for cid, label in FOOT_COLUMNS
              if not re.search(rf'<p id="pt-foot-{cid}" class="pt-site-foot-h">{label}</p>', f)]
    probs += [f"footer missing {m}" for m in FOOT_LINKS if m not in f]
    return probs


def png_size(data: bytes) -> tuple[int, int] | None:
    """(width, height) from a PNG's IHDR, or None when the bytes are not a PNG."""
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", data[16:24])


def _get_bytes(url: str, timeout=60) -> tuple[int, dict, bytes]:
    """GET as raw bytes, following one redirect that stays on platinum.dev (prod's apex answers 307 to www)."""
    for _ in range(2):
        req = urllib.request.Request(url, headers={"User-Agent": web.UA})
        try:
            r = web._OPENER.open(req, timeout=timeout)
            code, hdrs, body = r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
        except urllib.error.HTTPError as e:
            code, hdrs, body = e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, e.read() or b""
        nxt = urllib.parse.urljoin(url, hdrs.get("location", ""))
        host = urllib.parse.urlsplit(nxt).hostname or ""
        if 300 <= code < 400 and (host == "platinum.dev" or host.endswith(".platinum.dev")):
            url = nxt
            continue
        break
    return code, hdrs, body


def _page(origin: str, path: str):
    code, hdrs, body, _ = web._fetch(f"{origin}{path}")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    return code, body


@check("web.site_chrome", "web", kind="correctness", cost="light")
def web_site_chrome(ctx):
    """/changelog answers with its entries and every in-site entry link lands; the public pages wear the shared
    header and footer; /og and /og/<product> are 1200x630 PNGs named by og:image; the landing says under a second (or 0.6 s), never 400 ms."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("site pages served by this checkout: local next start (no public web on this target)")
            return assert_site(ctx, local)
    return assert_site(ctx, origin)


def assert_site(ctx, origin: str):
    t0 = time.perf_counter()

    # The changelog and where its entries lead.
    code, body = _page(origin, "/changelog")
    if code != 200:
        raise Fail(f"GET {origin}/changelog -> {code}, wanted 200")
    probs = changelog_problems(body)
    if probs:
        raise Fail(f"/changelog: {'; '.join(probs)}")
    ctx.metric("changelog_entries", len(_ITEM.findall(body)))
    links = entry_links(body)
    pages: dict[str, tuple[int, str]] = {}
    broken = []
    for href in links:
        path, _, anchor = href.partition("#")
        if path not in pages:
            pages[path] = _page(origin, path)
        lcode, lbody = pages[path]
        if lcode != 200:
            broken.append(f"{href} -> {lcode}")
        elif anchor and f'id="{anchor}"' not in lbody:
            broken.append(f"{href}: no heading id={anchor!r} on {path}")
    ctx.metric("changelog_links_checked", len(links))
    if not links:
        raise Fail("/changelog links no entry to a page on the site")
    if broken:
        raise Fail(f"/changelog entry links do not land: {broken[:4]}")

    # One header and one footer on every SiteShell page.
    chrome = list(CHROME_PAGES)
    if _page(origin, "/blog")[0] == 200:
        chrome.append("/blog")
    bad = []
    shares: dict[str, str] = {}   # page -> the path its og:image names
    for path in chrome:
        pcode, pbody = (code, body) if path == "/changelog" else _page(origin, path)
        if pcode != 200:
            bad.append(f"{path} -> {pcode}")
            continue
        bad += [f"{path}: {p}" for p in chrome_problems(pbody)]
        og = _OG_IMAGE.search(pbody)
        if not og:
            bad.append(f"{path}: no og:image")
        else:
            shares[path] = urllib.parse.urlsplit(og.group(1)).path
    ctx.metric("site_chrome_pages", len(chrome))
    if bad:
        raise Fail(f"site header/footer: {bad[:5]}")
    if shares.get("/changelog") != "/og":
        raise Fail(f"/changelog's og:image is {shares.get('/changelog')}, wanted the site's master /og")

    # The share images: the master, the five product covers, and whatever image each page above names
    # (/blog names its own /blog-og card).
    imgs = []
    for path in dict.fromkeys(["/og"] + [f"/og/{p}" for p in OG_PRODUCTS] + list(shares.values())):
        icode, ihdrs, data = _get_bytes(f"{origin}{path}")
        size = png_size(data)
        if icode != 200 or "image/png" not in ihdrs.get("content-type", "") or size != OG_SIZE:
            imgs.append(f"{path} -> {icode} {ihdrs.get('content-type', '')} {size}")
    if imgs:
        raise Fail(f"share images are not 1200x630 PNGs: {imgs}")
    ctx.metric("og_images_checked", len(dict.fromkeys(["/og"] + [f"/og/{p}" for p in OG_PRODUCTS] + list(shares.values()))))
    ncode, _, _ = _get_bytes(f"{origin}/og/no-such-product")
    if ncode != 404:
        raise Fail(f"GET /og/no-such-product -> {ncode}, wanted 404")

    # The landing's boot claim: the measured 0.6 s (p50, production), or the approved wording "under a second"
    # (apps/web/BRAND.md; #4571 of 2026-12-14 replaced every "Running in 0.6 s" with "Running in under a second", and
    # the f002ccb93 release proof failed here on the old pin). Never the old "400 ms".
    hcode, home = _page(origin, "/")
    if hcode != 200:
        raise Fail(f"GET {origin}/ -> {hcode}, wanted 200")
    if "0.6 s" not in home and "under a second" not in home:
        raise Fail("the landing states no boot time: neither 'under a second' nor '0.6 s'")
    ctx.metric("landing_boot_wording", "under a second" if "under a second" in home else "0.6 s")
    old = _OLD_BOOT.findall(home)
    if old:
        raise Fail(f"the landing still says {old[0]!r}: the claim is 0.6 s (p50, production)")
    ctx.metric("site_chrome_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))

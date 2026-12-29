"""The home page fetches three.js only after it is up, never in the scripts it loads up front.

Until 2026-11-15 the page fetched the 146 KB three.js chunk and the 72 KB shader chunk on load: 377 KB of script
before a scroll, 157 KB without them. Then the WebGL scenes sat far down the page, so they waited for an
IntersectionObserver. Since the 2026-11-30 redesign the WebGL scene is the hero, on screen at load, so waiting for
it to come near means nothing. What still matters is that three.js is not in the page's first scripts: the hero
(cube-field-mount.tsx) is a client-only dynamic import, and cube-field.tsx imports three inside its effect, so the
page renders and responds before three.js downloads.

A browser is not needed to see it: this check fetches every script the served page loads up front and refuses any
that carries three.js's renderer (WebGLRenderer). A deployment that bundles three.js into the first load fails.
"""
from __future__ import annotations

import re
import time
import urllib.parse

import checks_web_brand as brand
import checks_web_cm as web
from core import Fail, Skip, check

# A string only three.js's renderer carries, kept by every minifier (it is a class name in the error text too).
THREE_MARK = "WebGLRenderer"


def page_scripts(body: str) -> list[str]:
    """The /_next/static chunks the served HTML loads up front, in order, once each."""
    seen, out = set(), []
    for src in re.findall(r'<script[^>]+src="(/_next/static/[^"]+\.js)"', body):
        if src not in seen:
            seen.add(src)
            out.append(src)
    return out


def carries_three(js: str) -> bool:
    """The chunk holds three.js (its renderer)."""
    return THREE_MARK in js


@check("web.home_defers_webgl", "web", kind="correctness", cost="light")
def web_home_defers_webgl(ctx):
    """The home page keeps three.js out of the scripts it loads up front: the hero fetches it after the page is up."""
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
    eager = []
    for src in scripts:
        scode, _, js, _ = web._fetch(urllib.parse.urljoin(url, src))
        if scode != 200:
            raise Fail(f"home page script {src} -> {scode}")
        if carries_three(js):
            eager.append(src)
    ctx.metric("home_upfront_scripts", len(scripts))
    ctx.metric("home_upfront_three_chunks", len(eager))
    ctx.metric("home_defers_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if eager:
        raise Fail(f"three.js ({THREE_MARK}) is in the scripts the home page loads up front: {eager[:3]}; "
                   f"a phone fetches it before the page is up")


# The product pictures (apps/web/app/_landing_classic/product-art.tsx), one per product. The canvases are drawn in the
# browser; what the server sends is each picture's place and the sentence that stands for it.
PICTURES = ("sandboxes", "volumes", "browsers", "runners", "ai-gateway")
_PICTURE = re.compile(r'<div\b[^>]*\bclass="art"[^>]*>')


def picture_problems(body: str) -> list[str]:
    """What is wrong with the home page's product pictures; [] = every one is there, once, with a text for a reader
    who cannot see it."""
    got = {}
    for tag in _PICTURE.findall(body):
        attrs = dict(re.findall(r'([\w-]+)="([^"]*)"', tag))
        got.setdefault(attrs.get("data-art", ""), []).append(attrs)
    probs = [f"{len(got.get(p, []))} pictures for {p}, wanted 1" for p in PICTURES if len(got.get(p, [])) != 1]
    probs += [f"the {p} picture has no text (role=img with an aria-label)" for p in PICTURES for a in got.get(p, [])
              if a.get("role") != "img" or not a.get("aria-label")]
    return probs


@check("web.home_pictures", "web", kind="correctness", cost="light")
def web_home_pictures(ctx):
    """The home page serves one moving picture for each of the five products, each with a text that stands for it."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin() as local:
            ctx.note("home page served by this checkout: local next start (no public web on this target)")
            return _assert_pictures(ctx, local)
    return _assert_pictures(ctx, origin)


def _assert_pictures(ctx, origin: str):
    _, code, hdrs, body, _ = brand._follow(f"{origin}/")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/ -> {code}, wanted 200")
    probs = picture_problems(body)
    ctx.metric("home_pictures", len(_PICTURE.findall(body)))
    if probs:
        raise Fail("; ".join(probs))

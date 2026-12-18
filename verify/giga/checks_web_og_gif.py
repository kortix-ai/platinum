"""The animated share image (PR #3888, 2026-12-01).

platinum.dev's master share image becomes /og.gif: the flat Platinum square drawn in grainy light, looping, beside
the lockup and the headline. og:image lists the GIF first and the /og PNG second (X keeps the PNG: it shows only a
GIF's first frame). Before it, og:image named /og alone and /og.gif answered 404.

The check reads what a link unfurler reads: the home page's og:image tags in order, then /og.gif itself, which must be
a looping 1200x630 GIF89a under the 5 MB that X and LinkedIn accept, served as image/gif.
Runs like the other web checks: against the target's public web origin, or a local next start of this checkout.
"""
from __future__ import annotations

import re
import struct
import time
import urllib.error
import urllib.request

import checks_web_cm as web
from core import Fail, Skip, check

MAX_BYTES = 5_000_000
OG_IMAGE = re.compile(r'<meta[^>]+property="og:image"[^>]+content="([^"]+)"|<meta[^>]+content="([^"]+)"[^>]+property="og:image"')


def og_images(html: str) -> list[str]:
    """The og:image URLs in document order, without their origin."""
    return [re.sub(r'^https?://[^/]+', '', a or b) for a, b in OG_IMAGE.findall(html)]


def gif_problems(code: int, ctype: str, data: bytes) -> list[str]:
    """What is wrong with the served /og.gif; [] = right."""
    if code != 200:
        return [f"/og.gif -> {code}, wanted 200"]
    probs = []
    if not ctype.startswith("image/gif"):
        probs.append(f"/og.gif is served as {ctype!r}, wanted image/gif")
    if data[:6] != b"GIF89a":
        return probs + ["/og.gif is not a GIF89a"]
    size = struct.unpack("<HH", data[6:10])
    if size != (1200, 630):
        probs.append(f"/og.gif is {size[0]}x{size[1]}, wanted 1200x630")
    if b"NETSCAPE2.0" not in data:
        probs.append("/og.gif does not loop")
    if len(data) >= MAX_BYTES:
        probs.append(f"/og.gif is {len(data)} bytes, over the 5 MB X and LinkedIn accept")
    return probs


def head_problems(images: list[str]) -> list[str]:
    if images[:2] != ["/og.gif", "/og"]:
        return [f"og:image is {images[:3]}, wanted ['/og.gif', '/og'] first"]
    return []


def _get_bytes(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": web.UA})
    try:
        r = web._OPENER.open(req, timeout=30)
        return r.status, r.headers.get("content-type", ""), r.read()
    except urllib.error.HTTPError as e:
        return e.code, (e.headers or {}).get("content-type", ""), e.read() or b""


@check("web.og_gif", "web", kind="correctness", cost="light")
def web_og_gif(ctx):
    """The home page shares /og.gif first and /og second, and /og.gif is a looping 1200x630 GIF under 5 MB."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("share image served by this checkout: local next start (no public web on this target)")
            return assert_og_gif(ctx, local)
    return assert_og_gif(ctx, origin)


def assert_og_gif(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, html, _ = web._fetch(f"{origin}/")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    probs = [f"/ -> {code}, wanted 200"] if code != 200 else head_problems(og_images(html))
    gcode, ctype, data = _get_bytes(f"{origin}/og.gif")
    probs += gif_problems(gcode, ctype, data)
    ctx.metric("og_gif_bytes", len(data) if gcode == 200 else 0)
    ctx.metric("og_gif_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if probs:
        raise Fail("; ".join(probs))

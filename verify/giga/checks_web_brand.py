"""platinum.dev/design-system: the brand and design system page (apps/web/app/design-system), and /brand, which
redirects to it (the logo page from 2026-10-21, linked from outside).

What a visitor relies on, checked the way a browser meets it: the page answers with every section; every file it
offers under /brand/ downloads with the right content type; every colour value it states is the value the site's
own stylesheet applies (the cascade of the CSS the page links, not the source); and /brand lands on the page.
Origins as in checks_web_cm: the target's web, or this checkout's web app served locally on a target with no
public web (the lane). Read-only, anonymous, safe on prod.
"""
from __future__ import annotations

import re
import time
import urllib.error
import urllib.parse
import urllib.request

import checks_web_cm as web
from core import Fail, Skip, check

SECTIONS = ("logo", "construction", "misuse", "wallpapers", "color", "type", "surfaces", "components", "three-d", "voice")
RENDERS_MIN = 8   # one 3D render per line of the journey (7) and the sign-in launch tower
VOXEL_FILES_MIN = 26   # the 13 voxel pieces, one SVG for dark grounds and one for light
MUST = (
    "<title>Brand and design system",       # layout.tsx appends the site suffix
    "Brand and design system.",
    'href="/brand/platinum-brand-assets.zip"',
)
TYPES = {".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".zip": "application/zip"}
MIN_ROWS = 14   # --pt-50 ... --pt-950, machined, accent

_REF = re.compile(r'(?:href|src)="(/brand/[^"#?]+)"|url\((?:&quot;|["\'])?(/brand/[^"\')&]+)')
_ROW = re.compile(r'data-token="(--[a-z0-9-]+)"')
_CELL = re.compile(r'data-theme="(dark|light)"[^>]*>.*?(#[0-9a-fA-F]{3,8})<', re.S)


def page_problems(body: str) -> list[str]:
    """What /design-system is missing; [] = right."""
    probs = [f"missing {m!r}" for m in MUST if m not in body]
    probs += [f"missing section #{s}" for s in SECTIONS if f'id="{s}"' not in body]
    return probs


def asset_refs(body: str) -> list[str]:
    """Every /brand/... file the page links, previews and wallpapers included."""
    return sorted({a or b for a, b in _REF.findall(body)})


def stated_colors(body: str) -> dict[str, dict[str, str]]:
    """{token: {"dark": hex, "light": hex}} from the page's colour tables (rows carry data-token, cells data-theme)."""
    out: dict[str, dict[str, str]] = {}
    starts = [(m.start(), m.group(1)) for m in _ROW.finditer(body)] + [(len(body), "")]
    for (at, tok), (nxt, _) in zip(starts, starts[1:]):
        for theme, hexv in _CELL.findall(body[at:nxt]):
            out.setdefault(tok, {})[theme] = _norm(hexv)
    return out


def _norm(v: str) -> str:
    v = v.strip().lower()
    if re.fullmatch(r"#[0-9a-f]{3}", v):
        v = "#" + "".join(ch * 2 for ch in v[1:])
    return v


def _selector(s: str) -> str:
    return re.sub(r"[\s'\"]", "", s).lower()


DARK, LIGHT = _selector(".landing-root"), _selector("[data-pt-theme='light'] .landing-root")


def css_tokens(sheets: list[str]) -> tuple[dict[str, str], dict[str, str]]:
    """The custom properties the browser ends up with on .landing-root (dark) and under data-pt-theme=light,
    from the served sheets in document order: top-level rules only, a later declaration wins, light starts from
    dark. Works on minified CSS (quotes dropped from attribute selectors, no whitespace)."""
    dark: dict[str, str] = {}
    light_only: dict[str, str] = {}
    for css in sheets:
        src = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
        depth, start, i = 0, 0, 0
        while i < len(src):
            ch = src[i]
            if ch == "{":
                if depth == 0:
                    sel = _selector(src[start:i])
                    d, j = 0, i
                    while j < len(src):
                        if src[j] == "{":
                            d += 1
                        elif src[j] == "}":
                            d -= 1
                            if d == 0:
                                break
                        j += 1
                    body = src[i + 1:j]
                    target = dark if sel == DARK else light_only if sel == LIGHT else None
                    if target is not None:
                        for k, v in re.findall(r"(--[a-z0-9-]+)\s*:\s*([^;}]+)", body, flags=re.I):
                            target[k] = v.strip()
                    i, start = j + 1, j + 1
                    continue
                depth += 1
            elif ch == "}":
                depth = max(0, depth - 1)
                start = i + 1
            elif ch == ";" and depth == 0:   # a top-level @import/@charset statement
                start = i + 1
            i += 1
    return dark, {**dark, **light_only}


def color_mismatches(stated: dict[str, dict[str, str]], dark: dict[str, str], light: dict[str, str]) -> list[str]:
    bad = []
    for tok, themes in sorted(stated.items()):
        for theme, hexv in themes.items():
            real = (dark if theme == "dark" else light).get(tok)
            if real is None or _norm(real) != hexv:
                bad.append(f"{tok} {theme}: page says {hexv}, the CSS applies {real}")
    return bad


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _head(url: str, timeout=30) -> tuple[int, dict]:
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": web.UA})
    try:
        r = urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout)
        return r.status, {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in (e.headers or {}).items()}


def _same_site(url: str) -> bool:
    host = urllib.parse.urlsplit(url).hostname or ""
    return host in ("platinum.dev", "127.0.0.1", "localhost") or host.endswith(".platinum.dev")


def _follow(url: str, hops=4):
    """GET with redirects followed while they stay on the site; returns (final url, code, headers, body, chain)."""
    chain = []
    for _ in range(hops):
        code, hdrs, body, _ = web._get(url)
        chain.append(code)
        loc = hdrs.get("location", "")
        if 300 <= code < 400 and loc:
            nxt = urllib.parse.urljoin(url, loc)
            if not _same_site(nxt):
                return nxt, code, hdrs, body, chain
            url = nxt
            continue
        return url, code, hdrs, body, chain
    return url, code, hdrs, body, chain


@check("web.design_system", "web", kind="correctness", cost="light")
def web_design_system(ctx):
    """/design-system answers 200 with every section; every file it offers downloads with its content type;
    every colour it states is what the served CSS applies; /brand and /designsystem land on it."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("design system page served by this checkout: local next start (no public web on this target)")
            return _assert_design_system(ctx, local)
    return _assert_design_system(ctx, origin)


def _assert_design_system(ctx, origin: str):
    t0 = time.perf_counter()
    url, code, hdrs, body, _ = _follow(f"{origin}/design-system")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    ctx.metric("design_system_page_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if code != 200:
        raise Fail(f"GET {origin}/design-system -> {code}, wanted 200")
    probs = page_problems(body)
    if probs:
        raise Fail(f"/design-system: {'; '.join(probs)}")

    # Colours: the tables against the cascade of the stylesheets this very page links.
    hrefs = re.findall(r'<link rel="stylesheet" href="([^"]+)"', body)
    sheets = []
    for href in hrefs:
        scode, shdrs, sbody, _ = web._fetch(urllib.parse.urljoin(url, href))
        if scode != 200 or "css" not in shdrs.get("content-type", ""):
            raise Fail(f"/design-system stylesheet {href} -> {scode} {shdrs.get('content-type', '')}")
        sheets.append(sbody)
    stated = stated_colors(body)
    if len(stated) < MIN_ROWS:
        raise Fail(f"/design-system states {len(stated)} colour tokens, wanted at least {MIN_ROWS}")
    dark, light = css_tokens(sheets)
    bad = color_mismatches(stated, dark, light)
    ctx.metric("design_system_colors_checked", sum(len(v) for v in stated.values()))
    if bad:
        raise Fail(f"/design-system colours disagree with the served CSS: {bad[:4]}")

    # Files: every /brand/ file the page offers, by HEAD (the wallpapers are megabytes).
    refs = asset_refs(body)
    if len(refs) < 20:
        raise Fail(f"/design-system links {len(refs)} brand files, wanted the logos, kit and wallpapers (20+)")
    broken = []
    for ref in refs:
        ext = ref[ref.rfind("."):].lower()
        fcode, fhdrs = _head(urllib.parse.urljoin(url, ref))
        if 300 <= fcode < 400:   # prod's apex answers 307 to www for every path
            fcode, fhdrs = _head(urllib.parse.urljoin(url, fhdrs.get("location", "")))
        if fcode != 200 or TYPES.get(ext, "?") not in fhdrs.get("content-type", ""):
            broken.append(f"{ref} -> {fcode} {fhdrs.get('content-type', '')}".strip())
    ctx.metric("design_system_files_checked", len(refs))
    if broken:
        raise Fail(f"/design-system files do not download: {broken[:4]}")

    # 3D: the renders (each downloaded above with the rest) and the live viewer, which stays off until asked.
    renders = [r for r in refs if r.startswith("/brand/3d/") and "/preview/" not in r]
    ctx.metric("design_system_3d_renders", len(renders))
    if len(renders) < RENDERS_MIN:
        raise Fail(f"/design-system offers {len(renders)} 3D renders, wanted the journey's seven lines and the launch tower ({RENDERS_MIN})")
    voxels = [r for r in refs if r.startswith("/brand/voxel/") and r.endswith(".svg")]
    ctx.metric("design_system_voxel_files", len(voxels))
    if len(voxels) < VOXEL_FILES_MIN:
        raise Fail(f"/design-system offers {len(voxels)} voxel SVGs, wanted each of the 13 pieces for dark and light grounds ({VOXEL_FILES_MIN})")
    if "Turn on 3D" not in body:
        raise Fail("/design-system has no live 3D viewer (no Turn on 3D button)")

    # Old links: /brand (and the unhyphenated spelling) land on the page.
    for old in ("/brand", "/designsystem"):
        final, fcode, _, _, chain = _follow(f"{origin}{old}")
        if fcode != 200 or urllib.parse.urlsplit(final).path != "/design-system" or not any(c in (301, 308) for c in chain):
            raise Fail(f"GET {old} -> {chain} ending at {final}, wanted a permanent redirect to /design-system")

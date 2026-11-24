"""The dashboard's Inference tab: every model shows its maker's logo, a private model the Internal badge
(apps/web/components/model-logo.tsx, lib/model-makers.ts).

What a signed-in user sees, checked without a browser:
- the maker table the web serves at /model-logos/makers.json (the same file the dashboard imports) answers;
- every logo it names downloads from the web's own origin as an SVG that loads nothing from elsewhere;
- every model the target lists for the run's org (GET /v1/inference/models, owned_by platinum) resolves to its
  maker the way lib/model-makers.ts does: the name first, then the id;
- the dashboard's own scripts draw from /model-logos/ and carry the Internal badge.
A model whose maker the table does not know shows a monogram: counted, not failed (a new maker is not a broken
page). Origins as in checks_web_cm: the target's web, or this checkout's web app served locally where the target
has no public web (the lane), or where meta.web is "local". Read-only; safe on prod.
"""
from __future__ import annotations

import json
import re
import time
import urllib.parse

import checks_web_brand as brand
import checks_web_cm as web
from core import Fail, Skip, check

TABLE = "/model-logos/makers.json"
# Fixed points of the table, whatever this org lists: the public model, a compatibility id named for another
# maker's model, and Kortix Hula (the animated mark, no file).
ANCHORS = (
    ({"id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash"}, "deepseek"),
    ({"id": "glm-5.3-flash", "name": "GLM 5.3 Flash"}, "zai"),
    ({"id": "qwen3.8-27b", "name": "DeepSeek V4.1 Flash (voice fast lane)"}, "deepseek"),
    ({"id": "hula", "name": "Kortix Hula"}, "kortix"),
)
SVG_NS = "http://www.w3.org/2000/svg"
_URL = re.compile(r"https?://[^\"'\s)]+")
_UNSAFE = re.compile(r"<script|<image|<foreignObject|xlink:href|\shref=", re.I)


def _slug(s: str) -> str:
    return re.sub(r"\s+", "-", s.strip().lower())


def maker_of(makers: list[dict], model: dict) -> dict | None:
    """lib/model-makers.ts modelMaker(): the first maker whose prefix starts the slugged name, else the id."""
    for field in ("name", "id"):
        v = model.get(field)
        if not isinstance(v, str) or not v.strip():
            continue
        s = _slug(v)
        for m in makers:
            if any(s.startswith(p) for p in m.get("prefixes") or []):
                return m
    return None


def table_problems(doc) -> list[str]:
    """What is wrong with a served makers.json; [] = usable."""
    makers = doc.get("makers") if isinstance(doc, dict) else None
    if not isinstance(makers, list) or not makers:
        return ["no makers list"]
    probs = []
    for m in makers:
        if not isinstance(m, dict) or not m.get("key") or not m.get("label") or not m.get("prefixes"):
            probs.append(f"incomplete maker {m!r}"[:120])
        elif m.get("logo") and not re.fullmatch(r"[a-z0-9-]+\.svg", m["logo"]):
            probs.append(f"{m['key']}: logo {m['logo']!r} is not a file in /model-logos/")
    for model, want in ANCHORS:
        got = maker_of([m for m in makers if isinstance(m, dict)], model)
        if (got or {}).get("key") != want:
            probs.append(f"{model['id']} ({model['name']}) -> {(got or {}).get('key')}, wanted {want}")
    kortix = next((m for m in makers if isinstance(m, dict) and m.get("key") == "kortix"), {})
    if not kortix.get("animated"):
        probs.append("kortix is not the animated mark")
    return probs


def svg_problems(name: str, code: int, hdrs: dict, body: str) -> list[str]:
    if code != 200:
        return [f"{name} -> {code}"]
    probs = []
    if "image/svg+xml" not in hdrs.get("content-type", ""):
        probs.append(f"{name} content-type {hdrs.get('content-type', '')!r}")
    if not re.match(r"\s*<svg[\s>]", body):
        probs.append(f"{name} is not an SVG")
    ext = [u for u in _URL.findall(body) if u != SVG_NS]
    if ext or _UNSAFE.search(body):
        probs.append(f"{name} loads from elsewhere: {ext[:2] or _UNSAFE.search(body).group(0)}")
    return probs


def draws_logos(js: str) -> bool:
    """A dashboard chunk that renders model logos: the logo directory, the Internal badge and the maker table."""
    return "/model-logos/" in js and "Internal" in js and "deepseek.svg" in js


def listed_models(ctx) -> list[dict] | None:
    """The org's named models (owned_by platinum), or None when this target's API does not list them."""
    try:
        code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False)
    except Exception as e:   # the lane's web is local; its API may still be unreachable from a dev run
        ctx.note(f"GET /v1/inference/models failed: {type(e).__name__}: {str(e)[:120]}")
        return None
    if code != 200 or not isinstance(b, dict):
        ctx.note(f"GET /v1/inference/models -> {code}: the anchors stand in for this org's list")
        return None
    return [m for m in b.get("data") or [] if isinstance(m, dict) and m.get("owned_by") == "platinum"]


@check("web.inference_model_logos", "web", kind="correctness", cost="light")
def web_inference_model_logos(ctx):
    """Every inference model the org lists resolves to its maker's logo, served by the web's own origin as a
    self-contained SVG (Kortix Hula: the animated mark); the dashboard's scripts draw them and the Internal badge."""
    origin = None if ctx.t.meta.get("web") == "local" else web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start")
            return assert_logos(ctx, local)
    return assert_logos(ctx, origin)


def assert_logos(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}{TABLE}")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}{TABLE} -> {code}: the web serves no maker table, so the Inference tab shows no logos")
    try:
        doc = json.loads(body)
    except ValueError:
        raise Fail(f"{TABLE} is not JSON: {body[:80]!r}")
    probs = table_problems(doc)
    if probs:
        raise Fail(f"{TABLE}: {'; '.join(probs[:4])}")
    makers = doc["makers"]

    # Every logo file the table names, from this origin.
    broken = []
    files = sorted({m["logo"] for m in makers if m.get("logo")})
    for name in files:
        fcode, fhdrs, fbody, _ = web._fetch(f"{origin}/model-logos/{name}")
        broken += svg_problems(name, fcode, fhdrs, fbody)
    ctx.metric("inference_logo_files", len(files))
    if broken:
        raise Fail(f"model logos do not load as self-contained SVGs: {broken[:4]}")

    # The org's own list, resolved like the dashboard resolves it.
    models = listed_models(ctx)
    if models is not None:
        resolved = [(m, maker_of(makers, m)) for m in models]
        logo = [m for m, mk in resolved if mk and (mk.get("logo") or mk.get("animated"))]
        plain = [m.get("id") for m, mk in resolved if not mk]
        ctx.metric("inference_models_listed", len(models))
        ctx.metric("inference_models_with_logo", len(logo))
        ctx.metric("inference_models_private", sum(1 for m in models if m.get("private")))
        if plain:
            ctx.note(f"{len(plain)} listed models show a monogram (no maker in {TABLE}): {plain[:6]}")

    # The deployed dashboard is the code that draws them.
    url, dcode, dhdrs, dbody, _ = brand._follow(f"{origin}/dashboard")
    if web._behind_sso(dcode, dhdrs):
        raise Skip(f"{origin}/dashboard is behind Vercel SSO for anonymous visitors ({dcode})")
    if dcode != 200:
        raise Fail(f"GET {origin}/dashboard -> {dcode}, wanted 200")
    scripts = re.findall(r'<script[^>]+src="(/_next/static/[^"]+\.js)"', dbody)
    found = None
    for src in dict.fromkeys(scripts):
        scode, _, js, _ = web._fetch(urllib.parse.urljoin(url, src))
        if scode == 200 and draws_logos(js):
            found = src
            break
    ctx.metric("inference_logos_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if not found:
        raise Fail(f"none of the {len(scripts)} scripts /dashboard loads draws from /model-logos/ with the Internal badge")

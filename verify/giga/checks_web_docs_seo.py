"""What search engines read off the docs: the sitemap's <lastmod>, a page's JSON-LD, its <title>, its visible date.

Measured on www.platinum.dev 2026-11-18: the sitemap listed 204 URLs and no <lastmod>; no docs page carried JSON-LD;
the compare pages' titles ran 63 and 77 characters. Each docs guide now carries its source file's last commit date
(apps/web/scripts/docs-lastmod.mjs, from git at build) as the sitemap's lastmod, as the TechArticle's dateModified
and as a visible "Last updated" line; every docs page has a BreadcrumbList and a TechArticle; a title's brand suffix
shrinks or goes before the page's own words pass 60 characters (apps/web/lib/docs-seo.ts).

This check reads the served sitemap and one guide (the E2B compare page) and requires all four, the same date in
all three places. Runs like the other web checks: against the target's public web origin, or (no public web on the
target) a local next start of this checkout. A local build dates pages only when the checkout has git history; one
without it is checked for everything but the dates. Read-only, anonymous GETs. Safe on prod.
"""
from __future__ import annotations

import html
import json
import re
import subprocess
import time
import urllib.parse
from datetime import datetime, timedelta, timezone

import checks_web_brand as brand
import checks_web_cm as web
from core import Fail, Skip, check

PAGE = "/docs/compare/e2b-alternative"
TITLE_MAX = 60
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
NEVER = ("FAQPage", "aggregateRating", "AggregateRating")


def sitemap_dates(xml: str) -> dict[str, str | None]:
    """{path: lastmod or None} for every <url> of the sitemap, keyed by path (the sitemap names www URLs)."""
    out = {}
    for block in re.findall(r"<url>(.*?)</url>", xml, re.S):
        loc = re.search(r"<loc>(.*?)</loc>", block)
        if not loc:
            continue
        lm = re.search(r"<lastmod>(.*?)</lastmod>", block)
        out[urllib.parse.urlsplit(html.unescape(loc.group(1))).path or "/"] = lm.group(1) if lm else None
    return out


def _when(value: str) -> datetime | None:
    try:
        d = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def sitemap_problems(dates: dict[str, str | None], require_dates: bool, now: datetime) -> list[str]:
    """[] when the guides' lastmods are real dates: present (when required), parseable, not in the future, and not
    one date stamped on every page (what a build that writes "now" everywhere would produce)."""
    guides = {p: d for p, d in dates.items() if p.startswith("/docs/") and not p.startswith("/docs/api/")}
    if not guides:
        return ["the sitemap lists no docs guides"]
    probs = []
    missing = sorted(p for p, d in guides.items() if not d)
    if require_dates and missing:
        probs.append(f"{len(missing)} of {len(guides)} docs guides have no <lastmod> (e.g. {missing[:3]})")
    dated = {p: d for p, d in dates.items() if d}
    bad = sorted(p for p, d in dated.items() if _when(d) is None)
    if bad:
        probs.append(f"unparseable <lastmod> on {bad[:3]}")
    future = sorted(p for p, d in dated.items() if (_when(d) or now) > now + timedelta(days=1))
    if future:
        probs.append(f"<lastmod> in the future on {future[:3]}")
    if len(dated) >= 5 and len(set(dated.values())) == 1:
        probs.append(f"all {len(dated)} <lastmod> values are the same instant ({next(iter(dated.values()))}): not per-page dates")
    return probs


def jsonld_nodes(body: str) -> list[dict]:
    """Every node of every application/ld+json script (a @graph is flattened); a script that does not parse fails."""
    nodes = []
    for raw in re.findall(r'<script type="application/ld\+json">(.*?)</script>', body, re.S):
        try:
            data = json.loads(raw)
        except ValueError as e:
            raise Fail(f"a JSON-LD script does not parse: {e}")
        for item in data if isinstance(data, list) else [data]:
            nodes.extend(item.get("@graph", [item]) if isinstance(item, dict) else [])
    return nodes


def _text(fragment: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", fragment)).strip()


def page_problems(body: str, sitemap_date: str | None, require_dates: bool) -> list[str]:
    """[] when the page's title, JSON-LD and visible date agree with each other and with its sitemap entry."""
    probs = []
    h1m = re.search(r"<h1[^>]*>(.*?)</h1>", body, re.S)
    tm = re.search(r"<title>(.*?)</title>", body, re.S)
    cm = re.search(r'<link rel="canonical" href="([^"]+)"', body)
    if not (h1m and tm and cm):
        return [f"the page lacks {'an h1' if not h1m else 'a <title>' if not tm else 'a canonical link'}"]
    h1, title, canonical = _text(h1m.group(1)), _text(tm.group(1)), cm.group(1)
    if not title.startswith(h1):
        probs.append(f"<title> {title!r} does not start with the page's own title {h1!r}")
    if len(title) > TITLE_MAX and title != h1:
        probs.append(f"<title> is {len(title)} characters with a suffix ({title!r}); past {TITLE_MAX} only the page's own title stays")
    nodes = jsonld_nodes(body)
    types = [n.get("@type") for n in nodes]
    crumbs = next((n for n in nodes if n.get("@type") == "BreadcrumbList"), None)
    article = next((n for n in nodes if n.get("@type") == "TechArticle"), None)
    if not crumbs or not article:
        return probs + [f"JSON-LD types {types}, wanted a BreadcrumbList and a TechArticle"]
    raw = json.dumps(nodes)
    probs += [f"JSON-LD carries {n}" for n in NEVER if n in raw]
    items = crumbs.get("itemListElement") or []
    if len(items) < 2 or [i.get("position") for i in items] != list(range(1, len(items) + 1)):
        probs.append(f"BreadcrumbList needs 2+ items numbered from 1: {items}")
    elif not all(i.get("item") and i.get("name") for i in items[:-1]) or items[-1].get("name") != h1:
        probs.append(f"BreadcrumbList items need a name and URL, the last named as the page ({h1!r}): {items}")
    if article.get("headline") != h1:
        probs.append(f"TechArticle headline {article.get('headline')!r} is not the page's h1 {h1!r}")
    for role in ("author", "publisher"):
        org = article.get(role) or {}
        if org.get("@type") != "Organization" or org.get("name") != "Platinum" or not org.get("url"):
            probs.append(f"TechArticle {role} is {org}, wanted the Organization Platinum with its url")
    if (article.get("mainEntityOfPage") or {}).get("@id") != canonical:
        probs.append(f"TechArticle mainEntityOfPage {article.get('mainEntityOfPage')} is not the canonical {canonical}")
    modified = article.get("dateModified")
    if require_dates and not modified:
        probs.append("TechArticle has no dateModified")
    if modified != sitemap_date:
        probs.append(f"TechArticle dateModified {modified!r} differs from the sitemap's lastmod {sitemap_date!r}")
    vm = re.search(r'<p class="pt-updated">Last updated(?:<!-- -->)? <time dateTime="([^"]+)">([^<]+)</time></p>', body)
    if modified:
        d = _when(modified)
        d = d.astimezone(timezone.utc) if d else None   # the page shows the UTC day of its ISO value
        want = f"{MONTHS[d.month - 1]} {d.day}, {d.year}" if d else None
        if not vm:
            probs.append("no visible \"Last updated\" line")
        elif vm.group(1) != modified or vm.group(2) != want:
            probs.append(f"visible date {vm.group(2)!r} ({vm.group(1)}) is not dateModified {modified} ({want})")
    elif vm:
        probs.append(f"a visible date {vm.group(2)!r} with no dateModified behind it")
    return probs


def checkout_has_history() -> bool:
    """A local build dates pages from git: true when this checkout has its whole history."""
    try:
        out = subprocess.run(["git", "-C", str(web.REPO), "rev-parse", "--is-shallow-repository"],
                             capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return False
    return out.returncode == 0 and out.stdout.strip() == "false"


@check("web.docs_seo", "web", kind="correctness", cost="light")
def web_docs_seo(ctx):
    """The sitemap dates every docs guide; a guide's JSON-LD (BreadcrumbList + TechArticle), visible "Last updated"
    and sitemap lastmod carry one date; its <title> keeps its own words first within 60 characters."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            dated = checkout_has_history()
            ctx.note("docs served by this checkout: local next start (no public web on this target)"
                     + ("" if dated else "; no git history in this checkout, so pages carry no dates to check"))
            return _assert_docs_seo(ctx, local, require_dates=dated)
    return _assert_docs_seo(ctx, origin, require_dates=True)


def _assert_docs_seo(ctx, origin: str, require_dates: bool):
    t0 = time.perf_counter()
    _, code, hdrs, xml, _ = brand._follow(f"{origin}/sitemap.xml")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/sitemap.xml -> {code}, wanted 200")
    dates = sitemap_dates(xml)
    ctx.metric("sitemap_urls", len(dates))
    ctx.metric("sitemap_lastmod", sum(1 for d in dates.values() if d))
    probs = sitemap_problems(dates, require_dates, datetime.now(timezone.utc))
    _, code, hdrs, body, _ = brand._follow(f"{origin}{PAGE}")
    if code != 200:
        raise Fail(f"GET {origin}{PAGE} -> {code}, wanted 200")
    tm = re.search(r"<title>(.*?)</title>", body, re.S)
    if tm:
        ctx.metric("compare_title_chars", len(_text(tm.group(1))))
    probs += page_problems(body, dates.get(PAGE), require_dates)
    ctx.metric("docs_seo_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if probs:
        raise Fail(f"{origin}: " + "; ".join(probs))

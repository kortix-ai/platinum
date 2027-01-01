"""platinum.dev/blog: posts from apps/web/blog/<slug>.md, with their feed, cards, twins, sitemap and llms rows.

The blog's contract, read from the served site as a crawler or an answer engine reads it:

- While no post is published, there is no blog: /blog and /blog/rss.xml answer 404, and neither sitemap.xml nor
  llms.txt names a /blog URL.
- Once one is: /blog/rss.xml lists the posts; /blog's Blog JSON-LD names every one and its visible list
  links at least one (people see only `listed: true` posts since #4578); each post page answers 200, names its own
  URL as canonical (the feed's link, on the www host), carries BlogPosting JSON-LD with its title, an og:image
  that is a PNG, and a Markdown twin at /blog/<slug>.md; sitemap.xml and llms.txt list it.
- Its dates agree: dateModified is on or after datePublished and equals the post's sitemap lastmod; a refreshed
  post (dateModified later) shows that day as "Updated", an unrefreshed one shows no Updated date.

Runs like the other web checks: against the target's public web origin, or (no public web on the target) a
local next start of this checkout. Read-only anonymous GETs; safe on prod.
"""
from __future__ import annotations

import html
import json
import re
import urllib.parse

import checks_web_brand as brand
import checks_web_cm as web
from core import Fail, Skip, check

MAX_POSTS = 5   # posts read per run: the feed is newest first, so the newest posts are the ones checked


def feed_items(xml: str) -> list[tuple[str, str]]:
    """(title, link) per <item> of an RSS 2.0 feed, in feed order."""
    out = []
    for item in re.findall(r"<item>(.*?)</item>", xml, re.S):
        title = re.search(r"<title>(.*?)</title>", item, re.S)
        link = re.search(r"<link>(.*?)</link>", item, re.S)
        if title and link:
            out.append((html.unescape(title.group(1).strip()), html.unescape(link.group(1).strip())))
    return out


def canonical(body: str) -> str | None:
    m = re.search(r'<link rel="canonical" href="([^"]+)"', body)
    return html.unescape(m.group(1)) if m else None


def og_image(body: str) -> str | None:
    m = re.search(r'<meta property="og:image" content="([^"]+)"', body)
    return html.unescape(m.group(1)) if m else None


def blog_postings(body: str) -> list[dict]:
    """Every JSON-LD object on the page whose @type is BlogPosting."""
    out = []
    for raw in re.findall(r'<script type="application/ld\+json">(.*?)</script>', body, re.S):
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        for obj in (data.get("@graph", [data]) if isinstance(data, dict) else data):
            if isinstance(obj, dict) and obj.get("@type") == "BlogPosting":
                out.append(obj)
    return out


def blog_index_paths(body: str) -> set[str]:
    """Paths of the posts that /blog's Blog JSON-LD names (blogPost[].url)."""
    out = set()
    for raw in re.findall(r'<script type="application/ld\+json">(.*?)</script>', body, re.S):
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        for obj in (data.get("@graph", [data]) if isinstance(data, dict) else data):
            if isinstance(obj, dict) and obj.get("@type") == "Blog":
                for post in obj.get("blogPost") or []:
                    if isinstance(post, dict) and isinstance(post.get("url"), str):
                        out.add(urllib.parse.urlsplit(post["url"]).path)
    return out


def lastmods(xml: str) -> dict[str, str]:
    """loc -> lastmod for each sitemap <url> that carries one."""
    out = {}
    for row in re.findall(r"<url>(.*?)</url>", xml, re.S):
        loc, mod = re.search(r"<loc>([^<]+)</loc>", row), re.search(r"<lastmod>([^<]+)</lastmod>", row)
        if loc and mod:
            out[html.unescape(loc.group(1).strip())] = mod.group(1).strip()
    return out


def date_errors(path: str, posting: dict, page: str, lastmod: str | None) -> list[str]:
    """Where a post's published, modified, sitemap and visible Updated dates disagree."""
    pub, mod = str(posting.get("datePublished", ""))[:10], str(posting.get("dateModified", ""))[:10]
    if not mod:
        return [f"{path}: BlogPosting has no dateModified"]
    errs = []
    if mod < pub:
        errs.append(f"{path}: dateModified {mod} is before datePublished {pub}")
    if lastmod and lastmod[:10] != mod:
        errs.append(f"{path}: sitemap lastmod {lastmod[:10]} differs from dateModified {mod}")
    shown = re.search(r'<time [^>]*datetime="([^"]+)"[^>]*>Updated', page, re.I)
    if mod > pub and not (shown and shown.group(1)[:10] == mod):
        errs.append(f"{path}: refreshed on {mod} but the page shows no Updated date for it")
    if mod == pub and shown:
        errs.append(f"{path}: never refreshed, yet the page shows Updated {shown.group(1)[:10]}")
    return errs


def _head_followed(url: str, hops: int = 3) -> tuple[int, dict]:
    """HEAD that follows same-site redirects: platinum.dev answers 307 to www.platinum.dev."""
    code, hdrs = brand._head(url)
    for _ in range(hops):
        loc = hdrs.get("location")
        if code not in (301, 302, 307, 308) or not loc:
            break
        url = urllib.parse.urljoin(url, loc)
        if not brand._same_site(url):
            break
        code, hdrs = brand._head(url)
    return code, hdrs


def _on(origin: str, url: str) -> str:
    """The same path on the origin under test (the site writes its links on its canonical host)."""
    parts = urllib.parse.urlsplit(url)
    return f"{origin}{parts.path}" + (f"?{parts.query}" if parts.query else "")


@check("web.blog", "web", kind="correctness", cost="light")
def web_blog(ctx):
    """No published post: no /blog anywhere. With posts: feed, index, canonical, BlogPosting and its dates, card, twin, sitemap, llms."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("blog served by this checkout: local next start (no public web on this target)")
            return assert_blog(ctx, local)
    return assert_blog(ctx, origin)


def assert_blog(ctx, origin: str):
    _, code, hdrs, feed, _ = brand._follow(f"{origin}/blog/rss.xml")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    sitemap = brand._follow(f"{origin}/sitemap.xml")[3]
    llms = brand._follow(f"{origin}/llms.txt")[3]
    if code == 404:
        index_code = brand._follow(f"{origin}/blog")[1]
        if index_code != 404:
            raise Fail(f"no feed (404) but GET /blog -> {index_code}: the index exists without a published post")
        named = [u for u in re.findall(r"<loc>([^<]+)</loc>", sitemap) if urllib.parse.urlsplit(u).path.startswith("/blog")]
        if named:
            raise Fail(f"no published post, yet sitemap.xml lists {named[:3]}")
        if "/blog" in llms:
            raise Fail("no published post, yet llms.txt names a /blog URL")
        ctx.metric("blog_posts", 0)
        ctx.note("no published post: /blog and the feed are 404, sitemap and llms.txt name no /blog URL")
        return
    if code != 200 or "<rss" not in feed:
        raise Fail(f"GET /blog/rss.xml -> {code}, wanted 200 and an RSS feed (or 404 while no post is published)")
    items = feed_items(feed)
    mods = lastmods(sitemap)
    if not items:
        raise Fail("the feed answers 200 with no <item>: a feed only exists while a post is published")
    ctx.metric("blog_posts", len(items))
    index_code, index = brand._follow(f"{origin}/blog")[1:4:2]
    if index_code != 200:
        raise Fail(f"the feed lists {len(items)} posts but GET /blog -> {index_code}")
    # #4578 (2026-12-14): /blog's visible list shows only the posts a person marked `listed: true`; every published
    # post stays in its structured data. So each post must be named there, and people must see at least one.
    named = blog_index_paths(index)
    shown = [link for _, link in items if f'href="{urllib.parse.urlsplit(link).path}"' in index]
    if not shown:
        raise Fail(f"/blog links none of the feed's {len(items)} posts: people see no post")
    ctx.metric("blog_posts_shown", len(shown))
    for title, link in items:
        if urllib.parse.urlsplit(link).path not in named:
            raise Fail(f"/blog's structured data does not name {urllib.parse.urlsplit(link).path} ({title!r})")
    for title, link in items[:MAX_POSTS]:
        path = urllib.parse.urlsplit(link).path
        pcode, page = brand._follow(_on(origin, link))[1:4:2]
        if pcode != 200:
            raise Fail(f"GET {path} -> {pcode}, wanted 200 (the feed lists it)")
        if canonical(page) != link:
            raise Fail(f"{path} names {canonical(page)!r} as canonical, wanted its own URL {link!r}")
        if not link.startswith("https://www.platinum.dev/"):
            raise Fail(f"{path}: canonical {link!r} is not on https://www.platinum.dev")
        posts = blog_postings(page)
        if not posts or posts[0].get("headline") != title or not posts[0].get("datePublished"):
            raise Fail(f"{path} has no BlogPosting JSON-LD with headline {title!r} and a datePublished: {posts[:1]}")
        errs = date_errors(path, posts[0], page, mods.get(link))
        if errs:
            raise Fail("; ".join(errs))
        card = og_image(page)
        ccode, chdrs = _head_followed(_on(origin, card)) if card else (0, {})
        if ccode != 200 or not chdrs.get("content-type", "").startswith("image/png"):
            raise Fail(f"{path}: og:image {card!r} -> {ccode} {chdrs.get('content-type')}, wanted a 200 PNG")
        _, mcode, mhdrs, md, _ = brand._follow(f"{origin}{path}.md")
        if mcode != 200 or not mhdrs.get("content-type", "").startswith("text/markdown") or not md.startswith(f"# {title}\n"):
            raise Fail(f"GET {path}.md -> {mcode} {mhdrs.get('content-type')}, wanted the post as Markdown under '# {title}'")
        if f"<loc>{link}</loc>" not in sitemap:
            raise Fail(f"sitemap.xml does not list {link}")
        if f"]({link})" not in llms:
            raise Fail(f"llms.txt does not list {link}")
    ctx.note(f"{len(items)} published posts; checked {min(len(items), MAX_POSTS)}")

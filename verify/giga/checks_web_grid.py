"""The public site on one cell grid (PR #3861, 2026-11-30).

The redesign puts every public page on the landing's cell grid: rounded cells 1px apart on a lighter ground, the
same header (with the PLATINUM wordmark always in Obel Mono) and footer, and /pricing as a page of its own with the
landing's calculator. Before it, /pricing redirected to /#pricing and the legal, design-system, 404 and blog pages
had their own frames.

The check reads the served HTML, as a visitor's first response: each page answers 200 (the 404 404), renders the
grid root (pl-root) with the shared header (pt-site-top) and the wordmark's class (pt-wordmark), and /pricing
answers 200 itself, with no redirect, carrying the calculator and the call to action's wave row.
Runs like the other web checks: against the target's public web origin, or a local next start of this checkout.
"""
from __future__ import annotations

import time

import checks_web_cm as web
from core import Fail, Skip, check

# Every public page the redesign moved onto the grid, with the status it must answer.
# The home page left the grid on 2026-11-30: it serves the classic landing again (app/_landing_classic).
PAGES = (
    ("/pricing", 200), ("/blog", 200), ("/changelog", 200), ("/contact", 200),
    ("/privacy", 200), ("/terms", 200), ("/design-system", 200), ("/no-such-page-giga", 404),
)
GRID_MUST = ('pl-root', 'pt-site-top', 'pt-wordmark')
# The 404 comes from a notFound() inside the [code] route, so Next streams it: its markup is in the flight data
# ("className":"pt-site-top"), and client components such as the wordmark are only references there.
NOT_FOUND_MUST = ('pl-root', 'pt-site-top', 'pt-status')
PRICING_MUST = ('id="pricing"', 'class="pl-price', 'pl-row-wave')


def has_class(body: str, name: str) -> bool:
    """The class is on an element, in the served HTML or in the streamed flight data."""
    return (f'class="{name}"' in body or f'class="{name} ' in body or f' {name}"' in body or f' {name} ' in body
            or f'\\"className\\":\\"{name}' in body or f'"className":"{name}' in body
            or f'{name}\\"' in body)


def page_problems(path: str, code: int, want: int, body: str) -> list[str]:
    """What one page is missing; [] = right."""
    if code != want:
        return [f"{path} -> {code}, wanted {want}"]
    must = NOT_FOUND_MUST if want == 404 else GRID_MUST
    probs = [f"{path} has no {m!r}" for m in must if not has_class(body, m)]
    if path == "/pricing":
        probs += [f"/pricing has no {m!r}" for m in PRICING_MUST if m not in body]
    return probs


@check("web.grid_pages", "web", kind="correctness", cost="light")
def web_grid_pages(ctx):
    """Every public page is on the cell grid with the shared header and the mono wordmark; /pricing is its own page."""
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("site pages served by this checkout: local next start (no public web on this target)")
            return assert_grid(ctx, local)
    return assert_grid(ctx, origin)


def assert_grid(ctx, origin: str):
    t0 = time.perf_counter()
    probs = []
    for path, want in PAGES:
        code, hdrs, body, _ = web._fetch(f"{origin}{path}")
        if web._behind_sso(code, hdrs):
            raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
        probs += page_problems(path, code, want, body)
    ctx.metric("grid_pages", len(PAGES))
    ctx.metric("grid_check_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if probs:
        raise Fail("; ".join(probs[:6]))

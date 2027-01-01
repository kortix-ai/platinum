"""Platinum CAPTCHA solver: given a Playwright page (e.g. from connect_over_cdp to a Platinum
browser), find a CAPTCHA widget and solve it with local models only.

    from platinum_captcha import detect, solve_page
    from platinum_captcha.models import load_stt, load_scorer
    out = await solve_page(page, stt=load_stt(), scorer=load_scorer(clip_dir=...))
"""
from __future__ import annotations

from .recaptcha import ANCHOR as RECAPTCHA_ANCHOR
from .recaptcha import Outcome

HCAPTCHA_CHECKBOX = 'iframe[src*="hcaptcha.com"][src*="frame=checkbox"], iframe[data-hcaptcha-widget-id][src*="checkbox"]'


async def detect(page) -> str | None:
    """'recaptcha-v2', 'hcaptcha', or None, for the first visible widget on the page."""
    for kind, sel in (("recaptcha-v2", RECAPTCHA_ANCHOR), ("hcaptcha", HCAPTCHA_CHECKBOX)):
        for el in await page.query_selector_all(sel):
            if await el.is_visible():
                return kind
    return None


async def solve_page(page, *, stt=None, scorer=None, prefer: str = "audio", max_rounds: int = 5) -> Outcome:
    kind = await detect(page)
    if kind == "recaptcha-v2":
        from . import recaptcha

        out = await recaptcha.solve(page, stt=stt, scorer=scorer, prefer=prefer, max_rounds=max_rounds)
    elif kind == "hcaptcha":
        from . import hcaptcha

        out = await hcaptcha.solve(page, scorer=scorer, max_rounds=max_rounds)
    else:
        return Outcome(False, "error", notes=["no visible CAPTCHA widget"])
    out.kind = kind
    return out


__all__ = ["Outcome", "detect", "solve_page"]

"""hCaptcha (checkbox widget): click the box; if a challenge opens, solve the kinds a local model
can and refresh past the rest.

Challenge kinds seen on the public demo (accounts.hcaptcha.com/demo) are canvas puzzles:
"click on the N icons that break the pattern", "drag the N shapes into their outlines",
"select animals that share the same home as the example", "choose the <thing> item". Only the
last is a plain "which object matches this text" question, and that is the one CLIP answers.
The others need visual reasoning (a VLM); they are refreshed, and counted in the notes.
"""
from __future__ import annotations

import asyncio
import io
import re
import time

from . import human
from .recaptcha import Outcome

CHECKBOX = 'iframe[src*="hcaptcha.com"][src*="frame=checkbox"]'
CHALLENGE = 'iframe[src*="hcaptcha.com"][src*="frame=challenge"]'

# Prompts we can answer by "click the one object that matches a phrase".
_PICK = re.compile(r"^(?:please\s+)?(?:choose|select|click on|click|tap on|tap|pick)\s+(?:the\s+|an?\s+)?(.+?)\.?$", re.I)
_REASONING = re.compile(r"\b(drag|break the pattern|same .* as the example|odd one|differen|outline|fit)\b", re.I)


def phrase(prompt: str) -> str | None:
    """The object phrase of a single-pick prompt, or None for a kind we do not solve."""
    p = " ".join(prompt.split())
    if _REASONING.search(p) or re.search(r"\b(two|three|four|all)\b", p, re.I):
        return None
    m = _PICK.match(p)
    return m.group(1).strip() if m else None


_BG = ["an abstract colorful background", "a blurry pattern", "geometric shapes",
       "a cartoon character", "an everyday object", "empty space"]


def best_window(scorer, img, text: str, sizes=(0.22, 0.32), stride: float = 0.5):
    """Slide square windows over the canvas, CLIP-score each against `text` versus generic
    prompts, and return (cx, cy, score) of the best window in image pixels."""
    w, h = img.size
    crops, centers = [], []
    for s in sizes:
        side = int(min(w, h) * s)
        step = max(8, int(side * stride))
        for y in range(0, h - side + 1, step):
            for x in range(0, w - side + 1, step):
                crops.append(img.crop((x, y, x + side, y + side)))
                centers.append((x + side / 2, y + side / 2))
    pos = [f"a cartoon of {text}", text]
    sc = scorer.score(crops, pos, _BG)
    i = int(sc.argmax())
    return centers[i][0], centers[i][1], float(sc[i])


class _W:
    def __init__(self, page, box_el, ch_el):
        self.page, self.box_el, self.ch_el = page, box_el, ch_el

    async def checked(self) -> bool:
        f = await self.box_el.content_frame()
        return f is not None and await f.get_attribute("#checkbox", "aria-checked") == "true"

    async def challenge_open(self) -> bool:
        return self.ch_el is not None and await self.ch_el.is_visible()

    async def token(self) -> str | None:
        return await self.page.evaluate(
            "() => { const t = document.querySelector('[name=h-captcha-response]'); return t && t.value || null }")


async def _settle(w: _W, timeout: float = 8.0) -> str:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if await w.checked():
            return "checked"
        if await w.challenge_open():
            return "challenge"
        await asyncio.sleep(0.25)
    return "none"


async def solve(page, *, scorer=None, max_rounds: int = 5) -> Outcome:
    """`scorer` is a GridScorer (its .clip is used) or a ClipScorer, or None (checkbox only)."""
    from PIL import Image

    t0 = time.monotonic()
    out = Outcome(False, "error")
    box_el = None
    for el in await page.query_selector_all(CHECKBOX):
        if await el.is_visible():
            box_el = el
            break
    if box_el is None:
        out.notes.append("no visible hCaptcha widget")
        return out
    w = _W(page, box_el, await page.query_selector(CHALLENGE))
    f = await box_el.content_frame()
    if not await w.checked():
        await human.click(page, await f.wait_for_selector("#checkbox"))
    state = await _settle(w)
    clip = getattr(scorer, "clip", scorer)
    if state == "checked":
        out.solved, out.how = True, "checkbox"
    elif state == "challenge":
        out.how = "gave-up"
        cf = await w.ch_el.content_frame()
        for _ in range(max_rounds):
            out.rounds += 1
            await asyncio.sleep(1.5)
            prompt = (await cf.evaluate("(document.querySelector('.prompt-text')||{}).innerText || ''")).strip()
            ph = phrase(prompt)
            canvas = await cf.query_selector("canvas")
            if ph is None or clip is None or canvas is None:
                out.notes.append(f"hc:skip-kind {prompt!r}")
                ref = await cf.query_selector(".refresh-button, .refresh")
                if ref is None:
                    break
                await human.click(page, ref)
                continue
            box = await canvas.bounding_box()
            shot = Image.open(io.BytesIO(await canvas.screenshot(type="png"))).convert("RGB")
            loop = asyncio.get_running_loop()
            cx, cy, s = await loop.run_in_executor(None, best_window, clip, shot, ph)
            out.notes.append(f"hc:pick {ph!r} at {cx:.0f},{cy:.0f} p={s:.2f}")
            sx, sy = box["width"] / shot.size[0], box["height"] / shot.size[1]
            x, y = box["x"] + cx * sx, box["y"] + cy * sy
            await human.click_box(page, {"x": x - 4, "y": y - 4, "width": 8, "height": 8})
            await human.pause(0.4, 0.9)
            await human.click(page, await cf.query_selector(".button-submit"))
            for _ in range(16):
                await asyncio.sleep(0.25)
                if await w.checked():
                    break
            if await w.checked():
                out.solved, out.how = True, "image"
                break
    else:
        out.how = "gave-up"
        out.notes.append("checkbox click had no effect")
    out.token = await w.token() if out.solved else None
    out.seconds = round(time.monotonic() - t0, 2)
    return out

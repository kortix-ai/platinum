"""reCAPTCHA v2 (checkbox widget): click the box, and if a challenge opens, solve it by audio
(local Whisper) or by image grid (local CLIP or a tile classifier)."""
from __future__ import annotations

import asyncio
import json
import os
import time
from dataclasses import dataclass, field

from . import human
from .vision import RECAPTCHA_NEGATIVES, recaptcha_negatives, recaptcha_target

ANCHOR = 'iframe[src*="/recaptcha/api2/anchor"], iframe[src*="/recaptcha/enterprise/anchor"]'
BFRAME = 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]'


@dataclass
class Outcome:
    solved: bool
    how: str                      # checkbox | audio | image | rate-limited | gave-up | error
    seconds: float = 0.0
    rounds: int = 0
    token: str | None = None
    notes: list[str] = field(default_factory=list)
    kind: str = ""

    def as_dict(self) -> dict:
        d = dict(self.__dict__)
        d["token_len"] = len(self.token) if self.token else 0
        d.pop("token")
        return d


class RateLimited(Exception):
    pass


class Widget:
    def __init__(self, page, anchor_el, bframe_el):
        self.page, self.anchor_el, self.bframe_el = page, anchor_el, bframe_el

    @classmethod
    async def find(cls, page) -> "Widget | None":
        for a in await page.query_selector_all(ANCHOR):
            if await a.is_visible():
                b = await page.query_selector(BFRAME)
                return cls(page, a, b)
        return None

    async def anchor(self):
        return await self.anchor_el.content_frame()

    async def bframe(self):
        if self.bframe_el is None:
            self.bframe_el = await self.page.wait_for_selector(BFRAME, state="attached", timeout=10000)
        return await self.bframe_el.content_frame()

    async def checked(self) -> bool:
        f = await self.anchor()
        return f is not None and await f.get_attribute("#recaptcha-anchor", "aria-checked") == "true"

    async def challenge_open(self) -> bool:
        return self.bframe_el is not None and await self.bframe_el.is_visible()

    async def token(self) -> str | None:
        return await self.page.evaluate(
            "() => { const t = document.querySelector('textarea[name=g-recaptcha-response]'); return t && t.value || null }"
        )

    async def rate_limited(self) -> bool:
        b = await self.bframe()
        el = await b.query_selector(".rc-doscaptcha-header-text")
        return el is not None and await el.is_visible()

    async def wait_settled(self, timeout: float = 6.0) -> str:
        """After a click: 'checked', 'challenge', or 'none'."""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if await self.checked():
                return "checked"
            if await self.challenge_open():
                return "challenge"
            await asyncio.sleep(0.25)
        return "none"


async def _visible(frame, sel):
    el = await frame.query_selector(sel)
    return el if el is not None and await el.is_visible() else None


# ---------------------------------------------------------------- audio

async def _audio_src(b, prev: str | None, timeout: float = 10.0) -> str:
    """The current challenge's audio URL, once it differs from `prev` (a wrong answer or a 'solve
    more' round loads a new clip into the same element)."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        src = await b.evaluate("() => { const a = document.querySelector('#audio-source'); return a && a.src || null }")
        if src and src != prev:
            return src
        await asyncio.sleep(0.25)
    raise TimeoutError("no new audio challenge")


async def _solve_audio(w: Widget, stt, out: Outcome, max_rounds: int) -> bool:
    page, b = w.page, await w.bframe()
    prev = None
    for _ in range(max_rounds):
        out.rounds += 1
        src = None
        for _try in range(3):
            # The audio button exists before the challenge has rendered; a click then is lost.
            btn = await _visible(b, "#recaptcha-audio-button")
            if btn is not None and await _visible(b, "#rc-imageselect, .rc-imageselect-payload"):
                await human.pause(0.6, 1.2)
                await human.click(page, btn)
            elif _try and prev is not None:
                # A wrong answer sometimes leaves the old clip in place: ask for a new one.
                rl = await _visible(b, "#recaptcha-reload-button")
                if rl is not None:
                    await human.click(page, rl)
            try:
                src = await _audio_src(b, prev, timeout=5.0)
                break
            except TimeoutError:
                if await w.rate_limited():
                    raise RateLimited
        if src is None:
            txt = await b.evaluate("() => document.body.innerText.slice(0, 160)")
            out.notes.append(f"audio:no-clip bframe={txt!r}")
            raise TimeoutError("no new audio challenge")
        prev = src
        href = await b.evaluate(
            "() => { const a = document.querySelector('a.rc-audiochallenge-tdownload-link'); return a && a.href || null }")
        audio = bytes(await b.evaluate(
            "async u => Array.from(new Uint8Array(await (await fetch(u)).arrayBuffer()))", href or src))
        if not (audio[:3] == b"ID3" or audio[:1] == b"\xff"):
            out.notes.append(f"audio:not-mp3 {len(audio)}B {audio[:24]!r}")
            if await w.rate_limited():
                raise RateLimited
            raise RuntimeError("audio payload is not mp3")
        t = time.monotonic()
        text = await asyncio.get_running_loop().run_in_executor(None, stt.transcribe, audio)
        out.notes.append(f"audio:{text!r} stt={time.monotonic() - t:.2f}s")
        inp = await b.wait_for_selector("#audio-response")
        await human.click(page, inp)
        await inp.fill("")
        await human.type_text(inp, text or "x")
        await human.pause(0.2, 0.6)
        await human.click(page, await b.query_selector("#recaptcha-verify-button"))
        accepted = False
        for _ in range(20):
            await asyncio.sleep(0.25)
            if await w.checked():
                accepted = True
                break
        if os.environ.get("PT_CAPTCHA_DUMP"):
            r = os.path.join(os.environ["PT_CAPTCHA_DUMP"], f"audio-{int(time.time() * 1000)}")
            os.makedirs(r, exist_ok=True)
            with open(os.path.join(r, "clip.mp3"), "wb") as f:
                f.write(audio)
            with open(os.path.join(r, "meta.json"), "w") as f:
                json.dump({"text": text, "accepted_final": accepted}, f)
        if accepted:
            return True
        err = await b.evaluate(
            "() => { const e = document.querySelector('.rc-audiochallenge-error-message'); return e && e.offsetParent ? e.innerText : '' }")
        if err:
            out.notes.append(f"audio:error {err.strip()!r}")
        if await w.rate_limited():
            raise RateLimited
    return False


# ---------------------------------------------------------------- image grid

@dataclass
class GridState:
    target_text: str
    dynamic: bool
    cols: int
    tiles: list


async def _grid(b) -> GridState:
    desc = await b.inner_text(".rc-imageselect-desc-wrapper")
    strong = await b.query_selector(".rc-imageselect-desc-wrapper strong")
    target = (await strong.inner_text()) if strong else desc
    table = await b.query_selector("#rc-imageselect-target table")
    cls = (await table.get_attribute("class")) or ""
    cols = 4 if "44" in cls else 3
    tiles = await b.query_selector_all("#rc-imageselect-target td")
    return GridState(target.strip(), "none left" in desc.lower(), cols, tiles)


async def _tile_shots(tiles) -> list[bytes]:
    return [await t.screenshot(type="png") for t in tiles]


def _dump(kind: str, target: str, shots: list[bytes], scores, extra: dict | None = None) -> None:
    """With PT_CAPTCHA_DUMP=<dir>, keep each round's tiles and scores for offline tuning."""
    d = os.environ.get("PT_CAPTCHA_DUMP")
    if not d:
        return
    r = os.path.join(d, f"{kind}-{int(time.time() * 1000)}")
    os.makedirs(r, exist_ok=True)
    for i, b in enumerate(shots):
        with open(os.path.join(r, f"{i:02d}.png"), "wb") as f:
            f.write(b)
    with open(os.path.join(r, "meta.json"), "w") as f:
        json.dump({"target": target, "scores": [float(x) for x in scores], **(extra or {})}, f)


async def _wait_tiles_fresh(b, idx: list[int], timeout: float = 8.0) -> None:
    """Dynamic grids fade a new image into each clicked tile; wait until none is mid-swap."""
    end = time.monotonic() + timeout
    await asyncio.sleep(1.2)
    while time.monotonic() < end:
        busy = await b.evaluate(
            "() => document.querySelectorAll('#rc-imageselect-target td.rc-imageselect-dynamic-selected').length")
        if not busy:
            break
        await asyncio.sleep(0.3)
    await asyncio.sleep(0.8)


class GridScorer:
    """Ensemble over whichever scorers are configured; scores are probabilities in [0,1]."""

    def __init__(self, clip=None, yolo=None):
        self.clip, self.yolo = clip, yolo

    def score(self, shots: list[bytes], target) -> list[float] | None:
        parts = []
        if self.yolo is not None:
            s = self.yolo.score(shots, target.name)
            if s is not None and target.name != "other":
                parts.append(s)
        if self.clip is not None:
            # Geometric mean of target-vs-scene (finds the object) and target-vs-other-classes
            # (tells a bus from a van): a tile must win both.
            img = self.clip.embed_images(shots)
            scene = self.clip.score_embedded(img, target.prompts, RECAPTCHA_NEGATIVES)
            cls = self.clip.score_embedded(img, target.prompts, recaptcha_negatives(target))
            parts.append((scene * cls) ** 0.5)
        if not parts:
            return None
        return [float(sum(p[i] for p in parts) / len(parts)) for i in range(len(shots))]


_ERRORS = (".rc-imageselect-incorrect-response", ".rc-imageselect-error-select-more",
           ".rc-imageselect-error-dynamic-more", ".rc-imageselect-error-select-something")


async def _grid_error(b) -> str | None:
    for err in _ERRORS:
        if await _visible(b, err):
            return err.split("-", 2)[-1]
    return None


async def _click_tiles(page, tiles, idx) -> None:
    for i in idx:
        await human.click(page, tiles[i])
        await human.pause(0.15, 0.45)


async def _selected(b) -> set[int]:
    return set(await b.evaluate(
        "() => [...document.querySelectorAll('#rc-imageselect-target td')]"
        ".map((t, i) => t.classList.contains('rc-imageselect-tileselected') ? i : -1).filter(i => i >= 0)"))


async def _solve_image(w: Widget, scorer: GridScorer, out: Outcome, max_rounds: int,
                       thr3: float = 0.4, thr4: float = 0.3) -> bool:
    """One round = one grid: score every tile, click the likely ones, follow dynamic
    replacements, verify. 'Select more' adds the next most likely tile on the same grid;
    'incorrect' or a new grid starts the next round."""
    page, b = w.page, await w.bframe()
    loop = asyncio.get_running_loop()
    for _ in range(max_rounds):
        out.rounds += 1
        await b.wait_for_selector("#rc-imageselect-target td", timeout=10000)
        await asyncio.sleep(0.8)
        g = await _grid(b)
        target = recaptcha_target(g.target_text)
        if target is None:
            out.notes.append(f"img:unknown-target {g.target_text!r} -> reload")
            await human.click(page, await b.query_selector("#recaptcha-reload-button"))
            await asyncio.sleep(1.5)
            continue
        thr = thr4 if g.cols == 4 else thr3
        shots = await _tile_shots(g.tiles)
        scores = list(await loop.run_in_executor(None, scorer.score, shots, target))
        _dump("rc", g.target_text, shots, scores, {"cols": g.cols, "dynamic": g.dynamic})
        rank = sorted(range(len(scores)), key=lambda i: -scores[i])
        pick = [i for i in rank if scores[i] >= thr]
        if g.cols == 3 and not g.dynamic and len(pick) < 3:  # a static 3x3 has >= 3 answers
            pick = rank[:3]
        elif g.cols == 3 and g.dynamic and not pick and scores[rank[0]] >= 0.15:
            pick = rank[:1]
        out.notes.append(f"img:{target.name} {g.cols}x{g.cols}{' dyn' if g.dynamic else ''} pick={pick}")
        await _click_tiles(page, g.tiles, pick)
        # Dynamic: a clicked tile fades in a new image; keep clicking while new images match.
        fresh = pick if g.dynamic else []
        for _ in range(6):
            if not fresh:
                break
            await _wait_tiles_fresh(b, fresh)
            tiles = await b.query_selector_all("#rc-imageselect-target td")
            sc = await loop.run_in_executor(None, scorer.score, await _tile_shots([tiles[i] for i in fresh]), target)
            fresh = [i for i, s in zip(fresh, sc) if s >= thr]
            out.notes.append(f"img:dyn-next={fresh}")
            await _click_tiles(page, tiles, fresh)
        tried: set[int] = set()
        for _more in range(3):
            await human.pause(0.3, 0.8)
            await human.click(page, await b.query_selector("#recaptcha-verify-button"))
            await asyncio.sleep(2.0)
            if await w.checked():
                return True
            if await w.rate_limited():
                raise RateLimited
            err = await _grid_error(b)
            if err:
                out.notes.append(f"img:{err}")
            if err not in ("error-select-more", "error-dynamic-more", "error-select-something"):
                break
            # Same grid: add the most likely tile not already chosen.
            tiles = await b.query_selector_all("#rc-imageselect-target td")
            sc = list(await loop.run_in_executor(None, scorer.score, await _tile_shots(tiles), target))
            chosen = (await _selected(b) if not g.dynamic else set()) | tried
            rest = [i for i in sorted(range(len(sc)), key=lambda i: -sc[i]) if i not in chosen]
            add = rest[:1]
            tried.update(add)
            out.notes.append(f"img:more+{add}")
            await _click_tiles(page, tiles, add)
            if g.dynamic:
                await _wait_tiles_fresh(b, add)
    return False


# ---------------------------------------------------------------- entry point

async def solve(page, *, stt=None, scorer: GridScorer | None = None, prefer: str = "audio",
                max_rounds: int = 5, image_rounds: int = 10) -> Outcome:
    """Solve the first visible reCAPTCHA v2 checkbox widget on `page` (a Playwright Page, e.g.
    from connect_over_cdp). `prefer` is 'audio' or 'image'; the other is the fallback when the
    first is unavailable (no STT/scorer) or rate-limited."""
    t0 = time.monotonic()
    out = Outcome(False, "error")
    w = await Widget.find(page)
    if w is None:
        out.how, out.notes = "error", ["no visible reCAPTCHA widget"]
        return out
    anchor = await w.anchor()
    if not await w.checked():
        await human.click(page, await anchor.wait_for_selector("#recaptcha-anchor"))
    state = await w.wait_settled()
    if state == "checked":
        out.solved, out.how = True, "checkbox"
    elif state == "challenge":
        order = [m for m in ([prefer] + [x for x in ("audio", "image") if x != prefer])
                 if (m == "audio" and stt) or (m == "image" and scorer)]
        out.how = "challenge"  # stays so when no solver is configured
        for mode in order:
            try:
                ok = await (_solve_audio(w, stt, out, max_rounds) if mode == "audio"
                            else _solve_image(w, scorer, out, image_rounds))
            except RateLimited:
                out.how = "rate-limited"
                out.notes.append(f"{mode}:rate-limited")
                break  # the block covers the whole session; the other mode is refused too
            except Exception as e:  # noqa: BLE001 - a broken mode falls through to the other
                out.notes.append(f"{mode}:failed {e!r}"[:300])
                ok = False
            if ok:
                out.solved, out.how = True, mode
                break
            out.how = "gave-up"
    else:
        out.how = "gave-up"
        out.notes.append("checkbox click had no effect")
    out.token = await w.token() if out.solved else None
    out.seconds = round(time.monotonic() - t0, 2)
    return out

"""Pointer and keyboard input that looks like a person: curved moves, jittered dwell, and clicks
at a random point inside the element rather than its exact centre."""
from __future__ import annotations

import asyncio
import math
import random

_pos: dict[int, tuple[float, float]] = {}


async def move(page, x: float, y: float) -> None:
    sx, sy = _pos.get(id(page), (random.uniform(200, 600), random.uniform(150, 450)))
    # One quadratic Bezier with a sideways control point, eased, ~60 Hz.
    dist = math.hypot(x - sx, y - sy)
    steps = max(8, min(45, int(dist / 12)))
    mx, my = (sx + x) / 2, (sy + y) / 2
    off = random.uniform(-0.25, 0.25) * dist
    cx, cy = mx - (y - sy) / (dist or 1) * off, my + (x - sx) / (dist or 1) * off
    for i in range(1, steps + 1):
        t = i / steps
        t = t * t * (3 - 2 * t)
        px = (1 - t) ** 2 * sx + 2 * (1 - t) * t * cx + t * t * x
        py = (1 - t) ** 2 * sy + 2 * (1 - t) * t * cy + t * t * y
        await page.mouse.move(px, py)
        await asyncio.sleep(random.uniform(0.008, 0.02))
    _pos[id(page)] = (x, y)


async def click_box(page, box: dict) -> None:
    x = box["x"] + box["width"] * random.uniform(0.3, 0.7)
    y = box["y"] + box["height"] * random.uniform(0.3, 0.7)
    await move(page, x, y)
    await asyncio.sleep(random.uniform(0.06, 0.2))
    await page.mouse.down()
    await asyncio.sleep(random.uniform(0.04, 0.12))
    await page.mouse.up()


async def click(page, element) -> None:
    """Click an element (in any frame: Playwright boxes are in the page's coordinates)."""
    box = await element.bounding_box()
    if box is None:
        raise RuntimeError("element has no box (hidden or detached)")
    await click_box(page, box)


async def type_text(element, text: str) -> None:
    for ch in text:
        await element.type(ch)
        await asyncio.sleep(random.uniform(0.04, 0.14))


async def pause(lo: float = 0.3, hi: float = 0.9) -> None:
    await asyncio.sleep(random.uniform(lo, hi))

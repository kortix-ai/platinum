"""Computer use (apps/api/src/computer/actions.ts): POST /v1/sandboxes/:id/computer/action and
/computer/screenshot drive a pt-desktop sandbox's screen; a sandbox without a desktop answers
409 desktop_unavailable. Always on: the pt-desktop template is the opt-in.

Runs on the run's own org. Skips when the environment has no ready pt-desktop template
(apps/api/scripts/desktop-template.ts builds it).
"""
from __future__ import annotations

import base64

from core import Fail, Skip, check

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
TASKBAR_TERMINAL = [14, 784]  # the first launcher on the 1280x800 desktop's taskbar


def _png(body, what):
    shot = (body or {}).get("screenshot") or {}
    raw = base64.b64decode(shot.get("data") or "")
    if not raw.startswith(PNG_MAGIC):
        raise Fail(f"{what}: no PNG in the answer: {str(body)[:200]}")
    return raw


@check("computer.drive_desktop", "computer", kind="correctness", cost="heavy", needs=("fleet",))
def drive_desktop(ctx):
    """A pt-desktop sandbox: the screenshot is a 1280x800 PNG, a click on the taskbar opens a terminal, typed
    text and Return run in it (the file it writes is there), and the screen changed. A plain sandbox answers
    409 desktop_unavailable."""
    code, tpls, _ = ctx.req("GET", "/v1/templates")
    rows = tpls if isinstance(tpls, list) else ((tpls or {}).get("templates") or (tpls or {}).get("data") or [])
    if not any(isinstance(r, dict) and r.get("name") == "pt-desktop" and r.get("state") == "ready" for r in rows):
        raise Skip("no ready pt-desktop template on this environment (apps/api/scripts/desktop-template.ts)")

    sid, _ = ctx.create(template="pt-desktop")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/computer/screenshot", {})
    if code != 200:
        raise Fail(f"screenshot -> {code}: {str(b)[:200]}")
    before = _png(b, "screenshot")
    ctx.metric("screenshot_png_bytes", len(before))
    ctx.metric("screenshot_ms", b.get("duration_ms"))
    if b.get("display") != {"width": 1280, "height": 800}:
        raise Fail(f"display {b.get('display')}, wanted 1280x800")

    marker = f"giga-cu-{ctx.run_id}"[:60]
    for step in ({"action": "left_click", "coordinate": TASKBAR_TERMINAL, "settle_ms": 1500},
                 {"action": "type", "text": f"echo {marker} > /tmp/giga-cu.txt", "screenshot": False},
                 {"action": "key", "text": "Return"}):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/computer/action", step)
        if code != 200:
            raise Fail(f"{step['action']} -> {code}: {str(b)[:200]}")
    if _png(b, "key Return") == before:
        raise Fail("the screen did not change after opening a terminal and typing in it")
    out = ctx.exec(sid, ["cat", "/tmp/giga-cu.txt"])[0]
    if marker not in out:
        raise Fail(f"typed command did not run: /tmp/giga-cu.txt holds {out[:120]!r}")

    plain, _ = ctx.create()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{plain}/computer/screenshot", {})
    if code != 409 or (b or {}).get("code") != "desktop_unavailable":
        raise Fail(f"screenshot of a sandbox with no desktop -> {code} {(b or {}).get('code')}, wanted 409 desktop_unavailable")

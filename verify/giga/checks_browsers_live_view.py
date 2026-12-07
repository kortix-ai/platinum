"""What the dashboard's live view reads over its drive link to show a page fast and say why it stopped.

The view (apps/web app/dashboard/live-session.ts) asks for small first frames and steps up; it tells a tab
Chromium does not draw (behind another in its window) by Page.screencastVisibilityChanged and shows it with a
still; it tells a crashed tab by Target.targetCrashed and offers Reload. This check drives one browser over a
drive live link (POST /v1/browsers/:id/live-url {mode: "drive"}, the dashboard's own) as the view does, with the
agent on the browser's CDP URL, and asserts each signal reaches the link and each command it sends is taken:

  first frame   a lone page attached and screencast at the first frames' size (800x500, q40) sends a frame
                within FIRST_FRAME_BUDGET_S; started again at the view's size, a frame over 800 px wide comes
                (a static page reaches full size after the step up)
  background    the agent opens a second tab (the front one): the first, screencast again, is said not drawn
                (visible false) and its still (Page.captureScreenshot) answers with a picture; the page sees no
                visibilitychange from the still (a viewer leaves no trace a page can read)
  front         Page.bringToFront on the first tab: said drawn again, and frames come
  crash         the agent crashes the first tab: Target.targetCrashed for it reaches the link; Page.reload
                over the link brings frames back
"""
import base64
import struct
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_live import _create
from core import Fail, check

FIRST_SHOT = {"format": "jpeg", "quality": 40, "maxWidth": 800, "maxHeight": 500, "everyNthFrame": 1}
FIRST_FRAME_BUDGET_S = 5
PAGE = "data:text/html,<title>giga live view</title><h1 style='font:48px sans-serif'>giga live view</h1>"


def _jpeg_width(b64):
    """The width a baseline or progressive JPEG says in its frame header (SOF0..SOF2), or 0."""
    data = base64.b64decode(b64 or "")
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            return 0
        marker, size = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
        if marker in (0xC0, 0xC1, 0xC2):
            return struct.unpack(">H", data[i + 7:i + 9])[0]
        i += 2 + size
    return 0


def _wait(cdp, pick, seconds, session=None):
    """The first event `pick` accepts within `seconds`, acking screencast frames as they come; None if none."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        for e in list(cdp.events):
            if e.get("method") == "Page.screencastFrame" and (session is None or e.get("sessionId") == session):
                cdp.call("Page.screencastFrameAck", {"sessionId": e["params"]["sessionId"]}, session=e.get("sessionId"), timeout=2)
            if pick(e):
                cdp.events.clear()
                return e
        cdp.events.clear()
        if cdp.closed:
            return None
        cdp.call("Browser.getVersion", timeout=1)
    return None


def _drive(ctx, bid):
    code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/live-url", {"mode": "drive", "ttl_seconds": 600})
    if code != 200 or not isinstance(b, dict) or b.get("mode") != "drive":
        raise Fail(f"live-url drive -> {code}: {str(b)[:160]}")
    return _Cdp(b["cdp_url"])


def _attach(link, target):
    sid = (link.call("Target.attachToTarget", {"targetId": target, "flatten": True}) or {}).get("sessionId")
    if not sid:
        raise Fail(f"the drive link could not attach to {target}")
    return sid


@check("browsers.live_view_signals", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_view_signals(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        made = _create(ctx)
        bid = made["id"]
        try:
            agent = _Cdp(made["cdp_url"])
            first = (agent.call("Target.createTarget", {"url": PAGE}) or {}).get("targetId")
            if not first:
                raise Fail("the agent's Target.createTarget got no answer")
            for t in (agent.call("Target.getTargets") or {}).get("targetInfos", []):
                if t.get("type") == "page" and t.get("targetId") != first:
                    agent.call("Target.closeTarget", {"targetId": t["targetId"]})
            time.sleep(1)

            link = _drive(ctx, bid)
            if link.call("Target.setDiscoverTargets", {"discover": True}) is None:
                raise Fail("the drive link did not answer Target.setDiscoverTargets")

            # First frame: small, soon, and the tab is said drawn.
            s1 = _attach(link, first)
            t0 = time.monotonic()
            link.call("Page.startScreencast", FIRST_SHOT, session=s1)
            frame = _wait(link, lambda e: e.get("method") == "Page.screencastFrame" and e.get("sessionId") == s1, FIRST_FRAME_BUDGET_S, s1)
            took = round((time.monotonic() - t0) * 1000)
            ctx.metric("first_frame_ms", took if frame else None)
            if not frame:
                raise Fail(f"no screencast frame of a lone page within {FIRST_FRAME_BUDGET_S} s")
            w = (frame["params"].get("metadata") or {}).get("deviceWidth")
            small = _jpeg_width(frame["params"].get("data"))
            # The step up: the same static page at the view's size sends a frame of that size.
            link.call("Page.stopScreencast", session=s1)
            link.call("Page.startScreencast", {**FIRST_SHOT, "quality": 72, "maxWidth": 1600, "maxHeight": 1000}, session=s1)
            big = _wait(link, lambda e: e.get("method") == "Page.screencastFrame" and e.get("sessionId") == s1, FIRST_FRAME_BUDGET_S, s1)
            full = _jpeg_width((big or {}).get("params", {}).get("data"))
            ctx.metric("frame_widths", f"{small} then {full}")
            if not (0 < small <= 800 < full):
                raise Fail(f"frame widths: first {small} px (want 800 at most), after the step up {full} px (want over 800)")
            link.call("Page.stopScreencast", session=s1)
            link.call("Target.detachFromTarget", {"sessionId": s1})

            # Background: the agent's new tab is in front; the first is said not drawn, and its still answers.
            second = (agent.call("Target.createTarget", {"url": "data:text/html,<title>front</title>front"}) or {}).get("targetId")
            if not second:
                raise Fail("the agent's second Target.createTarget got no answer")
            time.sleep(1)
            # The page counts its own visibility changes, to read after the view's still.
            a = (agent.call("Target.attachToTarget", {"targetId": first, "flatten": True}) or {}).get("sessionId")
            agent.call("Runtime.evaluate", {"expression": "window.__v=[];document.addEventListener('visibilitychange',()=>window.__v.push(document.visibilityState));document.visibilityState", "returnByValue": True}, session=a)
            s2 = _attach(link, first)
            link.call("Page.startScreencast", FIRST_SHOT, session=s2)
            hidden = _wait(link, lambda e: e.get("method") == "Page.screencastVisibilityChanged" and e.get("sessionId") == s2, 5, s2)
            still = link.call("Page.captureScreenshot", {"format": "jpeg", "quality": 72}, session=s2, timeout=20, error=True) or {}
            seen = ((agent.call("Runtime.evaluate", {"expression": "JSON.stringify(window.__v)", "returnByValue": True}, session=a) or {}).get("result") or {}).get("value")
            ctx.metric("background_visible", (hidden or {}).get("params", {}).get("visible"))
            ctx.metric("background_still_kb", round(len(still.get("data") or "") * 3 / 4 / 1024))
            ctx.metric("page_saw_visibility", seen)
            if not hidden or hidden["params"].get("visible") is not False or not still.get("data"):
                raise Fail(f"a tab behind another: visibility {str(hidden)[:120]}, still {str(still)[:120]}")
            if seen != "[]":
                raise Fail(f"the page saw visibilitychange from the view's still: {seen}")

            # Front again: said drawn, and frames come.
            link.call("Page.bringToFront", session=s2)
            shown = _wait(link, lambda e: e.get("method") == "Page.screencastVisibilityChanged" and e.get("sessionId") == s2 and e["params"].get("visible") is True, 5, s2)
            if not shown:
                raise Fail("Page.bringToFront over the drive link: the tab was never said drawn again")
            link.call("Page.stopScreencast", session=s2)
            link.call("Page.startScreencast", FIRST_SHOT, session=s2)
            if not _wait(link, lambda e: e.get("method") == "Page.screencastFrame" and e.get("sessionId") == s2, FIRST_FRAME_BUDGET_S, s2):
                raise Fail("no frame of the tab once in front")

            # Crash: said to the link; Reload over the link draws again.
            agent.call("Page.crash", session=a, timeout=3)
            crashed = _wait(link, lambda e: e.get("method") == "Target.targetCrashed" and (e.get("params") or {}).get("targetId") == first, 10, s2)
            ctx.metric("crash_said", bool(crashed))
            if not crashed:
                raise Fail("the agent crashed the tab; the drive link never heard Target.targetCrashed")
            reload = link.call("Page.reload", session=s2, error=True)
            if reload is None or "error" in reload:
                raise Fail(f"Page.reload over the drive link -> {str(reload)[:160]}")
            back = _wait(link, lambda e: e.get("method") == "Page.screencastFrame" and e.get("sessionId") == s2, 15, s2)
            ctx.metric("reload_draws", bool(back))
            if not back:
                raise Fail("Page.reload of the crashed tab: no frame in 15 s")
            ctx.metric("signals", f"first frame {took} ms ({small} px, viewport {w}), stepped up to {full} px, background still unseen by the page, front again, crash said, reload draws")
            link.close()
            agent.close()
        finally:
            code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if code != 200:
            raise Fail(f"delete -> {code}: {str(b)[:160]}")

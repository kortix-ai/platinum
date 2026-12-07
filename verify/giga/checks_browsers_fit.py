"""A person's window (flags.browser_fit_window): while a person holds a handoff, the page they see asks the browser's
window to take the size of their area (Platinum.fitWindow on the handoff's own live link, answered by the relay:
apps/api/src/browsers/liveRelay.ts), and the guest resizes the window for real (guest/cdp-proxy.cjs part 10).

The heavy check drives it over the public URLs, as the dashboard and Kortix's panel do: a view link's ask is refused
(-32601) and nothing moves; the handoff's own link fits the window, and the agent's page (read over the browser's own
CDP URL) then reads exactly the area asked, with screen.* where it was; completing the handoff puts the window back to
what it was before, before the agent's input comes back. The flag is turned on for the check with the operator
credential, and back after; without one, and with the flag off, the check skips.
"""
import contextlib
import os
import time

from checks_browsers import _Cdp, _operator_key, browsers_on, failure_metric
from checks_browsers_live import _create, _link, _msg
from core import Fail, Skip, check

FIT_FLAG = "flags.browser_fit_window"
# Small enough for every drawn screen's work area (the smallest, 1280x720 less a taskbar, holds a 900x(560+87) window),
# large enough to be no 800x600 floor.
AREA = (900, 560)
READ = "[innerWidth, innerHeight, outerWidth, outerHeight, screen.width, screen.height, screen.availWidth, screen.availHeight]"


@contextlib.contextmanager
def _fit_on(ctx):
    key = _operator_key(ctx)
    if not key:
        yield False
        return
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FIT_FLAG}", {"value": True}, retry_503=False, headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FIT_FLAG} true -> {code}: {str(b)[:160]}")
    old = b.get("old")
    try:
        yield True
    finally:
        ctx.req("PUT", f"/internal/admin/config/{FIT_FLAG}", {"value": bool(old) if isinstance(old, bool) else False}, retry_503=False,
                headers={"Authorization": f"Bearer {key}"})


def _reads(agent, session):
    r = agent.call("Runtime.evaluate", {"expression": READ, "returnByValue": True}, session=session)
    v = ((r or {}).get("result") or {}).get("value")
    if not isinstance(v, list) or len(v) != 8:
        raise Fail(f"the agent's page read -> {str(r)[:160]}")
    return v


@check("browsers.fit_window", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_fit_window(ctx):
    with browsers_on(ctx), failure_metric(ctx), _fit_on(ctx) as switched:
        made = _create(ctx)
        bid = made["id"]
        try:
            agent = _Cdp(made["cdp_url"])
            page = agent.call("Target.createTarget", {"url": "data:text/html,<title>giga fit</title><p>a sign-in page</p>"})
            if not page:
                raise Fail("the agent's Target.createTarget got no answer")
            tid = page["targetId"]
            a = (agent.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
            time.sleep(1)
            before = _reads(agent, a)
            ctx.metric("before", before)

            # A view link: refused, whatever it asks; nothing moves.
            v = _Cdp(_link(ctx, bid, "view")["cdp_url"])
            v.call("Target.setDiscoverTargets", {"discover": True})
            refused = v.call("Platinum.fitWindow", {"targetId": tid, "width": AREA[0], "height": AREA[1]}, error=True)
            if ((refused or {}).get("error") or {}).get("code") != -32601:
                raise Fail(f"a view link's Platinum.fitWindow -> {str(refused)[:160]} (want -32601)")
            if _reads(agent, a) != before:
                raise Fail("a view link's ask moved the window")

            # The handoff's own link, in control: the agent's page reads the area exactly, the screen where it was.
            code, h, _ = ctx.req("POST", f"/v1/browsers/{bid}/handoff", {"instructions": "giga fit", "timeout_seconds": 300})
            if code != 200 or not isinstance(h, dict):
                raise Fail(f"handoff -> {code}: {str(h)[:160]}")
            c = _Cdp(h["cdp_url"])
            info = (c.call("Platinum.getLiveInfo") or {})
            if not info.get("fit_window"):
                ctx.req("POST", f"/v1/browsers/{bid}/handoff/complete", {"result": "done"})
                if switched:
                    raise Fail(f"{FIT_FLAG} is on but the handoff's link says fit_window false: {str(info)[:160]}")
                raise Skip(f"{FIT_FLAG} is off for this org and the target gives no operator credential to turn it on")
            c.call("Target.setDiscoverTargets", {"discover": True})
            t0 = time.monotonic()
            got = c.call("Platinum.fitWindow", {"targetId": tid, "width": AREA[0], "height": AREA[1]}, timeout=30, error=True)
            fit_ms = round((time.monotonic() - t0) * 1000)
            vp = ((got or {}).get("viewport") or {})
            during = _reads(agent, a)
            ctx.metric("fit_ms", fit_ms)
            ctx.metric("during", during)
            if [vp.get("width"), vp.get("height")] != list(AREA) or during[:2] != list(AREA) or during[4:] != before[4:]:
                raise Fail(f"fit -> {str(got)[:160]}; the agent's page reads {during} (want {list(AREA)} and the screen {before[4:]})")

            # The end: the window it had before, before the agent's input is let through.
            code, done, _ = ctx.req("POST", f"/v1/browsers/{bid}/handoff/complete", {"result": "done"})
            if code != 200:
                raise Fail(f"complete -> {code}: {str(done)[:160]}")
            after = _reads(agent, a)
            ctx.metric("after", after)
            if after != before:
                raise Fail(f"after the handoff the agent's page reads {after}, not {before}")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{bid}")

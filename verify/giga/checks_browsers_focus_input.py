"""Browsers: the page a client loads on the start tab has the focus, and a client's click presses like a mouse.

Chromium leaves its start tab (about:blank) with the address bar focused, and a CDP Page.navigate does not
move the focus: on Dev every page a client loaded there read document.hasFocus() false and got no focus
event (29 of 29 creates, headless and headful, 2026-12-05), where a person's page has the focus once they
have typed its address. And a CDP mouse press carries force 0, so pointerdown.pressure read 0 where a
mouse reads 0.5 (the headful display's own input against CDP's on the same page). The guest's CDP proxy
(apps/api/src/browsers/guest/cdp-proxy.cjs parts 2 and 6) now focuses the start page once per Chromium and
gives a client's mouse event with no force a mouse's, for a browser whose org has browsers that read like a
person's (limits.org_overrides[org].browserHumanLike, else flags.browser_human_like, default off). The check
grants it to its own org with the target's operator credential, creates a headless and a headful browser as
a customer does, loads a page on the start tab over raw CDP (no client library's focus emulation), clicks it
with Input.dispatchMouseEvent and asserts both; then puts the grant back and asserts a headless browser
reads as before (no focus, pressure 0). Every browser is deleted.
"""
import contextlib
import os
import time
import urllib.parse

from checks_browsers import FLAG_OPEN_S, _Cdp, _operator_key, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

# The page: records every pointerdown's pressure and buttons, and every focus and blur of the window.
PAGE = "data:text/html," + urllib.parse.quote(
    "<title>giga-focus</title><body style='height:100vh'><script>window.giga = [];"
    "addEventListener('pointerdown', (e) => giga.push(['down', e.pressure, e.buttons, e.pointerType]), true);"
    "addEventListener('pointerup', (e) => giga.push(['up', e.pressure, e.buttons, e.pointerType]), true);"
    "</script></body>")
# The guest proxy that does both carries this command's name (kept by the minifier: a string).
_FOCUSES = "grep -c Page.bringToFront /run/pt-browser/cdp-proxy.js 2>/dev/null; true"
# Whether the create passed the grant to the guest (browsers/image.ts HUMAN_ENV).
_HUMAN = "grep -c '^PT_BROWSER_HUMAN=1$' /etc/pt-env 2>/dev/null; true"
GRANT = "browserHumanLike"
AS_BEFORE = '[["down",0,1,"mouse"],["up",0,0,"mouse"]]'
LIKE_A_MOUSE = '[["down",0.5,1,"mouse"],["up",0,0,"mouse"]]'


def _grant(ctx, key, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{urllib.parse.quote(org, safe='')}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:160]}")
    return b


@contextlib.contextmanager
def _human_on(ctx):
    """browserHumanLike granted to the check's own org (a per-org override, never the global flag) and put
    back after; the org's id and the operator credential are yielded. No credential: Skip."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("the target gives no operator credential (meta.admin_key_file) to grant browserHumanLike to the check's org")
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    old = (_grant(ctx, key, org, {"set": {GRANT: True}}).get("old") or {}).get(GRANT)
    back = {"set": {GRANT: old}} if isinstance(old, bool) else {"unset": [GRANT]}
    try:
        yield key, org, back
    finally:
        _grant(ctx, key, org, back)


def _create(ctx, extra):
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-focus-{os.urandom(4).hex()}", **extra}, timeout=240, retry_503=False)
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is not built on this target")
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
        raise Fail(f"create {extra} -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
    return made


def _create_human(ctx, made, extra, want):
    """A browser whose guest got the grant as `want` says: created again (the first deleted) while the
    control plane that took the create has not read the changed grant yet (its refresh is ~20 s)."""
    end = time.monotonic() + FLAG_OPEN_S
    while True:
        m = _create(ctx, extra)
        made.append(m)
        if (ctx.exec(m["sandbox_id"], _HUMAN)[0].strip() not in ("", "0")) == want:
            return m
        if time.monotonic() > end:
            raise Fail(f"browserHumanLike {'granted' if want else 'put back'} but a create's env still says otherwise after {FLAG_OPEN_S} s")
        _delete(ctx, made.pop())
        time.sleep(3)


def _delete(ctx, m):
    code, b, _ = ctx.req("DELETE", f"/v1/browsers/{m['id']}", timeout=120)
    if code not in (200, 404):
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


def _start_tab(ctx, made, kind):
    """On the start tab: the page loaded, its focus read, a click made; (hasFocus, the click's pointer events)."""
    url = made.get("cdp_url") or ""
    if not url.startswith(("wss://", "ws://")):
        raise Fail(f"{kind}: create returned cdp_url={url[:24]!r}")
    if not _resolves(url):
        raise Skip("the browser's preview host does not resolve from this runner")
    cdp = _Cdp(url)
    try:
        pages = [t for t in ((cdp.call("Target.getTargets") or {}).get("targetInfos") or []) if t.get("type") == "page"]
        if len(pages) != 1:
            raise Fail(f"{kind}: a new browser has {len(pages)} pages, want its one start tab")
        ses = (cdp.call("Target.attachToTarget", {"targetId": pages[0]["targetId"], "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail(f"{kind}: could not attach to the start tab")
        cdp.call("Page.enable", session=ses)
        seen = len(cdp.events)
        cdp.call("Page.navigate", {"url": PAGE}, session=ses)
        end = time.monotonic() + 30
        while time.monotonic() < end and not any(e.get("method") == "Page.loadEventFired" and e.get("sessionId") == ses for e in cdp.events[seen:]):
            cdp.call("Runtime.evaluate", {"expression": "1"}, session=ses, timeout=2)
        val = lambda expr: ((cdp.call("Runtime.evaluate", {"expression": expr, "returnByValue": True}, session=ses) or {}).get("result") or {}).get("value")
        if val("document.title") != "giga-focus":
            raise Fail(f"{kind}: the page did not load on the start tab")
        focus = val("document.hasFocus()")
        for t in ("mousePressed", "mouseReleased"):
            cdp.call("Input.dispatchMouseEvent", {"type": t, "x": 40, "y": 40, "button": "left", "buttons": 1 if t == "mousePressed" else 0, "clickCount": 1}, session=ses)
        return focus, val("JSON.stringify(window.giga)")
    finally:
        cdp.close()


@check("browsers.start_page_focus_and_mouse", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_start_page_focus_and_mouse(ctx):
    """With browserHumanLike granted to the org, a page a client loads on a new browser's start tab reads
    document.hasFocus() true and a client's CDP click reads pointerdown pressure 0.5 and pointerup 0, as a
    mouse does, headless and headful; with it put back a browser reads as before (false, 0)."""
    with browsers_on(ctx), failure_metric(ctx):
        made = []
        try:
            with _human_on(ctx) as (key, org, back):
                for kind, extra in (("headless", {}), ("headful", {"headful": True})):
                    m = _create_human(ctx, made, extra, True)
                    if ctx.exec(m["sandbox_id"], _FOCUSES)[0].strip() in ("", "0"):
                        raise Skip(f"the {kind} browser runs a template from before browserHumanLike (the current one is building)")
                    focus, events = _start_tab(ctx, m, kind)
                    ctx.metric(f"{kind}_start_page_focus", focus)
                    if focus is not True:
                        raise Fail(f"{kind}: a page loaded on the start tab reads document.hasFocus() {focus!r}, want true")
                    if events != LIKE_A_MOUSE:
                        raise Fail(f"{kind}: a CDP click read {events}, want pointerdown pressure 0.5 and pointerup 0 (a mouse's)")
                _grant(ctx, key, org, back)
                # Put back: a browser reads as it did before the grant.
                m = _create_human(ctx, made, {}, False)
                focus, events = _start_tab(ctx, m, "headless, not granted")
                if focus is not False or events != AS_BEFORE:
                    raise Fail(f"without browserHumanLike a browser read hasFocus {focus!r} and {events}, want false and {AS_BEFORE} (as before)")
        finally:
            for m in made:
                _delete(ctx, m)

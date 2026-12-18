"""Browser live links and the handoff lock, as a viewer and an agent see them.

A live link (POST /v1/browsers/:id/live-url) is a CDP WebSocket URL the control plane relays and
filters to its mode (apps/api/src/browsers/liveRelay.ts): `view` watches, `control` also sends
input; neither reads cookies. A handoff (POST /v1/browsers/:id/handoff) mints a control link
and, until it ends, refuses connections made with the browser's CDP URL (the agent's) their input.

The heavy check makes one browser and drives all of it over the public URLs: a view link gets
screencast frames and has input and script refused; a control link clicks and still cannot read
the cookie jar; a handoff refuses the agent's input until it is completed, shows on GET, and its
link stops opening; a revoked link and a rotate cut links off. The light check asserts the
request contract without making a browser.
"""
import os
import time
from contextlib import ExitStack, contextmanager
from urllib.parse import quote

from checks_browsers import FLAG_OPEN_S, _Cdp, _operator_key, browsers_on, failure_metric
from checks_browsers_restricted import _namespace_on
from checks_web_cm import _local_origin
from browser_clipboard_ui import drive_clipboard
from core import Fail, check


@check("browsers.live_links_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_live_links_contract(ctx):
    with _namespace_on(ctx), failure_metric(ctx):
        nobody = "brw_01KX0000000000000000000000"
        bad = {
            "live-url mode": ("POST", f"/v1/browsers/{nobody}/live-url", {"mode": "admin"}, 400),
            "live-url ttl": ("POST", f"/v1/browsers/{nobody}/live-url", {"ttl_seconds": 59}, 400),
            "handoff block": ("POST", f"/v1/browsers/{nobody}/handoff", {"block": "some"}, 400),
            "handoff timeout": ("POST", f"/v1/browsers/{nobody}/handoff", {"timeout_seconds": 3601}, 400),
            "live-url unknown browser": ("POST", f"/v1/browsers/{nobody}/live-url", {"mode": "view"}, 404),
            "complete unknown browser": ("POST", f"/v1/browsers/{nobody}/handoff/complete", {}, 404),
            "revoke not a link": ("DELETE", f"/v1/browsers/{nobody}/live-url/not-a-link", None, 400),
        }
        got = {}
        for name, (method, path, body, want) in bad.items():
            code, b, _ = ctx.req(method, path, body, retry_503=False)
            got[name] = code
            if code != want:
                raise Fail(f"{name}: {method} {path} -> {code}: {str(b)[:160]} (want {want})")
        ctx.metric("contract", got)


def _create(ctx, prefix="giga-live"):
    ctx.reserve()
    end = time.monotonic() + 600
    while True:
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"{prefix}-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable" and time.monotonic() < end:
            time.sleep(15)
            continue
        break
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
        raise Fail(f"create -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
    return made


def _link(ctx, bid, mode):
    code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/live-url", {"mode": mode, "ttl_seconds": 600})
    if code != 200 or not isinstance(b, dict) or b.get("mode") != mode or "#" not in str(b.get("url")):
        raise Fail(f"live-url {mode} -> {code}: {str(b)[:160]}")
    return b


def _opens(url):
    try:
        _Cdp(url, timeout=20).sock.close()
        return True
    except (Fail, OSError):
        return False


def _msg(answer):
    return str(((answer or {}).get("error") or {}).get("message", "")) if isinstance(answer, dict) else ""


@contextmanager
def _clipboard_paste_grant(ctx):
    """Use the test org's grant on the lane; use existing permissions on Dev without an operator."""
    key = _operator_key(ctx)
    if not key:
        yield False
        return
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me did not name the fixture org")
    grant = "browserClipboardPaste"

    def patch(body):
        code, result, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{quote(org, safe='')}", body,
                                  headers={"Authorization": f"Bearer {key}"}, retry_503=False)
        if code != 200 or not isinstance(result, dict):
            raise Fail(f"clipboard paste grant PATCH -> {code}")
        return result

    old = (patch({"set": {grant: True}}).get("old") or {}).get(grant)
    try:
        yield True
    finally:
        if old is not True:
            patch({"set": {grant: old}} if isinstance(old, bool) else {"unset": [grant]})


@check("browsers.live_clipboard_paste", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_clipboard_paste(ctx):
    """Paste from native Chromium into both fields through the candidate /live UI and live API."""
    with browsers_on(ctx), failure_metric(ctx), _clipboard_paste_grant(ctx) as enabled:
        made = _create(ctx, prefix="pdev-live-browser-clipboard-giga" if ctx.t.name == "dev" else "giga-live-clipboard")
        bid = made["id"]
        try:
            view = _link(ctx, bid, "view")
            ctl = _link(ctx, bid, "control")
            html = ("<title>waiting</title><input id=a><input id=b type=password>"
                    "<script>document.addEventListener('input',()=>{document.title="
                    "a.value==='fixture' && b.value==='fixture'?'both fields passed':'waiting'});a.focus()</script>")
            with ExitStack() as stack:
                def connect(url):
                    c = _Cdp(url)
                    stack.callback(c.sock.close)
                    return c

                agent, watching, driving = (connect(x["cdp_url"]) for x in (made, view, ctl))
                target = (agent.call("Target.createTarget", {"url": "data:text/html," + quote(html)}) or {}).get("targetId")
                if not target:
                    raise Fail("could not create the clipboard fixture page")

                def attach(c):
                    sid = (c.call("Target.attachToTarget", {"targetId": target, "flatten": True}) or {}).get("sessionId")
                    if not sid:
                        raise Fail("could not attach to the clipboard fixture page")
                    return sid

                a, v, d = (attach(c) for c in (agent, watching, driving))
                view_info = watching.call("Platinum.getLiveInfo")
                if not view_info or view_info.get("clipboard_paste", False if not enabled else None) is not False:
                    raise Fail("the view link did not advertise clipboard paste as disabled")
                if enabled:
                    deadline = time.monotonic() + FLAG_OPEN_S
                    while (driving.call("Platinum.getLiveInfo") or {}).get("clipboard_paste") is not True:
                        if time.monotonic() >= deadline:
                            raise Fail("the opted-in control link did not advertise clipboard_paste true")
                        time.sleep(2)
                else:
                    ctx.note("No operator credential: emulate the new UI grant bit locally; input still uses the real API")
                paste = {"text": "fixture"}
                refused = watching.call("Input.insertText", paste, session=v, error=True)
                if "view only" not in _msg(refused):
                    raise Fail("the view link did not refuse paste")
                def fixture_title():
                    result = agent.call("Runtime.evaluate", {"expression": "document.title", "returnByValue": True}, session=a) or {}
                    return result.get("result", {}).get("value")

                with _local_origin(ctx.note) as origin:
                    driving.call("Page.bringToFront", session=d)
                    drive_clipboard(origin, ctl["cdp_url"], granted=False, override=False, note=ctx.note)
                    if fixture_title() != "waiting":
                        raise Fail("the disabled viewer changed the remote fields")
                    reset = "a.value='';b.value='';a.focus();true"
                    agent.call("Runtime.evaluate", {"expression": reset, "returnByValue": True}, session=a)
                    drive_clipboard(origin, ctl["cdp_url"], granted=True, override=None if enabled else True, note=ctx.note)
                    if fixture_title() != "both fields passed":
                        raise Fail("the enabled viewer did not leave exactly one paste in both fields")
                ctx.metric("clipboard_paste_fields_before", 0)
                ctx.metric("clipboard_paste_fields_after", 2)
        finally:
            code, _, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            if code != 200:
                raise Fail(f"clipboard fixture delete -> {code}")


@check("browsers.live_links", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_links(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        made = _create(ctx)
        bid = made["id"]
        try:
            agent = _Cdp(made["cdp_url"])
            page = agent.call("Target.createTarget", {"url": "data:text/html,<title>giga</title><button style='width:300px;height:200px' onclick=\"document.title='clicked'\">go</button><script>setInterval(()=>document.body.style.background=['#123','#321'][Date.now()%2],100)</script>"})
            if not page:
                raise Fail("the agent's Target.createTarget got no answer")
            a = (agent.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True}) or {}).get("sessionId")
            time.sleep(1)

            # A view link watches and does nothing else.
            view = _link(ctx, bid, "view")
            v = _Cdp(view["cdp_url"])
            vs = (v.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True}) or {}).get("sessionId")
            if not vs:
                raise Fail("a view link could not attach to the page")
            v.call("Page.startScreencast", {"format": "jpeg", "quality": 40, "maxWidth": 640, "maxHeight": 400}, session=vs)
            frames, end = 0, time.monotonic() + 15
            while frames < 2 and time.monotonic() < end:
                v.call("Browser.getVersion", timeout=2)
                for e in [e for e in v.events if e.get("method") == "Page.screencastFrame"]:
                    frames += 1
                    v.call("Page.screencastFrameAck", {"sessionId": e["params"]["sessionId"]}, session=vs, timeout=2)
                v.events.clear()
            tries = {
                "Input.dispatchMouseEvent": v.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 5, "y": 5}, session=vs, error=True),
                "Runtime.evaluate": v.call("Runtime.evaluate", {"expression": "document.cookie"}, session=vs, error=True),
                "Network.enable": v.call("Network.enable", session=vs, error=True),
                "Storage.getCookies": v.call("Storage.getCookies", error=True),
                "Page.navigate": v.call("Page.navigate", {"url": "https://example.com/"}, session=vs, error=True),
            }
            refused = sorted(k for k, r in tries.items() if "view only" in _msg(r))
            ctx.metric("view_frames", frames)
            ctx.metric("view_refused", f"{len(refused)}/{len(tries)}")
            if frames < 1 or len(refused) != len(tries):
                raise Fail(f"view link: {frames} frames, refused {refused} of {sorted(tries)}")

            # A control link clicks; the cookie jar stays closed.
            ctl = _link(ctx, bid, "control")
            c = _Cdp(ctl["cdp_url"])
            cs = (c.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True}) or {}).get("sessionId")
            c.call("Page.bringToFront", session=cs)
            for t in ("mousePressed", "mouseReleased"):
                c.call("Input.dispatchMouseEvent", {"type": t, "x": 50, "y": 50, "button": "left", "clickCount": 1}, session=cs)
            time.sleep(0.5)
            title = ((agent.call("Runtime.evaluate", {"expression": "document.title", "returnByValue": True}, session=a) or {}).get("result") or {}).get("value")
            jar = c.call("Storage.getCookies", error=True)
            ctx.metric("control_click", title)
            if title != "clicked" or "a control live link" not in _msg(jar):
                raise Fail(f"control link: title={title!r}, Storage.getCookies -> {str(jar)[:160]}")

            # A handoff holds the agent's input until it ends.
            code, h, _ = ctx.req("POST", f"/v1/browsers/{bid}/handoff", {"instructions": "giga", "timeout_seconds": 120})
            if code != 200 or not isinstance(h, dict) or (h.get("handoff") or {}).get("status") != "active":
                raise Fail(f"handoff -> {code}: {str(h)[:160]}")
            held, end = None, time.monotonic() + 5   # every control-plane process reads it within a second
            while time.monotonic() < end:
                held = agent.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 6, "y": 6}, session=a, error=True)
                if "a person has control" in _msg(held):
                    break
                time.sleep(0.5)
            reads = agent.call("Runtime.evaluate", {"expression": "1+1", "returnByValue": True}, session=a)
            code, got, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            shown = (got.get("handoff") or {}).get("status") if isinstance(got, dict) else None
            ctx.metric("handoff_holds_agent", "a person has control" in _msg(held))
            if "a person has control" not in _msg(held) or ((reads or {}).get("result") or {}).get("value") != 2 or shown != "active":
                raise Fail(f"during the handoff: agent input -> {str(held)[:120]}, agent read -> {reads!r}, GET handoff -> {shown!r}")
            code, done, _ = ctx.req("POST", f"/v1/browsers/{bid}/handoff/complete", {"result": "done"})
            if code != 200 or (done.get("handoff") or {}).get("status") != "done":
                raise Fail(f"complete -> {code}: {str(done)[:160]}")
            free, end = None, time.monotonic() + 5
            while time.monotonic() < end:
                free = agent.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 7, "y": 7}, session=a, error=True)
                if free == {}:
                    break
                time.sleep(0.5)
            if free != {} or _opens(h["cdp_url"]):
                raise Fail(f"after complete: agent input -> {str(free)[:120]}, the handoff's link still opens: {_opens(h['cdp_url'])}")

            # Revoke one link; rotate cuts every other.
            code, _, _ = ctx.req("DELETE", f"/v1/browsers/{bid}/live-url/{view['id']}")
            if code != 200 or _opens(view["cdp_url"]):
                raise Fail(f"revoke -> {code}; the revoked link still opens: {_opens(view['cdp_url'])}")
            if not _opens(ctl["cdp_url"]):
                raise Fail("revoking one link cut off another")
            code, _, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"rotate": True})
            if code != 200 or _opens(ctl["cdp_url"]):
                raise Fail(f"rotate -> {code}; a link minted before it still opens")
            ctx.metric("revocation", "one link by id, every link by rotate")
        finally:
            code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if code != 200:
            raise Fail(f"delete -> {code}: {str(b)[:160]}")

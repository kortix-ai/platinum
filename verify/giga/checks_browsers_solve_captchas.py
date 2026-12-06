"""solve_captchas: a browser created with it clicks a Cloudflare Turnstile checkbox itself, for a client that never clicks.

A browser serves, from inside its own guest on localhost, a page with Cloudflare's real Turnstile widget and
Cloudflare's always-interactive test sitekey (it works on any hostname, never judges the visitor, and needs one
click). A CDP client that only navigates and reads the token input through the DOM (it sends no input and never
enables Runtime) must see a token within 40 s from a browser created with solve_captchas, and none within 15 s
from one created without it. The create's answer says which. A create with web_bot_auth too is a 400.
The widget loads from challenges.cloudflare.com, so the browser needs the internet, as every browser has.
"""
import base64
import time

from checks_browsers import _Cdp, _create_running, browsers_on, failure_metric
from checks_mcp_browser_captcha import _PAGE_SERVER, PORT
from core import Fail, check, clock


@check("browsers.solve_captchas", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_solve_captchas(ctx):
    """With solve_captchas the browser itself clicks an interactive Turnstile; without it nothing does; never with web_bot_auth."""
    with browsers_on(ctx), failure_metric(ctx):
        code, b, _ = ctx.req("POST", "/v1/browsers", {"solve_captchas": True, "web_bot_auth": True}, retry_503=False)
        if code != 400 or not isinstance(b, dict) or b.get("code") != "bad_request":
            raise Fail(f"create with solve_captchas and web_bot_auth -> {code}: {str(b)[:200]}")
        ms = _token_ms(ctx, True, 40)
        if ms is None:
            raise Fail("solve_captchas: no Turnstile token within 40 s, and the client never clicked")
        ctx.time("browsers_solve_captchas_token", ms)
        if _token_ms(ctx, False, 15) is not None:
            raise Fail("without solve_captchas the interactive widget produced a token: something else clicked it")
        ctx.metric("browsers_solve_captchas_without", "no token in 15 s")


def _token(c, session):
    """The widget's token through the DOM only (no Runtime), or None."""
    doc = c.call("DOM.getDocument", {"depth": 0}, session=session) or {}
    q = c.call("DOM.querySelector", {"nodeId": (doc.get("root") or {}).get("nodeId", 0),
                                     "selector": 'input[name="cf-turnstile-response"]'}, session=session) or {}
    if not q.get("nodeId"):
        return None
    a = (c.call("DOM.getAttributes", {"nodeId": q["nodeId"]}, session=session) or {}).get("attributes") or []
    v = dict(zip(a[::2], a[1::2])).get("value")
    return v or None


def _token_ms(ctx, solve, within_s):
    """A browser created with solve_captchas (or without), the test page opened by a client that never clicks:
    ms until the token, or None."""
    bid, sid, cdp = _create_running(ctx, {"solve_captchas": True} if solve else None)
    c = None
    try:
        script = base64.b64encode(_PAGE_SERVER.encode()).decode()
        ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-captcha.js && rm -f /tmp/giga-captcha.ready && "
                      "(setsid node /tmp/giga-captcha.js </dev/null >/tmp/giga-captcha.log 2>&1 &) && "
                      "i=0; until [ -f /tmp/giga-captcha.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                      "[ -f /tmp/giga-captcha.ready ] || { tail -c 300 /tmp/giga-captcha.log; exit 1; }", timeout_ms=30000)
        c = _Cdp(cdp)
        t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
        s = a.get("sessionId")
        if not s:
            raise Fail(f"no session on a new tab: {t} {a}")
        t0 = clock()
        c.call("Page.navigate", {"url": f"http://localhost:{PORT}/"}, session=s, timeout=30)
        while clock() - t0 < within_s:
            time.sleep(1)
            if _token(c, s):
                return (clock() - t0) * 1000
        return None
    finally:
        if c:
            c.close()
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)

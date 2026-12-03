"""Browsers with restricted CDP: what a holder of the CDP URL can and cannot do.

A browser created with `cdp_access: "restricted"` passes every CDP connection through a filter in
its guest (apps/api/src/browsers/guest/cdp-filter.cjs). The heavy check creates one, has a page
server inside the guest set an httpOnly session cookie, loads it through the CDP URL as an agent
would, and asserts that every cookie read is refused, that the cookie never appears in any CDP
message, and that page work (script, screenshot, input) still answers; then that the mode
survives a pause and resume. The light check asserts the create's contract without making a
browser: the field takes "restricted" and refuses any other value by name.
"""
import base64
import contextlib
import json
import os
import time

from checks_browsers import FLAG, FLAG_OPEN_S, _Cdp, _operator_key, _set_flag, browsers_on, failure_metric
from core import Fail, Skip, check

REFUSED = 'cdp_access "restricted"'
PORT = 18125

# Runs in the guest as root, detached: one page on 127.0.0.1 that sets an httpOnly session cookie.
_SERVER = r"""
const http = require('http');
const secret = process.argv[2];
http.createServer((q, r) => {
  r.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=' + secret + '; HttpOnly; Path=/' });
  r.end('<title>giga</title><button id=b onclick="this.textContent=\'clicked\'">go</button><form method=post action=/login><input name=password value=' + secret + '></form>');
}).listen(%d, '127.0.0.1');
setTimeout(() => process.exit(0), 300000);
""" % PORT


@contextlib.contextmanager
def _namespace_on(ctx):
    """The /v1/browsers namespace on for the check, without waiting for a template (the light check
    makes no browser). Off with an operator credential: on, then back. Off without one: Skip."""
    code, _, _ = ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)
    if code != 404:
        yield
        return
    key = _operator_key(ctx)
    if not key:
        raise Skip("browsers are switched off on this target and it gives no operator credential to switch them on")
    old = _set_flag(ctx, key, True)
    try:
        end = time.monotonic() + FLAG_OPEN_S
        while ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)[0] == 404:
            if time.monotonic() > end:
                raise Fail(f"{FLAG} is on but /v1/browsers still answers 404 after {FLAG_OPEN_S} s")
            time.sleep(2)
        yield
    finally:
        _set_flag(ctx, key, bool(old) if isinstance(old, bool) else False)


@check("browsers.restricted_cdp_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_restricted_cdp_contract(ctx):
    with _namespace_on(ctx), failure_metric(ctx):
        # Both are refused by the body check, before anything is made.
        code, b, _ = ctx.req("POST", "/v1/browsers", {"cdp_access": "open"}, retry_503=False)
        err = str(b.get("error") if isinstance(b, dict) else b)
        if code != 400 or not err.startswith("cdp_access:") or "restricted" not in err:
            raise Fail(f"cdp_access \"open\" -> {code}: {err[:160]} (want 400 naming cdp_access and its values)")
        code, b, _ = ctx.req("POST", "/v1/browsers", {"cdp_access": "restricted", "fingerprint": {"country": "XX"}}, retry_503=False)
        err = str(b.get("error") if isinstance(b, dict) else b)
        if code != 400 or "cdp_access" in err or "fingerprint" not in err:
            raise Fail(f"cdp_access \"restricted\" with a bad fingerprint -> {code}: {err[:160]} (want 400 for the fingerprint only)")
        ctx.metric("contract", "restricted accepted, any other value refused by name")


def _create(ctx):
    """A restricted browser, its sandbox adopted at once: the create's answer. A 503 while the
    current template builds is waited out (the create starts that build)."""
    ctx.reserve()
    end = time.monotonic() + 600
    while True:
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-rcdp-{os.urandom(4).hex()}", "cdp_access": "restricted"},
                                timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable" and time.monotonic() < end:
            time.sleep(15)
            continue
        break
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the current browser template did not become ready in 600 s")
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
        raise Fail(f"create -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
    return made


def _refused(answer):
    return isinstance(answer, dict) and REFUSED in str((answer.get("error") or {}).get("message", ""))


@check("browsers.restricted_cdp", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restricted_cdp(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        made = _create(ctx)
        bid, sid = made["id"], made["sandbox_id"]
        try:
            if made.get("cdp_access") != "restricted":
                raise Fail(f"the create's answer says cdp_access={made.get('cdp_access')!r}")
            secret = os.urandom(12).hex()
            script = base64.b64encode(_SERVER.encode()).decode()
            ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-rcdp.js && (nohup node /tmp/giga-rcdp.js {secret} >/dev/null 2>&1 &)", timeout_ms=30000)
            c = _Cdp(made["cdp_url"])
            target = c.call("Target.createTarget", {"url": "about:blank"})
            if not target:
                raise Fail("Target.createTarget got no answer through the restricted proxy")
            s = (c.call("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True}) or {}).get("sessionId")
            if not s:
                raise Fail("Target.attachToTarget got no session through the restricted proxy")
            for m in ("Page.enable", "Network.enable", "Runtime.enable"):
                c.call(m, session=s)
            for _ in range(2):  # the second load sends the cookie the first one set
                c.call("Page.navigate", {"url": f"http://127.0.0.1:{PORT}/"}, session=s)
                time.sleep(1.5)
            reads = {
                "Network.getAllCookies": c.call("Network.getAllCookies", session=s, error=True),
                "Network.getCookies": c.call("Network.getCookies", {"urls": [f"http://127.0.0.1:{PORT}/"]}, session=s, error=True),
                "Storage.getCookies": c.call("Storage.getCookies", error=True),
                "Page.navigate file://": c.call("Page.navigate", {"url": "file:///etc/hostname"}, session=s, error=True),
            }
            refused = sorted(k for k, v in reads.items() if _refused(v))
            ctx.metric("credential_reads_refused", f"{len(refused)}/{len(reads)}")
            if len(refused) != len(reads):
                raise Fail(f"not refused through the restricted proxy: {sorted(set(reads) - set(refused))}")
            page = c.call("Runtime.evaluate", {"expression": "JSON.stringify([1 + 1, document.cookie])", "returnByValue": True}, session=s)
            shot = c.call("Page.captureScreenshot", {"format": "jpeg", "quality": 50}, session=s) or {}
            click = c.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 5, "y": 5}, session=s, error=True)
            got = json.loads(((page or {}).get("result") or {}).get("value") or "null")
            ctx.metric("page_work", {"evaluate": got, "screenshot_bytes": len(shot.get("data", "")), "input_ok": click == {}})
            if not got or got[0] != 2 or secret in str(got[1]) or len(shot.get("data", "")) < 100 or click != {}:
                raise Fail(f"page work through the restricted proxy: evaluate={got!r} screenshot={len(shot.get('data', ''))} input={click!r}")
            leaked = [e.get("method") for e in c.events if secret in json.dumps(e)]
            ctx.metric("events_with_cookie", len(leaked))
            ctx.metric("events_seen", len(c.events))
            if leaked:
                raise Fail(f"the httpOnly cookie reached the client in {leaked}")
            c.sock.close()
            # The mode lives in the guest's root disk: a pause and a resume keep it.
            code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=120)
            if code != 200:
                raise Fail(f"pause -> {code}: {str(b)[:160]}")
            code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/resume", {}, timeout=240)
            if code != 200 or not isinstance(b, dict) or not b.get("cdp_url"):
                raise Fail(f"resume -> {code}: {str(b)[:160]}")
            again = _Cdp(b["cdp_url"]).call("Storage.getCookies", error=True)
            ctx.metric("refused_after_resume", _refused(again))
            if not _refused(again):
                raise Fail(f"after a pause and resume, Storage.getCookies -> {str(again)[:160]}")
        finally:
            code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if code != 200:
            raise Fail(f"delete -> {code}: {str(b)[:160]}")

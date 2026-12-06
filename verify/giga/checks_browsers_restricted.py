"""Browsers with restricted CDP: what a holder of the CDP URL can and cannot do.

A browser created with `cdp_access: "restricted"` passes every CDP connection through a filter in
its guest (apps/api/src/browsers/guest/cdp-filter.cjs). The heavy check creates one, has a page
server inside the guest set an httpOnly session cookie, loads it through the CDP URL as an agent
would, and asserts that every cookie read is refused, that the cookie never appears in any CDP
message, and that page work (script, screenshot, input) still answers; then that the guest's
Chromium runs under the restricted policy (a page that sends itself to Chromium's DevTools port
gets the blocked page, seen from inside the guest), and that the mode survives a pause and
resume. A restricted browser's Chromium cannot reach its guest's own loopback or addresses, so the
page server is reached on the sandbox's public preview URL, as any site on the web is. The light check asserts the create's contract without making a
browser: the field takes "restricted" and refuses any other value by name.
"""
import base64
import contextlib
import json
import os
import time

from checks_browsers import FLAG, FLAG_OPEN_S, _Cdp, _operator_key, _public_site, _set_flag, browsers_on, failure_metric
from core import Fail, Skip, check

REFUSED = 'cdp_access "restricted"'
PORT = 18125

# Runs in the guest as root, detached: one page that sets an httpOnly session cookie.
_SERVER = r"""
const http = require('http');
const secret = process.argv[2];
http.createServer((q, r) => {
  r.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=' + secret + '; HttpOnly; Path=/' });
  r.end('<title>giga</title><button id=b onclick="this.textContent=\'clicked\'">go</button><form method=post action=/login><input name=password value=' + secret + '></form>');
}).listen(%d, '0.0.0.0', () => require('fs').writeFileSync('/tmp/giga-rcdp.ready', ''));
setTimeout(() => process.exit(0), 300000);
""" % PORT

# Runs in the guest as root, straight on Chromium's DevTools port (as the guest's own tools do, not
# through the filter): a tab on the page server sends itself to that port, as any page script can.
# The managed policy must show the blocked page there, never the port's JSON.
_POLICY_PROBE = r"""
(async () => {
  const v = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  const w = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r) => { w.onopen = r; });
  let id = 0; const pend = new Map();
  w.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id) pend.get(x.id)?.(x); };
  const call = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { result: { targetId } } = await call('Target.createTarget', { url: process.argv[1] });
  const { result: { sessionId: s } } = await call('Target.attachToTarget', { targetId, flatten: true });
  await sleep(1500);
  await call('Runtime.evaluate', { expression: "location.href = 'http://127.0.0.1:9222/json/version'" }, s);
  await sleep(1500);
  const doc = await call('Runtime.evaluate', { expression: 'location.href + " " + document.body.innerText', returnByValue: true }, s);
  await call('Target.closeTarget', { targetId });
  const t = String((doc.result && doc.result.result && doc.result.result.value) || '');
  console.log(JSON.stringify({ blocked: t.startsWith('chrome-error://'), devtools_json: t.includes('webSocketDebuggerUrl') }));
  process.exit(0);
})();
"""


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
    """A restricted browser: page work through the proxy on a public site (checks_browsers._public_site, which
    skips where the target cannot reach its own previews), and nothing of the guest reachable."""
    with browsers_on(ctx), failure_metric(ctx):
        made = _create(ctx)
        bid, sid = made["id"], made["sandbox_id"]
        try:
            if made.get("cdp_access") != "restricted":
                raise Fail(f"the create's answer says cdp_access={made.get('cdp_access')!r}")
            secret = os.urandom(12).hex()
            script = base64.b64encode(_SERVER.encode()).decode()
            # setsid: the server outlives the exec session that starts it (a plain background job is
            # ended with the session, and every load below then lands on chrome-error://). Then wait
            # until it listens: it writes the ready file from its listen callback.
            out, _, _ = ctx.exec(sid, f"rm -f /tmp/giga-rcdp.ready && echo {script} | base64 -d > /tmp/giga-rcdp.js"
                                 f" && (setsid node /tmp/giga-rcdp.js {secret} </dev/null >/tmp/giga-rcdp.out 2>&1 &)"
                                 " && i=0; until [ -f /tmp/giga-rcdp.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done;"
                                 " [ -f /tmp/giga-rcdp.ready ] && echo up || (echo down; tail -c 400 /tmp/giga-rcdp.out)",
                                 timeout_ms=30000, check_rc=False)
            if "up" not in str(out).split():
                raise Fail(f"the guest's page server is not listening on {PORT}: {str(out)[:300]}")
            site = _public_site(ctx, sid, PORT) + "/"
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
                c.call("Page.navigate", {"url": site}, session=s)
                time.sleep(1.5)
            reads = {
                "Network.getAllCookies": c.call("Network.getAllCookies", session=s, error=True),
                "Network.getCookies": c.call("Network.getCookies", {"urls": [site]}, session=s, error=True),
                "Storage.getCookies": c.call("Storage.getCookies", error=True),
                "Page.navigate file://": c.call("Page.navigate", {"url": "file:///etc/hostname"}, session=s, error=True),
                # #3914 review: a page on Chromium's DevTools port could open file:// tabs through /json/new.
                "Page.navigate DevTools port": c.call("Page.navigate", {"url": "http://127.0.0.1:9222/json/version"}, session=s, error=True),
                "Target.createTarget loopback": c.call("Target.createTarget", {"url": f"http://127.0.0.1:{PORT}/"}, error=True),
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
                # Where the page went and why a load failed: the events say it, the refusal does not.
                went = [((e.get("params") or {}).get("frame") or {}).get("url") for e in c.events if e.get("method") == "Page.frameNavigated"]
                lost = [(e.get("params") or {}).get("errorText") for e in c.events if e.get("method") == "Network.loadingFailed"]
                raise Fail(f"page work through the restricted proxy: evaluate={got!r} screenshot={len(shot.get('data', ''))} input={click!r}"
                           f" · navigated {went[-4:]} · load errors {lost[-4:]}")
            leaked = [e.get("method") for e in c.events if secret in json.dumps(e)]
            ctx.metric("events_with_cookie", len(leaked))
            ctx.metric("events_seen", len(c.events))
            if leaked:
                raise Fail(f"the httpOnly cookie reached the client in {leaked}")
            c.sock.close()
            probe = base64.b64encode(_POLICY_PROBE.encode()).decode()
            out, _, _ = ctx.exec(sid, f"echo {probe} | base64 -d > /tmp/giga-rcdp-policy.js && node /tmp/giga-rcdp-policy.js {site}", timeout_ms=45000)
            try:
                policy = json.loads(out.strip().splitlines()[-1])
            except (ValueError, IndexError):
                raise Fail(f"the in-guest policy probe printed {out[:160]!r}")
            ctx.metric("devtools_port_page_blocked", policy)
            if not policy.get("blocked") or policy.get("devtools_json"):
                raise Fail(f"a page that sent itself to Chromium's DevTools port was not blocked by the restricted policy: {policy}")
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

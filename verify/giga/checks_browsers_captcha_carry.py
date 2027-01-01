"""Browser CAPTCHA solving: a solve whose page loads itself again is not thrown away, nor paid for twice.

The carry is off by default (browsers.captcha_carry); the check grants it to its org (limits.org_overrides[org].captchaCarry)
with captchaSolving, the click off, and proves the create's agent config carries it. A browser with captcha "auto" opens a sign-in form with Cloudflare's always-interactive Turnstile test
widget, served from inside its own guest on localhost; the page loads itself again once, 0.9 s after it loaded (a site's
own reload, or a redirect back to its form), while the agent's solve is under way: the release lane's stub solver
(127.0.0.1:18090) has a token 1.5 s after the task is made. The token is bound to the widget's sitekey and host, not to
the document, so the agent puts the one solve into the same widget on the reloaded document. GET /v1/browsers/:id/captcha
must show exactly one Turnstile solve, solved, with no page_navigated code, and the reloaded document's field must hold
the stub's token (before: the solve was dropped as page_navigated and a second one was paid for the same widget). The
client only navigates. Only the lanes (`--target lane` or `lane-ns`, core.NO_PREVIEW_ROUTE's names) run the stub. On any
other target the solver is a real one, which refuses Cloudflare's test sitekeys: there the check asserts the refusals
reach the agent as coded failures, free. $0 either way (max_solves 2 bounds a real solver that would solve it).
"""
import base64
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import SETTLE_S, _create_with_click, _granted, _report
from core import NO_PREVIEW_ROUTE, Fail, check, clock

PORT = 18126
RELOAD_MS = 900
STUB_TOKEN = "STUB.LANE.TOKEN."
_PAGE_SERVER = r"""
const http = require('http'), fs = require('fs');
const page = '<!doctype html><html><head><title>Sign in</title>'
  + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>'
  + '<body><form><input name="user"><div class="cf-turnstile" data-sitekey="3x00000000000000000000FF" data-callback="onTok"></div></form>'
  + '<script>window.onTok = function (t) { window.__tok = t; };'
  + 'if (!sessionStorage.reloaded) setTimeout(function () { sessionStorage.reloaded = "1"; location.reload(); }, RELOAD_MS);</script></body></html>';
http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); })
  .listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-carry.ready', 'ok'));
""".replace("RELOAD_MS", str(RELOAD_MS)).replace("PORT", str(PORT))
# The reloaded document's Turnstile field (empty on the first document, or before the token is in).
TOKEN_JS = ("(performance.getEntriesByType('navigation')[0] || {}).type === 'reload'"
            " ? ((document.querySelector('input[name=\"cf-turnstile-response\"]') || {}).value || '') : ''")
_CARRIED = "grep -ac 'a solve whose page went away put into the same widget on the next page' /var/log/pt-app.log || true"
# The agent's config says whether the create turned the carry on (root's, 0600; only the count is read, never the token).
_CARRY_ON = "grep -c '\"carry\":true' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"


def _create_with_carry(ctx, captcha):
    """A running browser (click off) whose agent's config has the carry: the grant reaches every control-plane node within
    a config refresh, so a create before it is deleted and made again. (id, sandbox, cdp url)."""
    end = clock() + SETTLE_S
    while True:
        bid, sid, cdp = _create_with_click(ctx, False, captcha)
        if ctx.exec(sid, _CARRY_ON)[0].strip() not in ("", "0"):
            return bid, sid, cdp
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if clock() > end:
            raise Fail(f"captchaCarry granted, but a create's agent config still has no carry after {SETTLE_S} s")
        time.sleep(3)


def _serve(ctx, sid):
    script = base64.b64encode(_PAGE_SERVER.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-carry.js && rm -f /tmp/giga-carry.ready && "
                  "(setsid node /tmp/giga-carry.js </dev/null >/tmp/giga-carry.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-carry.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-carry.ready ] || { tail -c 300 /tmp/giga-carry.log; exit 1; }", timeout_ms=30000)


@check("browsers.captcha_solve_survives_reload", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_solve_survives_reload(ctx):
    """A page that loads itself again while its Turnstile is solved gets the one solve on its new document: one solve, not two, none dropped."""
    lane = ctx.t.name in NO_PREVIEW_ROUTE
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": False, "captchaCarry": True}):
            bid, sid, cdp = _create_with_carry(ctx, {"solve": "auto", "max_solves": 2})
            try:
                _serve(ctx, sid)
                c = _Cdp(cdp)
                token = ""
                try:
                    t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
                    a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
                    s = a.get("sessionId")
                    if not s:
                        raise Fail(f"no session on a new tab: {t} {a}")
                    t0 = clock()
                    c.call("Page.navigate", {"url": f"http://localhost:{PORT}/reloads"}, session=s, timeout=30)
                    end = clock() + (25 if lane else 15)
                    while not token.startswith(STUB_TOKEN) and clock() < end:
                        r = c.call("Runtime.evaluate", {"expression": TOKEN_JS, "returnByValue": True}, session=s)
                        token = str((((r or {}).get("result") or {}).get("value")) or "")
                        if not token.startswith(STUB_TOKEN):
                            time.sleep(0.25)
                    ms = round((clock() - t0) * 1000)
                finally:
                    c.close()
                # A second solve, were one asked, is asked by now; then every solve asked has ended (settled or refused).
                time.sleep(4)
                rep, solves, end = {}, [], clock() + 30
                while clock() < end:
                    rep = _report(ctx, bid)
                    solves = [x for x in rep.get("solves", []) if x.get("type") == "turnstile"]
                    if not any(x.get("status") == "pending" for x in solves):
                        break
                    time.sleep(1)
                if not lane:
                    # A real solver refuses the test sitekey: each ask is a coded failure, free; the timing is the lane's.
                    if not solves or any(x.get("status") != "failed" or not x.get("code") or x.get("price_usd") != 0 for x in solves):
                        raise Fail(f"the real solver's refusals did not end as free coded failures: {str(solves)[:300]}")
                    ctx.metric("browsers_captcha_carry_real_solver", f"{len(solves)} refused free ({solves[0].get('code')}); the carry is the lane's")
                    return
                if not token.startswith(STUB_TOKEN):
                    raise Fail(f"the reloaded page's Turnstile field never got the stub's token within 25 s (read {token[:24]!r}): {str(solves)[:300]}")
                if len(solves) != 1:
                    raise Fail(f"{len(solves)} Turnstile solves for one widget whose page loaded itself again, not 1: {str(solves)[:300]}")
                if solves[0].get("status") != "solved" or solves[0].get("code"):
                    raise Fail(f"the one solve is not a used solve: {str(solves[0])[:200]}")
                carried = ctx.exec(sid, _CARRIED)[0].strip() not in ("", "0")
                ctx.time("browsers_captcha_reload_token", ms)
                ctx.metric("browsers_captcha_carry_path", "the solve answered after the reload and was carried" if carried else "the solve was asked on the reloaded page")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)

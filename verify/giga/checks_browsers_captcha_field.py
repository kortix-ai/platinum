"""Browser CAPTCHA solving: a reCAPTCHA v2 token that answers before its widget drew its response field goes into that field.

On Google's demo page the widget's markup is in the page from the start, and reCAPTCHA's script draws its response field a
moment later. The solver at times answers in under a second there: on Prod us-east (2026-12-10/11), 5 of 50 visits got
such an answer, and each kept an empty field to the client's 120 s deadline. Without the carry (browsers.captcha_carry,
off by default) the agent wrote that token into no field, and the widget was done for that page. Now it waits for the
field on the same document.

A browser with captcha "auto" (click and carry off) opens a form shaped like that page, served from inside its own guest
on localhost: a reCAPTCHA v2 widget's markup, a reCAPTCHA script that loads, and the response field drawn DRAW_MS after
load. The release lane's stub solver (127.0.0.1:18090) has a token 1.5 s after the task is made, well before the field.
The field must hold the stub's token, and GET /v1/browsers/:id/captcha must show one reCAPTCHA v2 solve, solved, with no
page_navigated code (before: the field stayed empty). The client only navigates and reads the field. Only the lanes
(`--target lane` or `lane-ns`, core.NO_PREVIEW_ROUTE's names) run the stub. On any other target the solver is a real one,
which refuses the made-up sitekey: there the check asserts the agent asked for a solve and the refusal reaches it as a
coded failure, free (skipped when the real solver has not ended it within REAL_S). $0 either way (max_solves 1).
"""
import base64
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import SETTLE_S, _create_with_click, _granted, _report
from core import NO_PREVIEW_ROUTE, Fail, Skip, check, clock

PORT = 18132
DRAW_MS = 8000
REAL_S = 90
SITEKEY = "6LgigaFIELDgigaFIELDgigaFIELDgiga0000000"
STUB_TOKEN = "STUB.LANE.TOKEN."
_PAGE_SERVER = r"""
const http = require('http'), fs = require('fs');
const page = '<!doctype html><html><head><title>Sign in</title></head><body><form><input name="user">'
  + '<div class="g-recaptcha" data-sitekey="SITEKEY"></div></form><script src="/recaptcha/api.js"></script>'
  + '<script>setTimeout(function () { var f = document.createElement("textarea"); f.name = "g-recaptcha-response";'
  + ' f.id = "g-recaptcha-response"; document.querySelector(".g-recaptcha").appendChild(f); }, DRAW_MS);</script></body></html>';
http.createServer((req, res) => {
  if (req.url.startsWith('/recaptcha/api.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(''); }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
}).listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-rcfield.ready', 'ok'));
""".replace("SITEKEY", SITEKEY).replace("DRAW_MS", str(DRAW_MS)).replace("PORT", str(PORT))
FIELD_JS = "(document.querySelector('textarea[name=\"g-recaptcha-response\"]') || {}).value || ''"
# The agent's own line when a token waited for its widget's field (guest/captcha-agent.cjs work).
_WAITED = "grep -ac \"for its widget's field (drawn)\" /var/log/pt-app.log || true"
# The agent's config says whether the create turned the carry on (root's, 0600; only the count is read, never the token).
_CARRY_ON = "grep -c '\"carry\":true' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"


def _create_without_carry(ctx, captcha):
    """A running browser (click off) whose agent's config has no carry: the grant reaches every control-plane node within
    a config refresh, so a create before it is deleted and made again. (id, sandbox, cdp url)."""
    end = clock() + SETTLE_S
    while True:
        bid, sid, cdp = _create_with_click(ctx, False, captcha)
        if ctx.exec(sid, _CARRY_ON)[0].strip() in ("", "0"):
            return bid, sid, cdp
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if clock() > end:
            raise Fail(f"captchaCarry false granted, but a create's agent config still has the carry after {SETTLE_S} s")
        time.sleep(3)


def _serve(ctx, sid):
    script = base64.b64encode(_PAGE_SERVER.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-rcfield.js && rm -f /tmp/giga-rcfield.ready && "
                  "(setsid node /tmp/giga-rcfield.js </dev/null >/tmp/giga-rcfield.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-rcfield.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-rcfield.ready ] || { tail -c 300 /tmp/giga-rcfield.log; exit 1; }", timeout_ms=30000)


@check("browsers.captcha_recaptcha_token_waits_for_field", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_recaptcha_token_waits_for_field(ctx):
    """A reCAPTCHA v2 solve that answers before its widget drew its response field goes into that field once it is drawn (carry off)."""
    lane = ctx.t.name in NO_PREVIEW_ROUTE
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": False, "captchaCarry": False}):
            bid, sid, cdp = _create_without_carry(ctx, {"solve": "auto", "max_solves": 1})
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
                    c.call("Page.navigate", {"url": f"http://localhost:{PORT}/signin"}, session=s, timeout=30)
                    end = clock() + (25 if lane else 15)
                    while not token and clock() < end:
                        r = c.call("Runtime.evaluate", {"expression": FIELD_JS, "returnByValue": True}, session=s)
                        token = str((((r or {}).get("result") or {}).get("value")) or "")
                        if not token:
                            time.sleep(0.25)
                    ms = round((clock() - t0) * 1000)
                finally:
                    c.close()
                rep, solves, end = {}, [], clock() + (10 if lane else REAL_S)
                while clock() < end:
                    rep = _report(ctx, bid)
                    solves = [x for x in rep.get("solves", []) if x.get("type") == "recaptcha_v2"]
                    if solves and not any(x.get("status") == "pending" for x in solves):
                        break
                    time.sleep(1)
                if not lane:
                    # A real solver refuses the made-up sitekey: a coded failure, free; the timing is the lane's.
                    if not solves:
                        raise Fail(f"the agent asked no reCAPTCHA v2 solve for the widget within {REAL_S} s: {str(rep)[:300]}")
                    if any(x.get("status") == "pending" for x in solves):
                        raise Skip(f"the real solver had not ended its solve of the made-up sitekey within {REAL_S} s; the field wait is the lane's")
                    if any(x.get("status") != "failed" or not x.get("code") or x.get("price_usd") != 0 for x in solves):
                        raise Fail(f"the real solver's refusal did not end as a free coded failure: {str(solves)[:300]}")
                    ctx.metric("browsers_captcha_field_real_solver", f"{len(solves)} refused free ({solves[0].get('code')}); the field wait is the lane's")
                    return
                if not token.startswith(STUB_TOKEN):
                    raise Fail(f"the widget's response field, drawn {DRAW_MS} ms after load, never got the stub's token within 25 s "
                               f"(read {token[:24]!r}): {str(solves)[:300]}")
                if len(solves) != 1:
                    raise Fail(f"{len(solves)} reCAPTCHA v2 solves for one widget, not 1: {str(solves)[:300]}")
                if solves[0].get("status") != "solved" or solves[0].get("code"):
                    raise Fail(f"the one solve is not a used solve: {str(solves[0])[:200]}")
                waited = ctx.exec(sid, _WAITED)[0].strip() not in ("", "0")
                ctx.time("browsers_captcha_late_field_token", ms)
                ctx.metric("browsers_captcha_field_path", "the token answered before the field and waited for it" if waited
                           else "the solve answered after the field was drawn")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)

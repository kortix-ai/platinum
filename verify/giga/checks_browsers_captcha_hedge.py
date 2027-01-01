"""Browser CAPTCHA solving, hedged (the org's captchaHedge grant): one solve, several solver tasks.

With hedging on for the org, a reCAPTCHA v2 solve starts the hedge's task count for that type (2 by default) tasks
with the solver for the one widget and takes the first answer (browsers/captcha.ts askSolve, followHedged). The org is
billed one solve. The point is speed: the solver's time to answer one task varies a lot from task to task, so the first of
two comes sooner than one does (Google's demo, 30 paired trials, 2026-12-25: 1.14 s sooner on average, SE 0.44).

A browser with captcha "auto" (click and carry off) opens a form with a reCAPTCHA v2 widget and its response field, served
from inside its own guest on localhost. The grant reaches every control-plane node within a config refresh (SETTLE_S), so
the check waits that long after it. On the release lanes (`--target lane` or `lane-ns`, core.NO_PREVIEW_ROUTE's names)
the stub solver answers every task 1.5 s after it is made: the field must hold the stub's token, and
GET /v1/browsers/:id/captcha must show exactly one reCAPTCHA v2 solve, solved, at one solve's price (the price of the
same solve with hedging off, read from a first browser). On any other target the solver is a real one, which refuses the
made-up sitekey: every task refused must end as one coded failure, free (skipped when the real solver has not ended it
within REAL_S). The check cannot see how many tasks the solver got (the tenant's report has one row per solve, by
design), so this check passes with hedging or without it: that the second task is asked and followed is the API's
integration test (captcha.int.test.ts, "a hedged solve"), which fails without the change.
"""
import base64
import time

from checks_browsers import _Cdp, _operator_key, browsers_on, failure_metric
from checks_browsers_captcha_click import _create_with_click, _granted, _report
from core import NO_PREVIEW_ROUTE, Fail, Skip, check, clock

PORT = 18134
REAL_S = 90
SETTLE_S = 25  # app_config refreshes every ~20 s on every control-plane node; the hedge is read at each solve there
SITEKEY = "6LgigaHEDGEgigaHEDGEgigaHEDGEgigaHE0000000"
STUB_TOKEN = "STUB.LANE.TOKEN."
_PAGE_SERVER = r"""
const http = require('http'), fs = require('fs');
const page = '<!doctype html><html><head><title>Sign in</title></head><body><form><input name="user">'
  + '<div class="g-recaptcha" data-sitekey="SITEKEY"><textarea name="g-recaptcha-response" id="g-recaptcha-response"></textarea></div>'
  + '</form><script src="/recaptcha/api.js"></script></body></html>';
http.createServer((req, res) => {
  if (req.url.startsWith('/recaptcha/api.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(''); }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
}).listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-rchedge.ready', 'ok'));
""".replace("SITEKEY", SITEKEY).replace("PORT", str(PORT))
FIELD_JS = "(document.querySelector('textarea[name=\"g-recaptcha-response\"]') || {}).value || ''"


def _serve(ctx, sid):
    script = base64.b64encode(_PAGE_SERVER.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-rchedge.js && rm -f /tmp/giga-rchedge.ready && "
                  "(setsid node /tmp/giga-rchedge.js </dev/null >/tmp/giga-rchedge.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-rchedge.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-rchedge.ready ] || { tail -c 300 /tmp/giga-rchedge.log; exit 1; }", timeout_ms=30000)


def _visit(ctx, lane):
    """One browser opens the form; (field value, the browser's reCAPTCHA v2 solves, ms to the token or None)."""
    bid, sid, cdp = _create_with_click(ctx, False, {"solve": "auto", "max_solves": 1})
    try:
        _serve(ctx, sid)
        c = _Cdp(cdp)
        token, ms = "", None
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
            ms = round((clock() - t0) * 1000) if token else None
        finally:
            c.close()
        rep, solves, end = {}, [], clock() + (10 if lane else REAL_S)
        while clock() < end:
            rep = _report(ctx, bid)
            solves = [x for x in rep.get("solves", []) if x.get("type") == "recaptcha_v2"]
            if solves and not any(x.get("status") == "pending" for x in solves):
                break
            time.sleep(1)
        if not solves:
            raise Fail(f"the agent asked no reCAPTCHA v2 solve for the widget: {str(rep)[:300]}")
        return token, solves, ms
    finally:
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


@check("browsers.captcha_hedged_solve", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_hedged_solve(ctx):
    """With hedging on for the org, a reCAPTCHA v2 solve still fills the widget's field and is one solve billed once."""
    lane = ctx.t.name in NO_PREVIEW_ROUTE
    with browsers_on(ctx), failure_metric(ctx):
        base = {"captchaSolving": True, "captchaClick": False, "captchaCarry": False}
        price = None
        if lane:
            with _granted(ctx, {**base, "captchaHedge": False}):
                time.sleep(SETTLE_S)
                _, one, _ = _visit(ctx, lane)
                if len(one) != 1 or one[0].get("status") != "solved":
                    raise Fail(f"the baseline solve with hedging off is not one used solve: {str(one)[:300]}")
                price = one[0].get("price_usd")
        with _granted(ctx, {**base, "captchaHedge": True}):
            time.sleep(SETTLE_S)
            token, solves, ms = _visit(ctx, lane)
        if not lane:
            if any(x.get("status") == "pending" for x in solves):
                raise Skip(f"the real solver had not ended its solve of the made-up sitekey within {REAL_S} s")
            if len(solves) != 1 or solves[0].get("status") != "failed" or not solves[0].get("code") or solves[0].get("price_usd") != 0:
                raise Fail(f"the real solver's refusal of every task did not end as one free coded failure: {str(solves)[:300]}")
            ctx.metric("browsers_captcha_hedge_real_solver", f"refused free ({solves[0].get('code')}); the answer path is the lane's")
            return
        if not token.startswith(STUB_TOKEN):
            raise Fail(f"the widget's response field never got the stub's token within 25 s (read {token[:24]!r}): {str(solves)[:300]}")
        if len(solves) != 1:
            raise Fail(f"{len(solves)} reCAPTCHA v2 solves for one widget, not 1: {str(solves)[:300]}")
        if solves[0].get("status") != "solved" or solves[0].get("code"):
            raise Fail(f"the one solve is not a used solve: {str(solves[0])[:200]}")
        if solves[0].get("price_usd") != price:
            raise Fail(f"a hedged solve was charged {solves[0].get('price_usd')}, not one solve's {price}")
        ctx.time("browsers_captcha_hedged_token", ms)


def _org_patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    return code, b if isinstance(b, dict) else {"raw": str(b)[:200]}


@check("browsers.captcha_hedge_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_captcha_hedge_switch(ctx):
    """Hedged solves' per-org switch: captchaHedge is set and read back, a non-boolean is refused, the old value comes back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: hedged solves are turned on per org by an override")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    code, r = _org_patch(ctx, admin, org, {"set": {"captchaHedge": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{captchaHedge: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("captchaHedge")
    try:
        if (r.get("entry") or {}).get("captchaHedge") is not True:
            raise Fail(f"the org's override entry does not read captchaHedge true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _org_patch(ctx, admin, org, {"set": {"captchaHedge": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean captchaHedge was not refused: {code} {str(bad)[:200]}")
    finally:
        patch = {"set": {"captchaHedge": old}} if isinstance(old, bool) else {"unset": ["captchaHedge"]}
        code, back = _org_patch(ctx, admin, org, patch)
        if code != 200 or not back.get("ok"):
            raise Fail(f"the org override captchaHedge was not restored: {code} {str(back)[:200]}")
        if (back.get("entry") or {}).get("captchaHedge") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads captchaHedge={(back.get('entry') or {}).get('captchaHedge')!r}, not {old!r}")

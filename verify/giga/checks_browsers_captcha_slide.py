"""Browser CAPTCHA slide rung: a browser with captcha "auto" gets past DataDome's "slide right" CAPTCHA by itself.

A browser serves, from inside its own guest, a page shaped like DataDome's block as it answered Yelp on Dev
(2026-12-07): answered 403 with DataDome's headers and its inline `var dd={...}` naming its CAPTCHA host, and a frame
on that host (localhost:PORT, the page being on 127.0.0.1:PORT: another site, so an out-of-process frame) that runs a
device check first (/interstitial/) and moves on to the CAPTCHA (/captcha/): a slider with no picture. The frame tells
the page it passed only for a trusted drag of the handle onto the target (pointer events with isTrusted, at least 10
moves and 300 ms); the page then takes a cookie and loads again, answered 200 "welcome". No third party: the page,
the frame and the clearance are the guest's own.

A CDP client that only navigates and reads the title (no input, never Runtime.enable) must see "welcome" within 45 s
from a browser whose org has the slide (limits.org_overrides[org].captchaSlide, with captchaSolving), with one free
datadome passed row in GET /v1/browsers/:id/captcha; and still DataDome's page after 20 s, with no datadome row, from
one whose org has only captchaSolving.
"""
import base64
import contextlib
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import _granted, _report, _title
from core import Fail, Skip, check, clock

PORT = 18126
SETTLE_S = 90  # app_config refreshes every ~20 s on every control-plane node: a create before that has no slide
_SITE = r"""
const http = require('http'), fs = require('fs'), P = PORT;
const captcha = '<!doctype html><html><head><title>DataDome CAPTCHA</title><style>body{margin:0;font:14px sans-serif}'
  + '.sliderContainer{position:relative;width:280px;height:40px;margin:80px auto}.sliderbg{position:absolute;inset:0;border:1px solid #ddd;border-radius:10px}'
  + '.slider{position:absolute;top:0;left:0;width:63px;height:40px;background:#f7f7f7;border:1.5px solid #45494c;border-radius:10px;box-sizing:border-box;touch-action:none}'
  + '.sliderTarget{position:absolute;top:0;left:222px;width:63px;height:40px;border:1.5px solid #888;border-radius:10px;box-sizing:border-box}</style></head><body>'
  + '<div class="captcha__puzzle"><canvas width="280" height="0"></canvas><canvas class="block" width="280" height="0"></canvas></div>'
  + '<div class="sliderContainer"><div class="sliderbg"></div><div class="sliderTarget"></div><div class="slider"><span class="sliderIcon">&rarr;</span></div>'
  + '<div class="sliderText" style="padding-top:44px;text-align:center">Slide right to secure your access</div></div><script>'
  + 'const h=document.querySelector(".slider");let d=null,m=0,u=0;'
  + 'h.addEventListener("pointerdown",(e)=>{if(!e.isTrusted){u++;return;}d={x:e.clientX,t:performance.now()};m=0;h.setPointerCapture(e.pointerId);});'
  + 'h.addEventListener("pointermove",(e)=>{if(!d)return;if(!e.isTrusted)u++;if(e.buttons===1)m++;h.style.left=Math.max(0,Math.min(222,e.clientX-d.x))+"px";});'
  + 'h.addEventListener("pointerup",(e)=>{if(!d)return;const dx=e.clientX-d.x,ms=performance.now()-d.t;'
  + 'const ok=e.isTrusted&&!u&&Math.abs(dx-222)<=12&&m>=10&&ms>=300;parent.postMessage({dd:{ok,dx,moves:m}},"*");d=null;});</script></body></html>';
const check = (q) => '<!doctype html><title>check</title><p>Verifying the device...</p><script>setTimeout(()=>location.replace("/captcha/?' + q + '"),1500)</script>';
const page = '<!doctype html><html><head><title>giga.example</title></head><body style="margin:0"><p>Please enable JS and disable any ad blocker</p>'
  + "<script>var dd={'rt':'c','cid':'AHrl','hsh':'3BD2F1B4','t':'fe','s':46977,'e':'e1','host':'localhost:" + P + "','cookie':'k0yQ'}</script>"
  + '<iframe src="http://localhost:' + P + '/interstitial/?initialCid=AHrl&cid=k0yQ&t=fe&s=46977" style="width:100%;height:480px;border:0"></iframe>'
  + '<script>addEventListener("message",(e)=>{if(e.data&&e.data.dd&&e.data.dd.ok){document.cookie="ddgiga=1; path=/";location.reload();}});</script></body></html>';
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (s, b, h) => { res.writeHead(s, Object.assign({ 'content-type': 'text/html' }, h || {})); res.end(b); };
  if (u.pathname === '/interstitial/') return send(200, check(u.searchParams.toString()));
  if (u.pathname === '/captcha/') return send(200, captcha);
  if (/(^|;\s*)ddgiga=1/.test(req.headers.cookie || '')) return send(200, '<!doctype html><title>welcome</title><h1>welcome</h1>');
  send(403, page, { server: 'DataDome', 'x-datadome': 'protected' });
}).listen(P, '0.0.0.0', () => fs.writeFileSync('/tmp/giga-ddslide.ready', 'ok'));
""".replace("PORT", str(PORT))
# The agent's config says whether the create turned the slide on (root's, 0600; only the count is read, never the token).
_SLIDE_ON = "grep -c '\"slide\":true' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"


@check("browsers.captcha_datadome_slide", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_datadome_slide(ctx):
    """With captchaSlide the browser drags DataDome's "slide right" CAPTCHA itself and passes, free; without it nothing drags."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaSlide": True}):
            bid, sid, cdp = _create_with_slide(ctx, True)
            try:
                ms = _welcome_ms(ctx, sid, cdp, 45)
                if ms is None:
                    log = ctx.exec(sid, "grep -a 'captcha' /var/log/pt-app.log | grep -v watching | tail -4")[0].strip()
                    raise Fail(f"captchaSlide: DataDome's page was still there after 45 s, and the client never sent input: {log[-300:]}")
                ctx.time("browsers_captcha_datadome_slide_pass", ms)
                # The agent reports the pass once it has read the page that loaded again: shortly after "welcome".
                end, rep, passed = clock() + 20, {}, []
                while not passed and clock() < end:
                    rep = _report(ctx, bid)
                    passed = [s for s in rep.get("solves", []) if s.get("type") == "datadome" and s.get("status") == "passed"]
                    if not passed:
                        time.sleep(1)
                if not passed or rep.get("totals", {}).get("spend_usd") != 0 or rep.get("totals", {}).get("solved") != 0:
                    raise Fail(f"the slide's pass is not one free passed datadome row: {str(rep)[:300]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        with _granted(ctx, {"captchaSolving": True, "captchaSlide": False}):
            bid, sid, cdp = _create_with_slide(ctx, False)
            try:
                if _welcome_ms(ctx, sid, cdp, 20) is not None:
                    raise Fail("without captchaSlide DataDome's page passed: something else dragged its slider")
                rep = _report(ctx, bid)
                if any(s.get("type") == "datadome" for s in rep.get("solves", [])) or rep.get("totals", {}).get("spend_usd") != 0:
                    raise Fail(f"without captchaSlide a datadome row or a spend: {str(rep)[:300]}")
                ctx.metric("browsers_captcha_datadome_slide_without", "still DataDome's page after 20 s, $0")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _create_with_slide(ctx, want):
    """A running browser with captcha "auto" whose agent's config has the slide as `want`: the grant reaches every
    control-plane node within a config refresh, so a create before it is deleted and made again. (id, sandbox, cdp url)."""
    end = clock() + SETTLE_S
    while True:
        ctx.reserve()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-ddslide-{os.urandom(4).hex()}", "captcha": {"solve": "auto", "max_solves": 2}},
                                timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") in ("captcha_solving_unavailable", "browser_template_unavailable"):
            raise Skip(f"this target cannot make the browser: {made.get('code')}")
        if code == 400 and "Unrecognized key" in str(made):
            raise Skip("this target runs a control plane without CAPTCHA solving (it does not know the captcha field)")
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code == 403 and isinstance(made, dict) and made.get("code") == "captcha_solving_not_enabled" and clock() < end:
            time.sleep(3)
            continue
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
        on = ctx.exec(sid, _SLIDE_ON)[0].strip() not in ("", "0")
        if on == want:
            return made["id"], sid, made.get("cdp_url") or ""
        ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
        if clock() > end:
            raise Fail(f"captchaSlide={want} granted, but a create's agent config still says slide={on} after {SETTLE_S} s")
        time.sleep(3)


def _serve(ctx, sid):
    """The check's site, served in the guest on PORT (the page on 127.0.0.1, DataDome's frame on localhost)."""
    script = base64.b64encode(_SITE.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-ddslide.js && rm -f /tmp/giga-ddslide.ready && "
                  "(setsid node /tmp/giga-ddslide.js </dev/null >/tmp/giga-ddslide.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-ddslide.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-ddslide.ready ] || { tail -c 300 /tmp/giga-ddslide.log; exit 1; }", timeout_ms=30000)


def _welcome_ms(ctx, sid, cdp, within_s):
    """DataDome's block served in the guest, opened by a client that never sends input: ms until it is "welcome", or None."""
    _serve(ctx, sid)
    c = _Cdp(cdp)
    try:
        t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
        s = a.get("sessionId")
        if not s:
            raise Fail(f"no session on a new tab: {t} {a}")
        t0 = clock()
        c.call("Page.navigate", {"url": f"http://127.0.0.1:{PORT}/"}, session=s, timeout=30)
        while clock() - t0 < within_s:
            time.sleep(1)
            if _title(c, s) == "welcome":
                return (clock() - t0) * 1000
        return None
    finally:
        with contextlib.suppress(Exception):
            c.close()

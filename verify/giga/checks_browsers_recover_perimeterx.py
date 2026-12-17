"""First-page block recovery for PerimeterX's press-and-hold challenge without the exit ladder
(apps/api/src/browsers/blockRecovery.ts, guest/captcha-agent.cjs blockFacts px and classifyBlock perimeterx_block;
limits.org_overrides[org].browserBlockPerimeterX with browserBlockRecovery).

On Prod us-east (2026-12-16/17, the protected-sites bench, managed US exits, captcha auto, recovery and
browserBlockCloudflare granted, no ladder) the first visit of its PerimeterX site failed in 3 of 6 rounds: the challenge,
on an exit that site refused, stayed for 120 s; the second visit, a new browser on another exit, passed in 3-7 s 6 of 6.
Nothing here passes a press-and-hold, and without the ladder recovery never switched for it.

A managed-proxy browser with captcha "auto" opens a page served from inside its own guest, on a name of its own under
.localhost (new each run, so the org's per-host route memory of an earlier run never applies). The page answers its first
document load as PerimeterX's first-party integration answers a refused exit (403, its press-and-hold element, the page's
own config naming the app id, the client script from the site's own host under that id) and every later one with 200
"welcome", as a site that refuses one exit and serves the next would. No third-party site: the switch is the control
plane's real one (a race of fresh residential sessions, each checked before the push).

With the grant the client, which only navigates and reads the tab's title (no input, never Runtime.enable), sees
"welcome" within 60 s after one switch (GET /v1/browsers/:id/captcha totals.exit_moves = 1; the exit address moved).
With recovery and browserBlockCloudflare alone (no ladder) the page is still challenged 25 s on, and no exit was moved. A
target with no residential provider, or no operator credential to grant it, skips; browsers.recover_perimeterx_switch
checks the grant itself there.
"""
import base64
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import _granted, _report, _title
from core import Fail, Skip, check, clock

PORT = 18132
SETTLE_S = 90  # app_config refreshes every ~20 s on every control-plane node: a create before that has the old grants
# The challenge as PerimeterX's first-party integration serves it (its markers only; the app id is made up).
_CHALLENGE = (
    "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Access to this page has been denied</title></head>"
    "<body><div class=\"px-captcha-container\"><div class=\"px-captcha-header\">Before we continue...</div>"
    "<div class=\"px-captcha-message\">Press &amp; Hold to confirm you are<br>a human (and not a bot).</div>"
    "<div id=\"px-captcha\"></div></div>"
    "<script>window._pxVid = '';window._pxUuid = 'b3a1c2d4-0000-4000-8000-000000000000';window._pxAppId = 'PXgiga7x1q';"
    "window._pxHostUrl = '/giga7x1q/xhr';window._pxJsClientSrc = '/giga7x1q/init.js';window._pxFirstPartyEnabled = true;"
    "var script = document.createElement('script');script.src = '/giga7x1q/captcha/captcha.js?a=c&m=0';"
    "document.head.appendChild(script);</script></body></html>"
)
_SITE = r"""
const http = require('http'), fs = require('fs');
const CHALLENGE = Buffer.from('B64', 'base64').toString();
let loads = 0;
http.createServer((req, res) => {
  // Only the tab's own document loads count (not the favicon, not the challenge's script).
  if (req.headers['sec-fetch-dest'] === 'document') { loads++; fs.appendFileSync('/tmp/giga-pxchl.loads', loads + '\n'); }
  if (req.url.startsWith('/giga7x1q/')) { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(''); }
  if (loads >= 2) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>welcome</title><h1>welcome</h1>'); }
  res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache, no-store' });
  res.end(CHALLENGE);
}).listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-pxchl.ready', 'ok'));
""".replace("PORT", str(PORT)).replace("B64", base64.b64encode(_CHALLENGE.encode()).decode())
_PX_ON = "grep -c '\"recover_px\":true' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"
# The bench org's grants on Prod (recovery and Cloudflare's edge refusal, no ladder), with and without the new one.
_BASE = {"captchaSolving": True, "browserBlockRecovery": True, "browserBlockCloudflare": True, "browserBlockLadder": False}


@check("browsers.recover_perimeterx", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_recover_perimeterx(ctx):
    """With browserBlockPerimeterX a first page PerimeterX challenged is served from a new exit, by itself and without the
    ladder; with recovery and browserBlockCloudflare alone it stays challenged."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {**_BASE, "browserBlockPerimeterX": True}):
            bid, sid, cdp, exit0 = _create(ctx, True)
            try:
                ms = _served_ms(ctx, sid, cdp, 60)
                if ms is None:
                    raise Fail(f"with browserBlockPerimeterX the page was still challenged after 60 s ({_loads(ctx, sid)} loads, agent: {_agent_log(ctx, sid)})")
                ctx.time("browsers_recover_perimeterx_served", ms)
                moves = _report(ctx, bid).get("totals", {}).get("exit_moves")
                if moves != 1 or _loads(ctx, sid) != 2:
                    raise Fail(f"served, but after {moves} exit moves and {_loads(ctx, sid)} loads (want 1 and 2): {_agent_log(ctx, sid)}")
                code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
                now = ((b or {}).get("proxy") or {}).get("exit_ip") if code == 200 and isinstance(b, dict) else None
                if not now or now == exit0:
                    raise Fail(f"served after a switch, but the browser's exit is {now!r} (it was {exit0!r})")
                ctx.metric("browsers_recover_perimeterx_moves", moves)
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        with _granted(ctx, {**_BASE, "browserBlockPerimeterX": False}):
            bid, sid, cdp, _ = _create(ctx, False)
            try:
                if _served_ms(ctx, sid, cdp, 25) is not None:
                    raise Fail("without browserBlockPerimeterX the page was served: something took another exit for it")
                moves = _report(ctx, bid).get("totals", {}).get("exit_moves")
                if moves:
                    raise Fail(f"without browserBlockPerimeterX the browser took {moves} exit moves for the challenged page (want 0): {_agent_log(ctx, sid)}")
                ctx.metric("browsers_recover_perimeterx_without", "still challenged after 25 s, no switch")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _create(ctx, want):
    """A running managed-proxy browser with captcha "auto" whose agent's config has recover_px as `want` (the grants reach
    every control-plane node within a config refresh, so a create before it is deleted and made again).
    (id, sandbox, cdp url, exit address)."""
    end = clock() + SETTLE_S
    while True:
        ctx.reserve()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-pxchl-{os.urandom(4).hex()}", "proxy": {"type": "managed", "country": "US"},
                                                         "captcha": {"solve": "auto", "max_solves": 1}, "max_duration_minutes": 15},
                                timeout=240, retry_503=False)
        mc = made.get("code") if isinstance(made, dict) else None
        if (code, mc) in ((400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
            raise Skip(f"no managed proxy for this org here: {code} {mc}")
        if code == 503 and mc in ("captcha_solving_unavailable", "browser_template_unavailable"):
            raise Skip(f"this target cannot make the browser: {mc}")
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code == 403 and mc == "captcha_solving_not_enabled" and clock() < end:
            time.sleep(3)
            continue
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create -> {code}: {str(mc or made)[:160]}")
        on = ctx.exec(sid, _PX_ON)[0].strip() not in ("", "0")
        if on == want:
            return made["id"], sid, made.get("cdp_url") or "", (made.get("proxy") or {}).get("exit_ip")
        ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
        if clock() > end:
            raise Fail(f"browserBlockPerimeterX={want} granted, but a create's agent config still says recover_px is {on} after {SETTLE_S} s")
        time.sleep(3)


def _served_ms(ctx, sid, cdp, within_s):
    """The challenging page served in the guest under a new *.localhost name, opened once by a client that only navigates:
    ms until its title is "welcome", or None."""
    script = base64.b64encode(_SITE.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-pxchl.js && rm -f /tmp/giga-pxchl.ready /tmp/giga-pxchl.loads && "
                  "(setsid node /tmp/giga-pxchl.js </dev/null >/tmp/giga-pxchl.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-pxchl.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-pxchl.ready ] || { tail -c 300 /tmp/giga-pxchl.log; exit 1; }", timeout_ms=30000)
    host = f"pxchl-{os.urandom(5).hex()}.localhost"
    c = _Cdp(cdp)
    try:
        t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
        s = a.get("sessionId")
        if not s:
            raise Fail(f"no session on a new tab: {t} {a}")
        t0 = clock()
        c.call("Page.navigate", {"url": f"http://{host}:{PORT}/"}, session=s, timeout=30)
        while clock() - t0 < within_s:
            time.sleep(1)
            if _title(c, s) == "welcome":
                return (clock() - t0) * 1000
        return None
    finally:
        c.close()


def _loads(ctx, sid):
    out = ctx.exec(sid, "wc -l < /tmp/giga-pxchl.loads 2>/dev/null || echo 0")[0].strip()
    return int(out) if out.isdigit() else -1


def _agent_log(ctx, sid):
    return ctx.exec(sid, "grep -a '\\[pt-captcha\\] recover' /var/log/pt-app.log | tail -4 | cut -c1-200")[0].strip().replace("\n", " | ")[:600]


def _patch(ctx, admin, org, body):
    import gutil as g
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    return code, (b if isinstance(b, dict) else {})


@check("browsers.recover_perimeterx_switch", "browsers", kind="correctness", cost="light", serial=True)
def recover_perimeterx_switch(ctx):
    """The per-org switch for PerimeterX's challenge: browserBlockPerimeterX is set and read back, a non-boolean is refused,
    the old value comes back. Makes no sandbox, so it runs on a target with no residential provider."""
    from checks_browsers import _operator_key
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: browserBlockPerimeterX is turned on per org by an override")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    code, r = _patch(ctx, admin, org, {"set": {"browserBlockPerimeterX": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{browserBlockPerimeterX: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("browserBlockPerimeterX")
    try:
        if (r.get("entry") or {}).get("browserBlockPerimeterX") is not True:
            raise Fail(f"the org's override entry does not read browserBlockPerimeterX true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _patch(ctx, admin, org, {"set": {"browserBlockPerimeterX": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean browserBlockPerimeterX was not refused: {code} {str(bad)[:200]}")
    finally:
        body = {"set": {"browserBlockPerimeterX": old}} if isinstance(old, bool) else {"unset": ["browserBlockPerimeterX"]}
        code, back = _patch(ctx, admin, org, body)
        if code != 200 or not back.get("ok"):
            raise Fail(f"the org override browserBlockPerimeterX was not restored: {code} {str(back)[:200]}")
        if (back.get("entry") or {}).get("browserBlockPerimeterX") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads browserBlockPerimeterX={(back.get('entry') or {}).get('browserBlockPerimeterX')!r}, not {old!r}")

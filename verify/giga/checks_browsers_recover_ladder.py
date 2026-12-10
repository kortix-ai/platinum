"""First-page block recovery's exit ladder (apps/api/src/browsers/blockRecovery.ts, guest/captcha-agent.cjs switchExit;
limits.org_overrides[org].browserBlockLadder with browserBlockRecovery).

A managed-proxy browser with captcha "auto" opens a page served from inside its own guest, on a name of its own under
.localhost (Chromium answers *.localhost with the loopback address itself, so the name is new each run and the org's
per-host exit memory of an earlier run never applies). The page answers its first two document loads the way eBay's
Akamai edge answered most fresh residential exits on Dev (403, server AkamaiGHost, "Something went wrong on our end")
and its third with 200 "welcome", as a site that refuses two exits and serves the third would. No third-party site:
the switches are the control plane's real ones (a race of fresh residential sessions, each checked before the push).

With the ladder the client, which only navigates and reads the tab's title (no input, never Runtime.enable), sees
"welcome" within 90 s, after two switches (GET /v1/browsers/:id/captcha totals.exit_moves = 2; the exit address
moved). Without it (browserBlockRecovery alone, one switch a site) the page is still refused 30 s on, after one
switch. A target with no residential provider, or no operator credential to grant the switches, skips.
"""
import base64
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import _granted, _report, _title
from core import Fail, Skip, check, clock

PORT = 18127
SETTLE_S = 90  # app_config refreshes every ~20 s on every control-plane node: a create before that has the old grants
_SITE = r"""
const http = require('http'), fs = require('fs');
let loads = 0;
http.createServer((req, res) => {
  // Only the tab's own document loads count (not the favicon, not a subresource).
  if (req.headers['sec-fetch-dest'] === 'document') { loads++; fs.appendFileSync('/tmp/giga-ladder.loads', loads + '\n'); }
  if (loads >= 3) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>welcome</title><h1>welcome</h1>'); }
  res.writeHead(403, { 'content-type': 'text/html', server: 'AkamaiGHost', 'x-cdn': 'Akamai' });
  res.end('<!doctype html><html><head><title>Error Page | Site</title></head><body><p>SORRY</p><p>Something went wrong on our end</p><p>0.16132817.1796582038.76a7f4e</p></body></html>');
}).listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-ladder.ready', 'ok'));
""".replace("PORT", str(PORT))
_LADDER_ON = "grep -c '\"recover_switches\":3' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"


@check("browsers.recover_ladder", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_recover_ladder(ctx):
    """With browserBlockLadder a first page refused on two exits is served on the third, by itself; with recovery alone it stays refused after one switch."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "browserBlockRecovery": True, "browserBlockLadder": True}):
            bid, sid, cdp, exit0 = _create(ctx, True)
            try:
                ms = _served_ms(ctx, sid, cdp, 90)
                if ms is None:
                    raise Fail(f"with the ladder the page was still refused after 90 s ({_loads(ctx, sid)} loads, agent: {_agent_log(ctx, sid)})")
                ctx.time("browsers_recover_ladder_served", ms)
                moves = _report(ctx, bid).get("totals", {}).get("exit_moves")
                if moves != 2 or _loads(ctx, sid) != 3:
                    raise Fail(f"served, but after {moves} exit moves and {_loads(ctx, sid)} loads (want 2 and 3): {_agent_log(ctx, sid)}")
                code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
                now = ((b or {}).get("proxy") or {}).get("exit_ip") if code == 200 and isinstance(b, dict) else None
                if not now or now == exit0:
                    raise Fail(f"served after two switches, but the browser's exit is {now!r} (it was {exit0!r})")
                ctx.metric("browsers_recover_ladder_moves", moves)
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        with _granted(ctx, {"captchaSolving": True, "browserBlockRecovery": True, "browserBlockLadder": False}):
            bid, sid, cdp, _ = _create(ctx, False)
            try:
                if _served_ms(ctx, sid, cdp, 30) is not None:
                    raise Fail("without the ladder the page was served: something took a second exit for it")
                moves = _report(ctx, bid).get("totals", {}).get("exit_moves")
                if moves != 1:
                    raise Fail(f"without the ladder the browser took {moves} exit moves for the refused page (want 1): {_agent_log(ctx, sid)}")
                ctx.metric("browsers_recover_ladder_without", "still refused after 30 s, one switch")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _create(ctx, want):
    """A running managed-proxy browser with captcha "auto" whose agent's config has the ladder as `want` (the grants reach
    every control-plane node within a config refresh, so a create before it is deleted and made again).
    (id, sandbox, cdp url, exit address)."""
    end = clock() + SETTLE_S
    while True:
        ctx.reserve()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-ladder-{os.urandom(4).hex()}", "proxy": {"type": "managed", "country": "US"},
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
        on = ctx.exec(sid, _LADDER_ON)[0].strip() not in ("", "0")
        if on == want:
            return made["id"], sid, made.get("cdp_url") or "", (made.get("proxy") or {}).get("exit_ip")
        ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
        if clock() > end:
            raise Fail(f"browserBlockLadder={want} granted, but a create's agent config still says the ladder is {on} after {SETTLE_S} s")
        time.sleep(3)


def _served_ms(ctx, sid, cdp, within_s):
    """The refusing page served in the guest under a new *.localhost name, opened once by a client that only navigates:
    ms until its title is "welcome", or None."""
    script = base64.b64encode(_SITE.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-ladder.js && rm -f /tmp/giga-ladder.ready /tmp/giga-ladder.loads && "
                  "(setsid node /tmp/giga-ladder.js </dev/null >/tmp/giga-ladder.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-ladder.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-ladder.ready ] || { tail -c 300 /tmp/giga-ladder.log; exit 1; }", timeout_ms=30000)
    host = f"ladder-{os.urandom(5).hex()}.localhost"
    c = _Cdp(cdp)
    try:
        t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
        s = a.get("sessionId")
        if not s:
            raise Fail(f"no session on a new tab: {t} {a}")
        t0 = clock()
        c.call("Page.navigate", {"url": f"http://{host}:{PORT}/search?q=giga"}, session=s, timeout=30)
        while clock() - t0 < within_s:
            time.sleep(1)
            if _title(c, s) == "welcome":
                return (clock() - t0) * 1000
        return None
    finally:
        c.close()


def _loads(ctx, sid):
    out = ctx.exec(sid, "wc -l < /tmp/giga-ladder.loads 2>/dev/null || echo 0")[0].strip()
    return int(out) if out.isdigit() else -1


def _agent_log(ctx, sid):
    return ctx.exec(sid, "grep -a '\\[pt-captcha\\] recover' /var/log/pt-app.log | tail -4 | cut -c1-200")[0].strip().replace("\n", " | ")[:600]


# The ladder's per-org grant, checked where no managed proxy exists (the load lane has no residential provider:
# "residential proxies are not available on this deployment", so browsers.recover_ladder skips there).
def _ladder_patch(ctx, admin, org, body):
    import gutil as g
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    return code, (b if isinstance(b, dict) else {})


@check("browsers.recover_ladder_switch", "browsers", kind="correctness", cost="light", serial=True)
def recover_ladder_switch(ctx):
    """The exit ladder's per-org switch: browserBlockLadder is set and read back, a non-boolean is refused, the old
    value comes back. Makes no sandbox, so it runs on a target with no residential provider."""
    from checks_browsers import _operator_key
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the exit ladder is turned on per org by an override")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    code, r = _ladder_patch(ctx, admin, org, {"set": {"browserBlockLadder": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{browserBlockLadder: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("browserBlockLadder")
    try:
        if (r.get("entry") or {}).get("browserBlockLadder") is not True:
            raise Fail(f"the org's override entry does not read browserBlockLadder true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _ladder_patch(ctx, admin, org, {"set": {"browserBlockLadder": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean browserBlockLadder was not refused: {code} {str(bad)[:200]}")
    finally:
        body = {"set": {"browserBlockLadder": old}} if isinstance(old, bool) else {"unset": ["browserBlockLadder"]}
        code, back = _ladder_patch(ctx, admin, org, body)
        if code != 200 or not back.get("ok"):
            raise Fail(f"the org override browserBlockLadder was not restored: {code} {str(back)[:200]}")
        if (back.get("entry") or {}).get("browserBlockLadder") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads browserBlockLadder={(back.get('entry') or {}).get('browserBlockLadder')!r}, not {old!r}")

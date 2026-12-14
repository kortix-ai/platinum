"""First-page block recovery for Cloudflare's edge refusing the exit outright (apps/api/src/browsers/blockRecovery.ts,
guest/captcha-agent.cjs classifyBlock cloudflare_block; limits.org_overrides[org].browserBlockCloudflare with
browserBlockRecovery).

On Dev (2026-12-09, Glassdoor's home, managed US IPRoyal exits, captcha auto) 4 of 24 first pages were not Cloudflare's
challenge but a bare 403 from its edge: server cloudflare, no cf-mitigated, the 9-byte body "Forbidden". No wait, click
or solve passes that, and the page stayed so until the client gave up.

A managed-proxy browser with captcha "auto" opens a page served from inside its own guest, on a name of its own under
.localhost (new each run, so the org's per-host route memory of an earlier run never applies). The page answers its first
document load as that edge did (403, server cloudflare, text/plain "Forbidden") and every later one with 200 "welcome", as
a site that refuses one exit and serves the next would. No third-party site: the switch is the control plane's real one
(a race of fresh residential sessions, each checked before the push).

With the grant the client, which only navigates and reads the tab's title (no input, never Runtime.enable), sees
"welcome" within 60 s after one switch (GET /v1/browsers/:id/captcha totals.exit_moves = 1; the exit address moved).
With recovery alone the page is still refused 25 s on, and no exit was moved. A target with no residential provider, or
no operator credential to grant it, skips; browsers.recover_cloudflare_switch checks the grant itself there.
"""
import base64
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import _granted, _report, _title
from core import Fail, Skip, check, clock

PORT = 18131
SETTLE_S = 90  # app_config refreshes every ~20 s on every control-plane node: a create before that has the old grants
_SITE = r"""
const http = require('http'), fs = require('fs');
let loads = 0;
http.createServer((req, res) => {
  // Only the tab's own document loads count (not the favicon, not a subresource).
  if (req.headers['sec-fetch-dest'] === 'document') { loads++; fs.appendFileSync('/tmp/giga-cfedge.loads', loads + '\n'); }
  if (loads >= 2) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>welcome</title><h1>welcome</h1>'); }
  res.writeHead(403, { 'content-type': 'text/plain', server: 'cloudflare', 'cf-ray': '9a0b1c2d3e4f5a6b-IAD' });
  res.end('Forbidden');
}).listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-cfedge.ready', 'ok'));
""".replace("PORT", str(PORT))
_CF_ON = "grep -c '\"recover_cf\":true' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"


@check("browsers.recover_cloudflare", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_recover_cloudflare(ctx):
    """With browserBlockCloudflare a first page Cloudflare's edge refused outright is served from a new exit, by itself; with recovery alone it stays refused."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "browserBlockRecovery": True, "browserBlockCloudflare": True}):
            bid, sid, cdp, exit0 = _create(ctx, True)
            try:
                ms = _served_ms(ctx, sid, cdp, 60)
                if ms is None:
                    raise Fail(f"with browserBlockCloudflare the page was still refused after 60 s ({_loads(ctx, sid)} loads, agent: {_agent_log(ctx, sid)})")
                ctx.time("browsers_recover_cloudflare_served", ms)
                moves = _report(ctx, bid).get("totals", {}).get("exit_moves")
                if moves != 1 or _loads(ctx, sid) != 2:
                    raise Fail(f"served, but after {moves} exit moves and {_loads(ctx, sid)} loads (want 1 and 2): {_agent_log(ctx, sid)}")
                code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
                now = ((b or {}).get("proxy") or {}).get("exit_ip") if code == 200 and isinstance(b, dict) else None
                if not now or now == exit0:
                    raise Fail(f"served after a switch, but the browser's exit is {now!r} (it was {exit0!r})")
                ctx.metric("browsers_recover_cloudflare_moves", moves)
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        with _granted(ctx, {"captchaSolving": True, "browserBlockRecovery": True, "browserBlockCloudflare": False}):
            bid, sid, cdp, _ = _create(ctx, False)
            try:
                if _served_ms(ctx, sid, cdp, 25) is not None:
                    raise Fail("without browserBlockCloudflare the page was served: something took another exit for it")
                moves = _report(ctx, bid).get("totals", {}).get("exit_moves")
                if moves:
                    raise Fail(f"without browserBlockCloudflare the browser took {moves} exit moves for the refused page (want 0): {_agent_log(ctx, sid)}")
                ctx.metric("browsers_recover_cloudflare_without", "still refused after 25 s, no switch")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _create(ctx, want):
    """A running managed-proxy browser with captcha "auto" whose agent's config has recover_cf as `want` (the grants reach
    every control-plane node within a config refresh, so a create before it is deleted and made again).
    (id, sandbox, cdp url, exit address)."""
    end = clock() + SETTLE_S
    while True:
        ctx.reserve()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-cfedge-{os.urandom(4).hex()}", "proxy": {"type": "managed", "country": "US"},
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
        on = ctx.exec(sid, _CF_ON)[0].strip() not in ("", "0")
        if on == want:
            return made["id"], sid, made.get("cdp_url") or "", (made.get("proxy") or {}).get("exit_ip")
        ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
        if clock() > end:
            raise Fail(f"browserBlockCloudflare={want} granted, but a create's agent config still says recover_cf is {on} after {SETTLE_S} s")
        time.sleep(3)


def _served_ms(ctx, sid, cdp, within_s):
    """The refusing page served in the guest under a new *.localhost name, opened once by a client that only navigates:
    ms until its title is "welcome", or None."""
    script = base64.b64encode(_SITE.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-cfedge.js && rm -f /tmp/giga-cfedge.ready /tmp/giga-cfedge.loads && "
                  "(setsid node /tmp/giga-cfedge.js </dev/null >/tmp/giga-cfedge.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-cfedge.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-cfedge.ready ] || { tail -c 300 /tmp/giga-cfedge.log; exit 1; }", timeout_ms=30000)
    host = f"cfedge-{os.urandom(5).hex()}.localhost"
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
    out = ctx.exec(sid, "wc -l < /tmp/giga-cfedge.loads 2>/dev/null || echo 0")[0].strip()
    return int(out) if out.isdigit() else -1


def _agent_log(ctx, sid):
    return ctx.exec(sid, "grep -a '\\[pt-captcha\\] recover' /var/log/pt-app.log | tail -4 | cut -c1-200")[0].strip().replace("\n", " | ")[:600]


def _patch(ctx, admin, org, body):
    import gutil as g
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    return code, (b if isinstance(b, dict) else {})


@check("browsers.recover_cloudflare_switch", "browsers", kind="correctness", cost="light", serial=True)
def recover_cloudflare_switch(ctx):
    """The per-org switch for Cloudflare's edge refusal: browserBlockCloudflare is set and read back, a non-boolean is
    refused, the old value comes back. Makes no sandbox, so it runs on a target with no residential provider."""
    from checks_browsers import _operator_key
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: browserBlockCloudflare is turned on per org by an override")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    code, r = _patch(ctx, admin, org, {"set": {"browserBlockCloudflare": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{browserBlockCloudflare: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("browserBlockCloudflare")
    try:
        if (r.get("entry") or {}).get("browserBlockCloudflare") is not True:
            raise Fail(f"the org's override entry does not read browserBlockCloudflare true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _patch(ctx, admin, org, {"set": {"browserBlockCloudflare": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean browserBlockCloudflare was not refused: {code} {str(bad)[:200]}")
    finally:
        body = {"set": {"browserBlockCloudflare": old}} if isinstance(old, bool) else {"unset": ["browserBlockCloudflare"]}
        code, back = _patch(ctx, admin, org, body)
        if code != 200 or not back.get("ok"):
            raise Fail(f"the org override browserBlockCloudflare was not restored: {code} {str(back)[:200]}")
        if (back.get("entry") or {}).get("browserBlockCloudflare") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads browserBlockCloudflare={(back.get('entry') or {}).get('browserBlockCloudflare')!r}, not {old!r}")

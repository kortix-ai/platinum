"""Browser platform rung: a browser switches the platform a site refuses, loads the page again, and the org remembers it.

A browser serves, from inside its own guest, the two refusals Dev measured (2026-12-07), no third party:
  /realty  a Cloudflare rule's shape: a Linux desktop's user agent gets 403 "Page blocked ... your browser looks like
           an automated program", any other user agent the page ("Homes");
  /dd      DataDome's shape: a 403 with its `dd` naming its CAPTCHA host and its frame there (the page on 127.0.0.1:PORT,
           the frame on localhost:PORT: another site, so an out-of-process frame); its device check bans a Windows
           user agent (t=bv) and gives any other its CAPTCHA (t=fe).
With limits.org_overrides[org].browserPlatformAuto (and captchaSolving), a CDP client that only navigates and reads
(no input, never Runtime.enable on its own pages) must see:
  1. a Linux browser on /realty: "Homes" within 40 s (switched to Windows), its guest log naming the switch;
  2. a second Linux browser of the org on /realty: switched at its first page by the org's memory ("remembered");
  3. a Windows browser on /dd: DataDome's frame ends on t=fe (its CAPTCHA), not the ban, within 40 s (switched to Linux);
and without the grant, a Linux browser on /realty still "Page blocked" after 15 s.
"""
import base64
import contextlib
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import _granted, _title
from core import Fail, Skip, check, clock

PORT = 18127
SETTLE_S = 90  # app_config refreshes every ~20 s on every control-plane node: a create before that has no rung
_SITE = r"""
const http = require('http'), fs = require('fs'), P = PORT;
const send = (res, s, b, h) => { res.writeHead(s, Object.assign({ 'content-type': 'text/html' }, h || {})); res.end(b); };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), ua = req.headers['user-agent'] || '';
  if (u.pathname === '/interstitial/') return send(res, 200, '<!doctype html><title>check</title><script>setTimeout(() => location.replace("/captcha/?cid=x&t=" + (new URLSearchParams(location.search).get("w") === "1" ? "bv" : "fe")), 800)</script>');
  if (u.pathname === '/captcha/') return u.searchParams.get('t') === 'bv' ? send(res, 403, '<title>blocked</title><h1>You have been blocked.</h1>') : send(res, 200, '<title>captcha</title><div class="slider"></div>');
  if (u.pathname === '/dd') return send(res, 403, '<!doctype html><title>giga.example</title><body>'
    + "<script>var dd={'rt':'i','cid':'AHrl','hsh':'3BD2','t':'fe','s':1,'e':'e','host':'localhost:" + P + "'}</script>"
    + '<iframe id="f" style="width:600px;height:300px;border:0"></iframe>'
    + '<script>document.getElementById("f").src = "http://localhost:' + P + '/interstitial/?cid=b&w=" + (/Windows/.test(navigator.userAgent) ? 1 : 0)</script></body>',
    { server: 'DataDome', 'x-datadome': 'protected' });
  if (u.pathname === '/realty') return /X11; Linux/.test(ua)
    ? send(res, 403, '<!doctype html><title>Page blocked</title><h1>This page was blocked</h1><p>Our security system blocked this request because your browser looks like an automated program.</p>', { server: 'cloudflare' })
    : send(res, 200, '<!doctype html><title>Homes</title><h1>Homes for sale</h1>');
  send(res, 404, 'none');
}).listen(P, '0.0.0.0', () => fs.writeFileSync('/tmp/giga-platform.ready', 'ok'));
""".replace("PORT", str(PORT))
# The agent's config says whether the create turned the rung on (root's, 0600; only the count is read, never the token).
_RUNG_ON = "grep -c '\"platform_auto\"' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"
_LOG = "grep -a 'platform on 127.0.0.1' /var/log/pt-app.log | tail -4"


@check("browsers.platform_auto", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_platform_auto(ctx):
    """With browserPlatformAuto a browser takes the platform a site does not refuse (Windows for a Linux-UA rule, Linux for DataDome's device-check ban), and the org's next browser takes it at its first page; without it nothing switches."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "browserPlatformAuto": True}):
            # 1. Linux, refused by the rule: switched to Windows, the page served.
            bid, sid, cdp = _create(ctx, True, None)
            try:
                ms = _title_ms(ctx, sid, cdp, "/realty", "Homes", 40)
                if ms is None:
                    raise Fail(f"browserPlatformAuto: /realty still refused a Linux browser after 40 s: {ctx.exec(sid, _LOG)[0].strip()[-300:]}")
                ctx.time("browsers_platform_auto_to_windows", ms)
                log = _log_until(ctx, sid, "windows passed", 15)
                if "linux -> windows (cloudflare_ua_block)" not in log or "windows passed" not in log:
                    raise Fail(f"the switch to Windows is not in the guest's log: {log[-300:]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            # 2. The org's next Linux browser: Windows at its first page of the host, from the memory.
            bid, sid, cdp = _create(ctx, True, None)
            try:
                if _title_ms(ctx, sid, cdp, "/realty", "Homes", 40) is None:
                    raise Fail("the org's next Linux browser was not switched by the memory: /realty still refused after 40 s")
                log = _log_until(ctx, sid, "(remembered)", 15)
                if "linux -> windows (remembered)" not in log:
                    raise Fail(f"the second browser's switch did not come from the memory: {log[-300:]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            # 3. Windows, banned by DataDome's device check: switched to Linux, its CAPTCHA (t=fe) in place of the ban.
            bid, sid, cdp = _create(ctx, True, {"platform": "windows"})
            try:
                if not _frame_until(ctx, sid, cdp, "/dd", "t=fe", 40):
                    raise Fail(f"browserPlatformAuto: DataDome's frame never reached its CAPTCHA (t=fe) for a Windows browser: {ctx.exec(sid, _LOG)[0].strip()[-300:]}")
                log = _log_until(ctx, sid, "linux passed", 15)
                if "windows -> linux (datadome_device_ban)" not in log:
                    raise Fail(f"the switch to Linux is not in the guest's log: {log[-300:]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        with _granted(ctx, {"captchaSolving": True, "browserPlatformAuto": False}):
            bid, sid, cdp = _create(ctx, False, None)
            try:
                if _title_ms(ctx, sid, cdp, "/realty", "Homes", 15) is not None:
                    raise Fail("without browserPlatformAuto /realty was served to a Linux browser: something switched its platform")
                ctx.metric("browsers_platform_auto_without", "still Page blocked after 15 s")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _create(ctx, want, fingerprint):
    """A running browser with captcha "auto" whose agent's config has the rung as `want`: the grant reaches every
    control-plane node within a config refresh, so a create before it is deleted and made again. (id, sandbox, cdp url)."""
    end = clock() + SETTLE_S
    body = {"name": f"giga-platform-{os.urandom(4).hex()}", "captcha": {"solve": "auto", "max_solves": 2}}
    if fingerprint:
        body["fingerprint"] = fingerprint
    while True:
        ctx.reserve()
        code, made, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False)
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
        on = ctx.exec(sid, _RUNG_ON)[0].strip() not in ("", "0")
        if on == want:
            _serve(ctx, sid)
            return made["id"], sid, made.get("cdp_url") or ""
        ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
        if clock() > end:
            raise Fail(f"browserPlatformAuto={want} granted, but a create's agent config still says {on} after {SETTLE_S} s")
        time.sleep(3)


def _serve(ctx, sid):
    """The check's site, served in the guest on PORT (pages on 127.0.0.1, DataDome's frame on localhost)."""
    script = base64.b64encode(_SITE.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-platform.js && rm -f /tmp/giga-platform.ready && "
                  "(setsid node /tmp/giga-platform.js </dev/null >/tmp/giga-platform.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-platform.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-platform.ready ] || { tail -c 300 /tmp/giga-platform.log; exit 1; }", timeout_ms=30000)


def _tab(cdp, path):
    c = _Cdp(cdp)
    t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
    a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
    s = a.get("sessionId")
    if not s:
        c.close()
        raise Fail(f"no session on a new tab: {t} {a}")
    c.call("Page.navigate", {"url": f"http://127.0.0.1:{PORT}{path}"}, session=s, timeout=30)
    return c, s


def _title_ms(ctx, sid, cdp, path, want, within_s):
    """The page opened by a client that never sends input: ms until its title is `want`, or None."""
    c, s = _tab(cdp, path)
    try:
        t0 = clock()
        while clock() - t0 < within_s:
            time.sleep(1)
            if _title(c, s) == want:
                return (clock() - t0) * 1000
        return None
    finally:
        with contextlib.suppress(Exception):
            c.close()


def _frame_until(ctx, sid, cdp, path, want, within_s):
    """Whether a frame of the page reaches a URL containing `want` (DataDome's frame) within `within_s`."""
    c, s = _tab(cdp, path)
    try:
        t0 = clock()
        while clock() - t0 < within_s:
            time.sleep(1)
            infos = (c.call("Target.getTargets") or {}).get("targetInfos") or []
            if any(i.get("type") == "iframe" and "/captcha/" in (i.get("url") or "") and want in (i.get("url") or "") for i in infos):
                return True
        return False
    finally:
        with contextlib.suppress(Exception):
            c.close()


def _log_until(ctx, sid, needle, within_s):
    end, log = clock() + within_s, ""
    while clock() < end:
        log = ctx.exec(sid, _LOG)[0]
        if needle in log:
            return log
        time.sleep(1)
    return log

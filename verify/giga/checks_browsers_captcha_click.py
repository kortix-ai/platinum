"""Browser CAPTCHA click rung: a browser with captcha "auto" gets past Cloudflare's challenge page by itself.

A browser serves, from inside its own guest on localhost, a page shaped like Cloudflare's challenge page in its
2025 layout: answered 403, titled "Just a moment...", its window._cf_chl_opt and its platform script, and
Cloudflare's real Turnstile widget (challenges.cloudflare.com, the always-interactive test sitekey: a checkbox that
needs one click, on any hostname). The widget's callback sets a cookie and loads the page again, which then answers
200 "welcome". A CDP client that only navigates and reads the title (no input, never Runtime.enable) must see
"welcome" within 60 s from a browser whose org has the click (limits.org_overrides[org].captchaClick, with
captchaSolving), and still "Just a moment..." after 25 s from one whose org has only captchaSolving (the agent
waits, asks the solver, which refuses a challenge page without the browser's own exit: needs_own_exit). Neither
is billed: GET /v1/browsers/:id/captcha says spend 0, and the click's pass is one free passed row.
The widget loads from challenges.cloudflare.com, so the browser needs the internet, as every browser has.
"""
import base64
import contextlib
import os
import re
import time

from checks_browsers import _Cdp, _operator_key, browsers_on, failure_metric
from core import Fail, Skip, check, clock

PORT = 18125
SETTLE_S = 90  # app_config refreshes every ~20 s on every control-plane node: a create before that has no click
_PAGE_SERVER = r"""
const http = require('http'), fs = require('fs');
const chl = '<!doctype html><html><head><title>Just a moment...</title></head><body><div class="main-wrapper" role="main">'
  + '<div class="main-content"><h1>giga.example</h1><p>Performing security verification</p><div id="w"></div></div></div>'
  + '<script>(function(){window._cf_chl_opt={cvId: \'3\',cType: \'interactive\'};var a=document.createElement(\'script\');'
  + 'a.src=\'/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=giga\';document.head.appendChild(a);}());</script>'
  + '<script>window.ptGo = function () { turnstile.render(document.getElementById("w"), { sitekey: "3x00000000000000000000FF",'
  + ' callback: function () { document.cookie = "giga_clr=1; path=/"; location.reload(); } }); };</script>'
  + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=ptGo&render=explicit" async defer></script></body></html>';
const widget = '<!doctype html><html><head><title>Sign in</title>'
  + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>'
  + '<body><form><input name="user"><div class="cf-turnstile" data-sitekey="3x00000000000000000000FF"></div></form></body></html>';
// A sign-in form whose Turnstile widget is in the page (its sitekey) and has not drawn yet: it neither passes nor shows a
// checkbox, as a widget does in the seconds before Cloudflare's script draws it, or one that will only pass 7-13 s in.
const pending = '<!doctype html><html><head><title>Sign in</title></head><body><form><input name="user">'
  + '<div class="cf-turnstile" data-sitekey="0x4AAAAAAAgigaPending00000"></div></form></body></html>';
// turnstile.render's form: the widget drawn into a div by script (its frame in a closed shadow root).
const rendered = '<!doctype html><html><head><title>Checkout</title></head><body><form><input name="card"><div id="w"></div></form>'
  + '<script>window.ptGo = function () { turnstile.render(document.getElementById("w"), { sitekey: "3x00000000000000000000FF" }); };</script>'
  + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=ptGo&render=explicit" async defer></script></body></html>';
http.createServer((req, res) => {
  if (req.url.startsWith('/widget')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(widget); }
  if (req.url.startsWith('/pending')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(pending); }
  if (req.url.startsWith('/rendered')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(rendered); }
  if (req.url.startsWith('/cdn-cgi/challenge-platform/')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(''); }
  if (/(^|;\s*)giga_clr=1/.test(req.headers.cookie || '')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>welcome</title><h1>welcome</h1>'); }
  res.writeHead(403, { 'content-type': 'text/html' }); res.end(chl);
}).listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-cfchl.ready', 'ok'));
""".replace("PORT", str(PORT))
# The agent's config says whether the create turned the click on (root's, 0600; only the count is read, never the token).
_CLICK_ON = "grep -c '\"click\":true' /var/lib/pt-browser-launch/captcha.json 2>/dev/null || true"


@check("browsers.captcha_challenge_click", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_challenge_click(ctx):
    """With captchaClick the browser clicks a Cloudflare challenge page's checkbox itself and passes, free; without it nothing clicks."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": True}):
            bid, sid, cdp = _create_with_click(ctx, True)
            try:
                ms = _welcome_ms(ctx, sid, cdp, 60)
                if ms is None:
                    raise Fail("captchaClick: the challenge page was still there after 60 s, and the client never clicked")
                ctx.time("browsers_captcha_challenge_click_pass", ms)
                # The agent reports the pass once it has read the page gone twice, a second apart: shortly after "welcome".
                end, rep, passed = clock() + 20, {}, []
                while not passed and clock() < end:
                    rep = _report(ctx, bid)
                    passed = [s for s in rep.get("solves", []) if s.get("type") == "cloudflare_challenge" and s.get("status") == "passed"]
                    if not passed:
                        time.sleep(1)
                if not passed or rep.get("totals", {}).get("spend_usd") != 0 or rep.get("totals", {}).get("solved") != 0:
                    raise Fail(f"the click's pass is not one free passed row: {str(rep)[:300]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        with _granted(ctx, {"captchaSolving": True, "captchaClick": False}):
            bid, sid, cdp = _create_with_click(ctx, False)
            try:
                if _welcome_ms(ctx, sid, cdp, 25) is not None:
                    raise Fail("without captchaClick the challenge page passed: something else clicked it")
                rep = _report(ctx, bid)
                if rep.get("totals", {}).get("spend_usd") != 0:
                    raise Fail(f"without captchaClick a solve was billed: {str(rep)[:300]}")
                ctx.metric("browsers_captcha_challenge_click_without", "still challenged after 25 s, $0")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


@contextlib.contextmanager
def _granted(ctx, grants):
    """The check's org has `grants` (limits.org_overrides) for the block, each put back as it was after. Skip without
    an operator credential."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("no operator credential (meta.admin_key_file) to grant captchaSolving and captchaClick to the check's org")
    code, me, _ = ctx.req("GET", "/v1/me", retry_503=False)
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId")
    auth = {"Authorization": f"Bearer {key}"}

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False, headers=auth)
        if c != 200 or not isinstance(b, dict):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    old = patch({"set": grants}).get("old")
    had = {k: (old.get(k) if isinstance(old, dict) else None) for k in grants}
    try:
        yield
    finally:
        keep = {k: v for k, v in had.items() if isinstance(v, bool)}
        gone = [k for k, v in had.items() if not isinstance(v, bool)]
        if keep:
            patch({"set": keep})
        if gone:
            patch({"unset": gone})


def _create_with_click(ctx, want, captcha=None):
    """A running browser with captcha "auto" whose agent's config has the click as `want`: the grant reaches every
    control-plane node within a config refresh, so a create before it is deleted and made again. (id, sandbox, cdp url)."""
    end = clock() + SETTLE_S
    while True:
        ctx.reserve()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-cfclick-{os.urandom(4).hex()}", "captcha": captcha or {"solve": "auto", "max_solves": 2}},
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
        on = ctx.exec(sid, _CLICK_ON)[0].strip() not in ("", "0")
        if on == want:
            return made["id"], sid, made.get("cdp_url") or ""
        ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
        if clock() > end:
            raise Fail(f"captchaClick={want} granted, but a create's agent config still says click={on} after {SETTLE_S} s")
        time.sleep(3)


def _serve(ctx, sid):
    """The check's pages, served in the guest on localhost:PORT."""
    script = base64.b64encode(_PAGE_SERVER.encode()).decode()
    ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-cfchl.js && rm -f /tmp/giga-cfchl.ready && "
                  "(setsid node /tmp/giga-cfchl.js </dev/null >/tmp/giga-cfchl.log 2>&1 &) && "
                  "i=0; until [ -f /tmp/giga-cfchl.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                  "[ -f /tmp/giga-cfchl.ready ] || { tail -c 300 /tmp/giga-cfchl.log; exit 1; }", timeout_ms=30000)


@check("browsers.captcha_wait_ends_on_checkbox", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_wait_ends_on_checkbox(ctx):
    """A challenge page that shows its checkbox ends the agent's wait at once: the solver is asked within 4.5 s of the detection, not after the page's 10 s wait (click off); free here (a managed exit is never given to the solver, and a spend cap below one solve)."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": False}):
            bid, sid, cdp = _create_with_click(ctx, False, {"solve": "auto", "max_spend_usd": 0.001})
            try:
                _serve(ctx, sid)
                c = _Cdp(cdp)
                try:
                    t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
                    a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
                    if not a.get("sessionId"):
                        raise Fail(f"no session on a new tab: {t} {a}")
                    c.call("Page.navigate", {"url": f"http://localhost:{PORT}/"}, session=a["sessionId"], timeout=30)
                    asked, end = None, clock() + 25
                    while asked is None and clock() < end:
                        time.sleep(1)
                        out = ctx.exec(sid, "grep -a 'captcha cloudflare_challenge on localhost: asking the solver' /var/log/pt-app.log | tail -1")[0]
                        m = re.search(r"asking the solver (\d+) ms after its detection", out)
                        asked = int(m.group(1)) if m else None
                finally:
                    c.close()
                if asked is None:
                    raise Fail("the agent never asked the solver about the challenge page within 25 s")
                ctx.time("browsers_captcha_challenge_checkbox_wait", asked)
                if asked >= 4500:
                    raise Fail(f"the solver was asked {asked} ms after the detection: the wait did not end when the checkbox showed")
                rep = _report(ctx, bid)
                if rep.get("totals", {}).get("spend_usd") != 0:
                    raise Fail(f"a solve was billed past a spend cap below one solve: {str(rep)[:300]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


@check("browsers.captcha_turnstile_at_detection", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_turnstile_at_detection(ctx):
    """A Turnstile widget is asked of the solver as soon as the agent finds it, not after a 6 s wait for a pass: within 1.5 s of its detection (click off); free here (a spend cap below one solve refuses it)."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": False}):
            bid, sid, cdp = _create_with_click(ctx, False, {"solve": "auto", "max_spend_usd": 0.001})
            try:
                _serve(ctx, sid)
                c = _Cdp(cdp)
                try:
                    t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
                    a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
                    if not a.get("sessionId"):
                        raise Fail(f"no session on a new tab: {t} {a}")
                    c.call("Page.navigate", {"url": f"http://localhost:{PORT}/pending"}, session=a["sessionId"], timeout=30)
                    asked, end = None, clock() + 25
                    while asked is None and clock() < end:
                        time.sleep(1)
                        out = ctx.exec(sid, "grep -a 'captcha turnstile on localhost: asking the solver' /var/log/pt-app.log | tail -1")[0]
                        m = re.search(r"asking the solver (\d+) ms after its detection", out)
                        asked = int(m.group(1)) if m else None
                finally:
                    c.close()
                if asked is None:
                    raise Fail("the agent never asked the solver about the Turnstile widget within 25 s")
                ctx.time("browsers_captcha_turnstile_ask", asked)
                if asked >= 1500:
                    raise Fail(f"the solver was asked {asked} ms after the detection: the agent waited for a pass first")
                rep = _report(ctx, bid)
                if rep.get("totals", {}).get("spend_usd") != 0:
                    raise Fail(f"a solve was billed past a spend cap below one solve: {str(rep)[:300]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


@check("browsers.captcha_widget_click", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_widget_click(ctx):
    """With captchaClick a Turnstile widget in a sign-in form is clicked once it shows its checkbox and passes free: a passed row, $0, no solve."""
    _widget_click(ctx, "/widget", "browsers_captcha_widget_click_pass")


@check("browsers.captcha_turnstile_render", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_turnstile_render(ctx):
    """A Turnstile widget drawn by turnstile.render (its frame in a closed shadow root, out of any DOM read) is found by its frame, clicked with captchaClick and passes free."""
    _widget_click(ctx, "/rendered", "browsers_captcha_turnstile_render_pass")


def _widget_click(ctx, path, metric):
    """captchaClick granted, a spend cap below one solve (nothing is paid; a pass can only be the click's): the page at
    `path` in the guest, opened by a client that never clicks, must end with a free passed Turnstile row within 40 s."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": True}):
            bid, sid, cdp = _create_with_click(ctx, True, {"solve": "auto", "max_spend_usd": 0.001})
            try:
                _serve(ctx, sid)
                c = _Cdp(cdp)
                try:
                    t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
                    a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
                    if not a.get("sessionId"):
                        raise Fail(f"no session on a new tab: {t} {a}")
                    rep, passed, late = {}, [], None
                    for attempt in (1, 2):
                        mark = _log_lines(ctx, sid)
                        t0 = clock()
                        c.call("Page.navigate", {"url": f"http://localhost:{PORT}{path}"}, session=a["sessionId"], timeout=30)
                        while not passed and clock() - t0 < 40:
                            time.sleep(1)
                            rep = _report(ctx, bid)
                            passed = [s for s in rep.get("solves", []) if s.get("type") == "turnstile" and s.get("status") == "passed"]
                        if passed:
                            break
                        log = _captcha_log(ctx, sid, mark)
                        # The widget is Cloudflare's own (challenges.cloudflare.com), drawn by its script from the
                        # internet: one that showed no checkbox within the agent's click window (no click tried, the
                        # solver asked at the window's end) is that draw being slow, not the click. Loaded once more;
                        # a click tried that did not pass, or a second such draw, fails.
                        late = "asking the solver" in log and "captcha click" not in log
                        if not late or attempt == 2:
                            frames = _cf_frames(c)
                            raise Fail(f"captchaClick: the interactive Turnstile widget at {path} did not pass within 40 s"
                                       f"{' on the second load (the first showed no checkbox in the click window either)' if attempt == 2 else ''}"
                                       f"; Cloudflare frames attached: {frames}: {log[-300:]}")
                        ctx.note(f"{path}: the widget showed no checkbox within the click window on the first load "
                                 f"(Cloudflare frames attached: {_cf_frames(c)}); loaded once more")
                finally:
                    c.close()
                if late:
                    ctx.metric(f"{metric}_reloaded", 1)
                ctx.time(metric, (clock() - t0) * 1000)
                if rep.get("totals", {}).get("spend_usd") != 0 or rep.get("totals", {}).get("solved") != 0:
                    raise Fail(f"the click's pass is not free: {str(rep)[:300]}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _log_lines(ctx, sid):
    """How many lines the guest's agent log has now (where an attempt's own lines start)."""
    out = ctx.exec(sid, "wc -l < /var/log/pt-app.log 2>/dev/null || echo 0")[0].strip()
    return int(out) if out.isdigit() else 0


def _captcha_log(ctx, sid, after):
    """The agent's CAPTCHA lines written after line `after` of its log."""
    return ctx.exec(sid, f"tail -n +{after + 1} /var/log/pt-app.log | grep -a 'captcha' | grep -v watching | tail -6")[0].strip()


def _cf_frames(c):
    """How many of the browser's frame targets are on Cloudflare's challenge platform (the widget's own frame)."""
    try:
        infos = (c.call("Target.getTargets", {}) or {}).get("targetInfos") or []
    except Exception as e:  # a diagnosis only: never the failure itself
        return f"unknown ({e})"
    return sum(1 for t in infos if t.get("type") == "iframe" and "challenges.cloudflare.com" in (t.get("url") or ""))


def _welcome_ms(ctx, sid, cdp, within_s):
    """The challenge-shaped page served in the guest, opened by a client that never clicks: ms until it is "welcome", or None."""
    _serve(ctx, sid)
    c = _Cdp(cdp)
    try:
        t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
        a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
        s = a.get("sessionId")
        if not s:
            raise Fail(f"no session on a new tab: {t} {a}")
        t0 = clock()
        c.call("Page.navigate", {"url": f"http://localhost:{PORT}/"}, session=s, timeout=30)
        while clock() - t0 < within_s:
            time.sleep(1)
            if _title(c, s) == "welcome":
                return (clock() - t0) * 1000
        return None
    finally:
        c.close()


def _title(c, session):
    """The tab's title as its history has it (no Runtime, no DOM)."""
    h = c.call("Page.getNavigationHistory", {}, session=session) or {}
    entries = h.get("entries") or []
    i = h.get("currentIndex", -1)
    return entries[i].get("title") if 0 <= i < len(entries) else None


def _report(ctx, bid):
    code, rep, _ = ctx.req("GET", f"/v1/browsers/{bid}/captcha")
    if code != 200 or not isinstance(rep, dict):
        raise Fail(f"GET /v1/browsers/{bid}/captcha -> {code}: {str(rep)[:200]}")
    return rep

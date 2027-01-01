"""MCP CAPTCHA tools: an agent learns that a page shows a CAPTCHA, and passes Cloudflare Turnstile only when it opted in.

The check speaks JSON-RPC to the target's own MCP endpoint (POST /mcp). A request with the default
groups (read, exec, write) must list browser_captcha_detect and not browser_captcha_solve; one with
/mcp?permissions=read,exec,write,solve lists both; an unknown group is refused with a 400. A browser made
over REST serves, from inside its own guest on localhost, a page with Cloudflare's real Turnstile widget
and Cloudflare's always-interactive test sitekey (it works on any hostname, never judges the visitor,
and needs one click). The agent detects the widget unsolved, solves it with one click, and detects it
solved. No tool result may carry the widget's token or a CDP URL. Where the target has a Web Bot Auth
key, a signing browser is refused by browser_captcha_solve before anything is clicked.
The widget loads from challenges.cloudflare.com, so the browser needs the internet, as every browser has.
"""
import base64
import json
import os
import time

from checks_browsers import _create_running, browsers_on, failure_metric
from checks_mcp_browsers import ACCEPT, LEAK, _ok, _text
from core import Fail, check, clock

PORT = 18124
# Every toolset, so an org with the lean default (flags.mcp_hosted_lean_default) still lists the browser tools.
PLAIN_PATH = "/mcp?toolsets=all"
SOLVE_PATH = "/mcp?permissions=read,exec,write,solve&toolsets=all"
# The token Cloudflare's test sitekeys hand back: it must never reach the agent.
DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX"

# Both MCP tools return the page title. A script load event alone does not prove a widget rendered.
_SCRIPT_STATES = {"giga captcha": "pending", "giga captcha loaded": "loaded", "giga captcha error": "error"}

# Runs in the browser's guest as root: serves the test page on 127.0.0.1, says when it listens.
_PAGE_SERVER = r"""
const http = require('http'), fs = require('fs');
const page = '<!doctype html><html><head><title>giga captcha</title>'
  + `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer
       onload="document.title='giga captcha loaded'" onerror="document.title='giga captcha error'"></script></head>`
  + '<body style="margin:0;padding:40px"><h1>giga captcha</h1>'
  + '<form><div class="cf-turnstile" data-sitekey="3x00000000000000000000FF"></div></form></body></html>';
http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); })
  .listen(PORT, '127.0.0.1', () => fs.writeFileSync('/tmp/giga-captcha.ready', 'ok'));
""".replace("PORT", str(PORT))


class _Mcp:
    """JSON-RPC over the target's stateless MCP endpoint at `path`: one POST per message."""

    def __init__(self, ctx, path=PLAIN_PATH):
        self.ctx, self.path, self.n = ctx, path, 0

    def rpc(self, method, params, timeout=300):
        self.n += 1
        msg = {"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}
        code, b, _ = self.ctx.req("POST", self.path, msg, timeout=timeout, retry_503=False, headers=ACCEPT)
        if code != 200 or not isinstance(b, dict) or b.get("id") != self.n:
            raise Fail(f"POST {self.path} {method} -> {code}: {str(b)[:300]}")
        if "error" in b:
            raise Fail(f"POST {self.path} {method} -> JSON-RPC error {str(b['error'])[:300]}")
        return b.get("result") or {}

    def tools(self):
        self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "giga", "version": "1"}})
        return {t.get("name") for t in self.rpc("tools/list", {}).get("tools", [])}

    def call(self, name, args, timeout=300):
        res = self.rpc("tools/call", {"name": name, "arguments": args}, timeout=timeout)
        raw = json.dumps(res)
        if LEAK.search(raw):
            raise Fail(f"{name}: a CDP URL or token reached the tool result")
        if DUMMY_TOKEN in raw:
            raise Fail(f"{name}: the Turnstile token reached the tool result")
        return res


@check("mcp.browser_captcha", "browsers", kind="correctness", cost="heavy", serial=True)
def mcp_browser_captcha(ctx):
    """Detect a Turnstile widget, solve it only with the solve group, never return the token, refuse a signing browser."""
    with browsers_on(ctx), failure_metric(ctx):
        _groups(ctx)
        _solve(ctx)
        _web_bot_auth(ctx)


def _groups(ctx):
    plain = _Mcp(ctx).tools()
    if "browser_captcha_detect" not in plain:
        raise Fail("the default groups do not list browser_captcha_detect")
    if "browser_captcha_solve" in plain:
        raise Fail("the default groups list browser_captcha_solve: solving must be opt-in")
    if not {"browser_captcha_detect", "browser_captcha_solve"} <= _Mcp(ctx, SOLVE_PATH).tools():
        raise Fail(f"{SOLVE_PATH} does not list both CAPTCHA tools")
    # manage is offered on request; an unknown group is still refused.
    code, b, _ = ctx.req("POST", "/mcp?permissions=read,root", {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                         retry_503=False, headers=ACCEPT)
    if code != 400 or not isinstance(b, dict) or b.get("code") != "invalid_permissions":
        raise Fail(f"/mcp?permissions=read,root -> {code}: {str(b)[:200]}")


def _detect_turnstile(m, bid, within_s=30):
    """browser_captcha_detect until the widget has rendered (it loads from Cloudflare)."""
    end = clock() + within_s
    while True:
        d = _ok("browser_captcha_detect", m.call("browser_captcha_detect", {"browser_id": bid}))
        ts = [c for c in d.get("challenges") or [] if c.get("kind") == "turnstile"]
        if ts:
            return d, ts[0]
        if clock() > end:
            state = _SCRIPT_STATES.get(d.get("title"), "unknown")
            raise Fail(f"no Turnstile widget detected within {within_s} s (fixture script={state})")
        time.sleep(1)


def _solve(ctx):
    m = _Mcp(ctx, SOLVE_PATH)
    m.tools()
    bid, sid, _ = _create_running(ctx)
    try:
        script = base64.b64encode(_PAGE_SERVER.encode()).decode()
        # setsid: the server outlives the exec that starts it; wait until it listens
        ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-captcha.js && rm -f /tmp/giga-captcha.ready && "
                      "(setsid node /tmp/giga-captcha.js </dev/null >/tmp/giga-captcha.log 2>&1 &) && "
                      "i=0; until [ -f /tmp/giga-captcha.ready ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done; "
                      "[ -f /tmp/giga-captcha.ready ] || { tail -c 300 /tmp/giga-captcha.log; exit 1; }", timeout_ms=30000)
        nav = _ok("browser_navigate", m.call("browser_navigate", {"browser_id": bid, "url": f"http://localhost:{PORT}/"}))
        if nav.get("title") not in _SCRIPT_STATES:
            raise Fail("browser_navigate did not reach the CAPTCHA test page")
        ctx.metric("mcp_captcha_navigation", {"loaded": nav.get("loaded"), "script": _SCRIPT_STATES[nav["title"]]})
        t0 = clock()
        d, w = _detect_turnstile(m, bid)
        ctx.time("mcp_captcha_detect_first_seen", (clock() - t0) * 1000)
        if w.get("state") != "unsolved" or w.get("frame") != "https://challenges.cloudflare.com" or w.get("solvable") is not True:
            raise Fail(f"detected widget reads {w}")
        if not w.get("box") or w["box"].get("width", 0) < 100:
            raise Fail(f"detected widget has no box on screen: {w}")
        if d.get("solve_enabled") is not True or d.get("web_bot_auth") is not False:
            raise Fail(f"detect says solve_enabled={d.get('solve_enabled')}, web_bot_auth={d.get('web_bot_auth')}")
        t0 = clock()
        s = _ok("browser_captcha_solve", m.call("browser_captcha_solve", {"browser_id": bid, "timeout_s": 45}))
        ctx.time("mcp_captcha_solve", (clock() - t0) * 1000)
        ctx.metric("mcp_captcha_solve", {k: s.get(k) for k in ("ok", "kind", "ms", "clicks")})
        if s.get("ok") is not True or s.get("kind") != "turnstile" or s.get("clicks") != 1:
            raise Fail(f"browser_captcha_solve -> {s}")
        if "token" in s:
            raise Fail("browser_captcha_solve returned a token field")
        _, after = _detect_turnstile(m, bid)
        if after.get("state") != "solved":
            raise Fail(f"after the solve, the widget reads {after}")
    finally:
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)


def _web_bot_auth(ctx):
    code, _, _ = ctx.req("GET", "/.well-known/http-message-signatures-directory", retry_503=False)
    if code != 200:
        ctx.note("no Web Bot Auth key on this target: the refusal of a signing browser is not exercised")
        return
    m = _Mcp(ctx, SOLVE_PATH)
    m.tools()
    bid, _, _ = _create_running(ctx, {"web_bot_auth": True, "name": f"giga-captcha-wba-{os.urandom(3).hex()}"})
    try:
        res = m.call("browser_captcha_solve", {"browser_id": bid, "timeout_s": 5})
        if not res.get("isError") or "Web Bot Auth" not in _text(res):
            raise Fail(f"browser_captcha_solve on a web_bot_auth browser -> {_text(res)[:300]}")
        ctx.metric("mcp_captcha_wba_refused", True)
    finally:
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)

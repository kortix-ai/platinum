"""MCP browser tools: an agent drives a Platinum browser through the MCP server, never seeing a CDP URL.

One check runs this checkout's MCP server (packages/mcp/index.ts under bun, stdio) against the target
with every tool group granted, and walks what an agent does: create a browser, open a page, read it,
click, take a screenshot, evaluate, pause it, wake it by reading the page again (connecting wakes a
paused browser), and delete it. Every tool result is searched for a CDP URL or token. Where browsers
are switched off the check asserts the one off message instead.

Needs bun on the runner. The first run installs packages/sdk-ts (and builds it) and packages/mcp from
their lockfiles if their node_modules are missing.
"""
import json
import os
import re
import shutil
import subprocess
import time

from core import Fail, Skip, check, clock

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
MCP = os.path.join(REPO, "packages", "mcp")
SDK = os.path.join(REPO, "packages", "sdk-ts")
BROWSER_TOOLS = {
    "browser_create", "browser_list", "browser_get", "browser_pause", "browser_resume", "browser_delete",
    "browser_navigate", "browser_read_page", "browser_screenshot", "browser_click", "browser_type",
    "browser_press_key", "browser_evaluate", "browser_wait_for", "browser_tab_list", "browser_tab_new",
    "browser_tab_switch", "browser_tab_close",
}
LEAK = re.compile(r"wss?://|[?&]t=[A-Za-z0-9]")
PAGE = ("data:text/html,<title>giga mcp</title><h1>hello from giga</h1>"
        "<button id=b onclick=\"document.getElementById('o').textContent='clicked'\">go</button><div id=o>idle</div>")


def _prepare():
    if not shutil.which("bun"):
        raise Skip("needs bun on the runner")
    steps = []
    if not os.path.exists(os.path.join(SDK, "dist", "index.js")):
        steps += [(SDK, ["bun", "install", "--frozen-lockfile"]), (SDK, ["bun", "run", "build"])]
    if not os.path.isdir(os.path.join(MCP, "node_modules", "@modelcontextprotocol")):
        steps += [(MCP, ["bun", "install", "--frozen-lockfile"])]
    for cwd, cmd in steps:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=600)
        if r.returncode:
            raise Fail(f"{' '.join(cmd)} in {os.path.relpath(cwd, REPO)} failed: {(r.stderr or r.stdout)[-300:]}")


class _Mcp:
    """JSON-RPC over the MCP server's stdio."""

    def __init__(self, ctx):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PT_", "PLATINUM_"))}
        env.update({"PT_API_URL": ctx.t.api, "PT_TOKEN": ctx.t.key, "PT_MCP_PERMISSIONS": "read,exec,write,manage"})
        self.p = subprocess.Popen(["bun", os.path.join(MCP, "index.ts")], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, env=env, cwd=MCP)
        self.n = 0

    def rpc(self, method, params, timeout=300):
        self.n += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}) + "\n")
        self.p.stdin.flush()
        end = time.time() + timeout
        while time.time() < end:
            line = self.p.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("id") == self.n:
                return msg
        raise Fail(f"no reply to {method} from the MCP server: {self.p.stderr.read()[-300:] if self.p.poll() is not None else ''}")

    def call(self, name, args, timeout=300):
        res = self.rpc("tools/call", {"name": name, "arguments": args}, timeout=timeout).get("result") or {}
        blob = json.dumps(res)
        if LEAK.search(blob):
            raise Fail(f"{name}: a CDP URL or token reached the tool result")
        return res

    def close(self):
        self.p.kill()


def _text(res):
    return "\n".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text")


def _ok(name, res):
    if res.get("isError"):
        raise Fail(f"{name} -> error: {_text(res)[:300]}")
    return res.get("structuredContent") or {}


@check("mcp.browser_tools", "browsers", kind="correctness", cost="heavy")
def mcp_browser_tools(ctx):
    _prepare()
    code, b, _ = ctx.req("GET", "/v1/browsers?limit=1")
    m = _Mcp(ctx)
    bid = None
    try:
        m.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "giga", "version": "1"}})
        m.p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        m.p.stdin.flush()
        names = {t.get("name") for t in m.rpc("tools/list", {}).get("result", {}).get("tools", [])}
        missing = BROWSER_TOOLS - names
        if missing:
            raise Fail(f"tools/list lacks {sorted(missing)}")
        if code == 404:
            res = m.call("browser_list", {})
            if not res.get("isError") or "Browsers are not enabled" not in _text(res):
                raise Fail(f"browsers are off, but browser_list said: {_text(res)[:200]}")
            ctx.metric("browsers_enabled", False)
            ctx.note("browsers are switched off on this target: asserted the off message only")
            return
        if code != 200:
            raise Fail(f"GET /v1/browsers -> {code}: {str(b)[:200]}")
        ctx.metric("browsers_enabled", True)

        ctx.reserve()
        t0 = clock()
        res = m.call("browser_create", {"name": f"giga-mcp-{os.urandom(3).hex()}"})
        if res.get("isError") and "image is still being built" in _text(res):
            raise Skip("the browser template is not built on this target")
        bid = _ok("browser_create", res).get("id")
        ctx.time("mcp_browser_create", (clock() - t0) * 1000)
        code, row, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code == 200 and isinstance(row, dict) and row.get("sandbox_id"):
            ctx.adopt(row["sandbox_id"])

        t0 = clock()
        nav = _ok("browser_navigate", m.call("browser_navigate", {"browser_id": bid, "url": PAGE}))
        ctx.time("mcp_first_navigate", (clock() - t0) * 1000)
        if nav.get("title") != "giga mcp" or not nav.get("loaded"):
            raise Fail(f"browser_navigate -> {nav}")
        text = _ok("browser_read_page", m.call("browser_read_page", {"browser_id": bid})).get("content", "")
        if "hello from giga" not in text:
            raise Fail(f"browser_read_page text = {text[:200]!r}")
        _ok("browser_click", m.call("browser_click", {"browser_id": bid, "selector": "#b"}))
        got = _ok("browser_read_page", m.call("browser_read_page", {"browser_id": bid, "selector": "#o"})).get("content")
        if got != "clicked":
            raise Fail(f"after browser_click #o reads {got!r}")
        shot = m.call("browser_screenshot", {"browser_id": bid})
        _ok("browser_screenshot", shot)
        if not any(c.get("type") == "image" and c.get("mimeType") == "image/jpeg" for c in shot.get("content", [])):
            raise Fail("browser_screenshot returned no JPEG image")
        ev = _ok("browser_evaluate", m.call("browser_evaluate", {"browser_id": bid, "expression": "6 * 7"}))
        if ev.get("result") != "42":
            raise Fail(f"browser_evaluate 6 * 7 -> {ev}")

        p = _ok("browser_pause", m.call("browser_pause", {"browser_id": bid}))
        if p.get("status") != "paused":
            raise Fail(f"browser_pause -> {p}")
        t0 = clock()
        woke = m.call("browser_tab_list", {"browser_id": bid})
        _ok("browser_tab_list after pause", woke)
        ctx.time("mcp_wake_by_connect", (clock() - t0) * 1000)
        if "woke it" not in _text(woke):
            ctx.note(f"tab list after pause did not report a wake: {_text(woke)[:160]}")
        code, row, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or row.get("status") != "running":
            raise Fail(f"after a page tool on a paused browser, GET -> {code} {str(row)[:160]}")
    finally:
        if bid:
            res = m.call("browser_delete", {"browser_id": bid})
            if not (res.get("structuredContent") or {}).get("deleted"):
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        m.close()
    code, row, _ = ctx.req("GET", f"/v1/browsers/{bid}")
    if code != 200 or row.get("status") != "deleted":
        raise Fail(f"after browser_delete, GET -> {code} {str(row)[:160]}")

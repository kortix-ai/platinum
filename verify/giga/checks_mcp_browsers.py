"""MCP browser tools: an agent drives a Platinum browser through the MCP server, never seeing a CDP URL.

One check speaks JSON-RPC to the target's own MCP endpoint (POST /mcp, the control plane serving
packages/mcp with its default tool groups read, exec and write), so the runner needs nothing but
Python and the target runs the code under test. It walks what an agent does: open a page, read it,
click, take a screenshot, evaluate, pause it, and wake it by reading its tabs (connecting wakes a
paused browser). It asks for every toolset (?toolsets=all), so an org with the lean default
(flags.mcp_hosted_lean_default, browser tools on request) still lists them. browser_create and
browser_delete are manage tools, which the default grant leaves out: tools/list must lack them, and
the browser is made and deleted over the REST API. Every tool
result is searched for a CDP URL or token. Browsers are off by default: where the target gives an
operator credential, browsers_on() switches them on for the check (so it is serial), and puts them
back after.
"""
import json
import os
import re

from checks_browsers import browsers_on
from core import Fail, check, clock

# Registered by the endpoint (groups read, exec, write).
TOOLS = {
    "browser_list", "browser_get", "browser_pause", "browser_resume",
    "browser_navigate", "browser_read_page", "browser_screenshot", "browser_click", "browser_type",
    "browser_press_key", "browser_evaluate", "browser_wait_for", "browser_tab_list", "browser_tab_new",
    "browser_tab_switch", "browser_tab_close",
}
MANAGE = {"browser_create", "browser_delete"}
LEAK = re.compile(r"wss?://|[?&]t=[A-Za-z0-9]")
PAGE = ("data:text/html,<title>giga mcp</title><h1>hello from giga</h1>"
        "<button id=b onclick=\"document.getElementById('o').textContent='clicked'\">go</button><div id=o>idle</div>")
ACCEPT = {"Accept": "application/json, text/event-stream"}


class _Mcp:
    """JSON-RPC over the target's stateless MCP endpoint: one POST per message."""

    def __init__(self, ctx):
        self.ctx, self.n = ctx, 0

    def rpc(self, method, params, timeout=300):
        self.n += 1
        msg = {"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}
        # No 503 retry: a tools/call is not idempotent in general.
        code, b, _ = self.ctx.req("POST", "/mcp?toolsets=all", msg, timeout=timeout, retry_503=False, headers=ACCEPT)
        if code != 200 or not isinstance(b, dict) or b.get("id") != self.n:
            raise Fail(f"POST /mcp {method} -> {code}: {str(b)[:300]}")
        if "error" in b:
            raise Fail(f"POST /mcp {method} -> JSON-RPC error {str(b['error'])[:300]}")
        return b.get("result") or {}

    def call(self, name, args, timeout=300):
        res = self.rpc("tools/call", {"name": name, "arguments": args}, timeout=timeout)
        if LEAK.search(json.dumps(res)):
            raise Fail(f"{name}: a CDP URL or token reached the tool result")
        return res


def _text(res):
    return "\n".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text")


def _ok(name, res):
    if res.get("isError"):
        raise Fail(f"{name} -> error: {_text(res)[:300]}")
    return res.get("structuredContent") or {}


@check("mcp.browser_tools", "browsers", kind="correctness", cost="heavy", serial=True)
def mcp_browser_tools(ctx):
    """An agent drives a browser end to end through the target's MCP endpoint's browser tools."""
    with browsers_on(ctx):
        _drive(ctx)


def _drive(ctx):
    m = _Mcp(ctx)
    m.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "giga", "version": "1"}})
    names = {t.get("name") for t in m.rpc("tools/list", {}).get("tools", [])}
    if TOOLS - names:
        raise Fail(f"tools/list lacks {sorted(TOOLS - names)}")
    if MANAGE & names:
        raise Fail(f"tools/list offers manage tools {sorted(MANAGE & names)} without the manage group")
    ctx.metric("mcp_browser_tools", len(TOOLS & names))
    listed = _ok("browser_list", m.call("browser_list", {}))
    if not isinstance(listed.get("browsers"), list):
        raise Fail(f"browser_list -> {str(listed)[:200]}")

    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-mcp-{os.urandom(3).hex()}"}, timeout=240,
                            retry_503=False, headers={"Idempotency-Key": f"giga-{ctx.run_id}-{os.urandom(4).hex()}"})
    if code != 201 or not isinstance(made, dict) or not str(made.get("id", "")).startswith("brw_"):
        raise Fail(f"POST /v1/browsers -> {code}: {str(made)[:200]}")
    bid = made["id"]
    if made.get("sandbox_id"):
        ctx.adopt(made["sandbox_id"])  # the safety net if this check dies before its own delete
    try:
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
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    code, row, _ = ctx.req("GET", f"/v1/browsers/{bid}")
    if code != 200 or row.get("status") != "deleted":
        raise Fail(f"after DELETE, GET -> {code} {str(row)[:160]}")

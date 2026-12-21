"""Hosted MCP toolsets and the opt-in manage group: what an agent's client sees in tools/list.

The target's own MCP endpoint (POST /mcp, mcpHttp.ts) registers tools by permission group
(?permissions=) and, orthogonally, by product area (?toolsets=: sandbox, volumes, browser, runners,
secrets, apps, or all). This walks what a client configures and asserts the listed tools: an area alone
lists only that area's tools, ?toolsets=all lists every area, manage is granted only when asked for,
a bad value is a 400 that names the valid ones, and a combination with no tool is a 400 (no_tools).
It also records how many bytes of tool definitions (description + input schema, what a model reads)
the default and the lean set carry.
Nothing is created: tools/list only.
"""
import json

from core import Fail, check

ACCEPT = {"Accept": "application/json, text/event-stream"}


def _area(name):
    if name.startswith("browser_"):
        return "browser"
    if name.startswith("volume_") or name.startswith("sandbox_volume_"):
        return "volumes"
    if name.startswith("runner_"):
        return "runners"
    if name.startswith("secret_") or name == "sandbox_secrets_list":
        return "secrets"
    if name.startswith("app_"):
        return "apps"
    return "sandbox"


def _tools(ctx, query):
    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    code, b, _ = ctx.req("POST", f"/mcp{query}", msg, timeout=60, retry_503=False, headers=ACCEPT)
    if code != 200 or not isinstance(b, dict) or "error" in b:
        raise Fail(f"POST /mcp{query} tools/list -> {code}: {str(b)[:300]}")
    return (b.get("result") or {}).get("tools") or []


def _model_bytes(tools):
    return sum(len(json.dumps({"d": t.get("description"), "i": t.get("inputSchema")})) for t in tools)


@check("mcp.hosted_toolsets", "mcp", kind="correctness", cost="light")
def mcp_hosted_toolsets(ctx):
    """?toolsets= and ?permissions=...,manage shape the hosted endpoint's tools/list."""
    full = _tools(ctx, "?toolsets=all")
    areas = {_area(t["name"]) for t in full}
    if areas != {"sandbox", "volumes", "browser", "runners", "secrets", "apps"}:
        raise Fail(f"?toolsets=all lists areas {sorted(areas)}")
    unasked = sorted(t["name"] for t in _tools(ctx, "") if _area(t["name"]) == "apps")
    if unasked:
        raise Fail(f"app tools load only when asked for, yet with no ?toolsets= the list has {unasked}")
    if any(t["name"] in ("sandbox_create", "browser_create") for t in full):
        raise Fail("the default grant lists manage tools without ?permissions=...,manage")

    sandbox = _tools(ctx, "?toolsets=sandbox")
    outside = sorted(t["name"] for t in sandbox if _area(t["name"]) != "sandbox")
    if outside or not any(t["name"] == "run_code" for t in sandbox):
        raise Fail(f"?toolsets=sandbox lists {outside or 'no run_code'}")

    lean = _tools(ctx, "?toolsets=sandbox,volumes,runners")
    if {_area(t["name"]) for t in lean} - {"sandbox", "volumes", "runners"}:
        raise Fail(f"the lean set lists {sorted({t['name'] for t in lean if _area(t['name']) in ('browser', 'secrets')})}")
    expected = sorted(t["name"] for t in full if _area(t["name"]) in ("sandbox", "volumes", "runners"))
    if sorted(t["name"] for t in lean) != expected:
        raise Fail("the lean set differs from the full list restricted to its areas")
    ctx.metric("mcp_tools_full", len(full))
    ctx.metric("mcp_tools_lean", len(lean))
    ctx.metric("mcp_tool_bytes_full", _model_bytes(full))
    ctx.metric("mcp_tool_bytes_lean", _model_bytes(lean))

    managed = {t["name"] for t in _tools(ctx, "?permissions=read,exec,write,manage&toolsets=sandbox,browser")}
    for need in ("sandbox_create", "sandbox_delete", "browser_create", "run_code", "browser_navigate"):
        if need not in managed:
            raise Fail(f"?permissions=...,manage&toolsets=sandbox,browser lacks {need}")
    if any(_area(n) not in ("sandbox", "browser") for n in managed):
        raise Fail("manage widened the areas beyond the requested toolsets")

    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    code, b, _ = ctx.req("POST", "/mcp?toolsets=shell", msg, timeout=60, retry_503=False, headers=ACCEPT)
    if code != 400 or not isinstance(b, dict) or b.get("code") != "invalid_toolsets":
        raise Fail(f"?toolsets=shell -> {code}: {str(b)[:200]}")
    # A combination with no tool is refused with a reason, not served as a server without tools/list.
    code, b, _ = ctx.req("POST", "/mcp?permissions=write&toolsets=runners", msg, timeout=60, retry_503=False, headers=ACCEPT)
    if code != 400 or not isinstance(b, dict) or b.get("code") != "no_tools":
        raise Fail(f"?permissions=write&toolsets=runners -> {code}: {str(b)[:200]}")

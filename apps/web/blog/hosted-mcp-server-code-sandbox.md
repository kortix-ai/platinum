---
title: "Hosted MCP server sandbox: run code from one URL"
description: "Connect an agent to a hosted MCP server sandbox, follow a real code-execution call, and choose between local stdio and remote HTTP."
date: 2026-12-14
author: Platinum Team
tags: [mcp, code-execution]
cover: code-interpreter
---

Platinum (platinum.dev) provides a hosted MCP server sandbox: connect an HTTP-capable MCP client to `https://api.platinum.dev/mcp` with an API key to run code and commands in an isolated microVM. Omit `sandbox_id` on `run_code` or `run_command` to reuse or create a small default sandbox. The client needs no local Platinum process.

[Running compute](/docs/billing) costs **$0.0324 per vCPU-hour plus $0.0108 per GiB-hour RAM**, with disk and egress billed separately. The production call below reported one vCPU; its output does not report RAM or disk size. Add prepaid credits before creating a sandbox.

![An MCP client sends its API key to the hosted server, which runs code in a separate sandbox](/blog/hosted-mcp-server-code-sandbox/http-boundary.svg)

## Choose where the MCP server runs

Stdio starts a local CLI process and communicates over its standard input and output. Hosted clients send HTTPS requests to Platinum. Both execute code in a cloud sandbox.

| Decision | Local Platinum stdio | Hosted Platinum HTTP |
|---|---|---|
| Server process | Client starts `pt mcp start` | Platinum operates `api.platinum.dev/mcp` |
| Credential storage | CLI credentials file | Client's secure credential configuration |
| Tool availability | CLI permission groups | Hosted server's tool set |
| Authorization | API key scopes; optional CLI confinement flags | API key scopes |
| Execution location | Platinum sandbox | Platinum sandbox |
| Client requirement | Can launch a local process | Supports Streamable HTTP and custom headers |

## Follow one HTTP call

For an HTTP-only client, configure Streamable HTTP at `https://api.platinum.dev/mcp`, securely store a bearer key with execution access, and send it in the `Authorization` header. Include your operator contact email in `User-Agent` on every request, as the [automation policy](https://www.platinum.dev/automation.md) requires. Call `run_code` with `lang: python` and your code.

This raw replay of an observed Platinum exchange ran against production on **14 December 2026 (UTC)**. Its redacted credential stays redacted; use a protocol-aware MCP client for initialization and response handling.

```python
import json, urllib.request

def mcp(method, params):
    req = urllib.request.Request(
        "https://api.platinum.dev/mcp",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
        headers={"Authorization": "Bearer pt_live_…", "Content-Type": "application/json",
                 "Accept": "application/json, text/event-stream", "User-Agent": "demo-agent (ops@example.com)"})
    return json.loads(urllib.request.urlopen(req).read())["result"]

tools = [t["name"] for t in mcp("tools/list", {})["tools"]]
print(len(tools), "tools, e.g.", tools[:4])
out = mcp("tools/call", {"name": "run_code", "arguments": {
    "lang": "python", "code": "import platform, os; print(platform.system(), platform.release(), os.cpu_count(), 'vCPU')"}})
print(out["content"][0]["text"])
```

Verbatim output:

```text
47 tools, e.g. ['run_command', 'run_code', 'fs_read', 'fs_write']
[sandbox sbx_01M9TGQZJKN0ZRBC6Z2TWQANW4 (auto-created: ephemeral default, auto-stops after ~15m idle, archives 7d after that, self-deletes 30d after it last stopped)]
exit_code: 0
--- stdout ---
Linux 6.8.0-88-generic 1 vCPU
```

The 47 tools are the count returned in this run, not the documentation's stated default. Use the returned sandbox identifier to inspect its state in the dashboard. The [default lifecycle](/docs/agents#use-the-default-sandbox) stops it after 15 idle minutes and starts it on the next command. Stopped disk still bills; delete the sandbox when finished instead of waiting for cleanup.

## Keep the key outside executed code

Mint an expiring key with only the [API scopes](/docs/api-keys) the workflow needs. A `sandbox:<id>` key reaches that sandbox and its direct children, and permits creating children. For that narrower workflow, supply an explicit `sandbox_id` rather than relying on the demo's default-sandbox behavior.

The [HTTP endpoint](/docs/agents#connect-over-http) reports `403 insufficient_scope` as a tool error when a call exceeds its key's scopes. Tool visibility is not authorization. Review execution calls before granting them: isolation does not stop authorized code from changing files inside its sandbox.

## Pick the connection that fits

- **Choose Celesto** when browser-based OAuth and explicit computer-size selection fit better; its [hosted MCP server](https://celesto.ai/docs/cloud/mcp-server) also accepts bearer keys and runs commands on named cloud computers.
- **Choose Blaxel** when you want an endpoint tied to an already deployed sandbox; its [sandbox MCP server](https://docs.blaxel.ai/Sandboxes/MCP) exposes process and file tools with bearer-only authentication. OAuth belongs to its separate resource-management endpoint.

Sources checked December 2026: Platinum [agents](/docs/agents), [sandboxes](/docs/sandboxes), [billing](/docs/billing) and [API keys](/docs/api-keys); Celesto [MCP](https://celesto.ai/docs/cloud/mcp-server); Blaxel [sandbox MCP](https://docs.blaxel.ai/Sandboxes/MCP) and [endpoint types](https://docs.blaxel.ai/skills-mcp).

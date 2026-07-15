---
icon: Bot
title: AI Agents
description: MCP server, agent skill, llms.txt, OpenAPI — wire Platinum into any agent.
---

Platinum ships hooks for AI agents: an MCP server, an agent skill, `llms.txt`, and an OpenAPI 3.1 spec.

## MCP server

The MCP server is a stdio JSON-RPC process that exposes 20 sandbox tools to any MCP-capable client. It is published as `@platinum-dev/mcp` (bin: `platinum-mcp`) — run it with `npx -y @platinum-dev/mcp` or `bunx @platinum-dev/mcp`.

### Add to your client

The same config works for Claude Code (`.mcp.json` at the project root, or `claude mcp add --scope user`), Cursor (`.cursor/mcp.json`), and Windsurf (`~/.codeium/windsurf/mcp_config.json`):

```json
{
  "mcpServers": {
    "platinum": {
      "command": "npx",
      "args":    ["-y", "@platinum-dev/mcp"],
      "env":     {
        "PT_API_URL": "https://api.platinum.dev",
        "PT_TOKEN":   "pt_live_…"
      }
    }
  }
}
```

Running from a checkout instead: `"command": "bun", "args": ["run", "<repo>/packages/mcp/index.ts"]`.

`PT_TOKEN` is required — the server refuses to start without it (exit code 2). Mint one in the dashboard under Account → API keys. On startup the server prints its success signal to stderr and identifies itself as `serverInfo.name: "platinum-mcp"`:

```
[platinum-mcp] ready · API=https://api.platinum.dev · v0.1.0
```

### Tools exposed

```
sandbox_create   sandbox_list   sandbox_get   sandbox_delete
exec             run_code       fork          pause          resume
file_read        file_write     file_list     file_find      file_grep
session_create   session_exec   git_clone
template_list    template_from_image          metrics
```

Each tool's JSON schema appears in the MCP `tools/list` response. Only the four lifecycle tools carry a `sandbox_` prefix. Exec and file semantics (limits, encodings, error shapes) are documented in [Exec & Files](exec-files.md).

`session_create` and `session_exec` keep a working directory across calls; `git_clone` wraps `exec` with `git`. Two caveats: sessions live in the MCP server's memory and do not survive a server restart, and background processes do not persist between calls.

> **Runtime selection:** `sandbox_create` defaults to `pt-base`, which includes
> Python 3 and `sh`. Build a runtime-specific template first when you need Node,
> a different Python version, or additional system packages.

### Verify it works

```bash
PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… npx -y @platinum-dev/mcp <<EOF
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_list","arguments":{"limit":1}}}
EOF
```

Expect the `[platinum-mcp] ready` banner on stderr and all 20 tools in the `tools/list` response.

## Agent skill

Skills are short, model-facing instructions that tell an agent how to use a tool. Platinum ships one at `skills/platinum/SKILL.md` (skill name: `platinum`). Copy it into wherever your agent reads skills from — typically `.claude/skills/platinum/SKILL.md`:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

## `llms.txt` — single-file API summary

```bash
GET https://www.platinum.dev/llms.txt
```

A curated plaintext summary of the core endpoints — body shapes, one-line descriptions, parameter notes. It is the fastest supported reference for common workflows.

## OpenAPI 3.1 spec

```bash
GET https://api.platinum.dev/openapi.json
```

The OpenAPI 3.1 document is generated from the live route table, so paths,
methods, parameters, and authentication stay current. Core sandbox operations
also have typed request and response schemas. Other operations currently use
the REST guide as their body contract; use the supported SDKs when you need a
fully typed client.

Agents written against the SDKs don't need generated clients: the TypeScript SDK is `@platinum-dev/sdk`, and Python agents get full parity — including an `AsyncPlatinum` async client — from `pip install platinum-sdk` (`from platinum import Platinum, AsyncPlatinum`). See [SDKs & CLI](sdks.md).

## Create-body compatibility aliases

`POST /v1/sandboxes` accepts common SDK-style field spellings alongside the native shape: `templateID` is mapped to `template`, and `metadata` / `envVars` are accepted as-is. `timeoutMs` is **not** a field — it is silently stripped, and the sandbox is created with `auto_stop_minutes: 0` (never stops). Set `auto_stop_minutes` explicitly if you need an idle timeout.

## Common agent recipes

**Fork-on-uncertain-action** — `fork()` returns a plain `{ id, forked_from, snapshot_id, state }` result, not a live handle. Rehydrate a `Sandbox` with `connect()` and wait for it to run before exec:

```ts
import { Platinum, Sandbox } from "@platinum-dev/sdk";

async function tryAction(dn: Platinum, parent: Sandbox, action: string[]) {
  const { id } = await parent.fork();
  const fork = await dn.sandboxes.connect(id);
  await fork.waitRunning();
  const r = await fork.exec(action);
  if (r.exit_code === 0) return { keep: fork, result: r };
  await fork.delete();
  return { keep: parent, result: r };
}
```

**Long-running agent with state** — set `auto_stop_minutes: 30` + `auto_archive_days: 7`. When the agent's user comes back and hits a preview URL, the edge proxy auto-resumes the sandbox from `stopped` or `archived`, waiting up to 30 s for it to boot. Between sessions, stopped sandboxes bill disk storage (GiB-hours) when storage billing is enabled; archived sandboxes accrue nothing.

**Per-user sandboxes with billing** —
```ts
const sbx = await dn.sandboxes.create({
  template: "py3-data",
  metadata: { user_id: user.id, plan: user.plan },
  auto_stop_minutes: user.plan === "free" ? 10 : 60,
});
```

`GET /v1/billing/usage` returns the org roll-up: `{since, by_event, total_micros, total_usd}`. For per-user attribution, use `?group=sandbox` and join the breakdown with each sandbox's `metadata` from `GET /v1/sandboxes`. `?since_ms=` sets the window (default 30 days); `?series=hour|day` gives a time series; `?org_id` is admin-only.

## See also

- **[Webhooks](webhooks.md)** — listen for `sandbox.created` / `sandbox.state_updated` / `sandbox.deleted` events to drive your agent's state machine (a stop shows up as `sandbox.state_updated`; there is no `sandbox.stopped` event)
- **[Exec & Files](exec-files.md)** — ground truth for exec and file-transfer behavior
- **[SDKs & CLI](sdks.md)** — TypeScript and Python clients, `pt` CLI
- **[Persistence](persistence.md)** — fork is the killer agent primitive

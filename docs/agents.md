---
icon: Bot
title: AI agents
description: MCP server, agent skill, llms.txt, OpenAPI — wire Platinum into any agent.
---

Platinum plugs into any agent: MCP server, agent skill, llms.txt, OpenAPI. Each sandbox is its own microVM — agent-generated code runs behind a hypervisor boundary. Start with the [Quickstart](quickstart.md), then the [TypeScript](sdk/typescript.md) or [Python](sdk/python.md) SDK.

## Run the MCP server

The server exposes 20 sandbox tools to any MCP-capable client over stdio JSON-RPC. Run it from a repo checkout after `bun install` in `packages/mcp`.

One config works for Claude Code (`.mcp.json` at the project root, or `claude mcp add --scope user`), Cursor (`.cursor/mcp.json`), and Windsurf (`~/.codeium/windsurf/mcp_config.json`):

```json
{
  "mcpServers": {
    "platinum": {
      "command": "bun",
      "args":    ["<repo>/packages/mcp/index.ts"],
      "env":     {
        "PT_API_URL": "https://api.platinum.dev",
        "PT_TOKEN":   "pt_live_…"
      }
    }
  }
}
```

Mint `PT_TOKEN` under [API keys](api-keys.md) — the server won't start without it (exit code 2). On startup it prints its success signal to stderr:

```
[platinum-mcp] ready · API=https://api.platinum.dev · v0.1.0
```

### Pick a tool

| Group | Tools |
|---|---|
| Lifecycle | `sandbox_create` `sandbox_list` `sandbox_get` `sandbox_delete` `fork` `pause` `resume` |
| Exec | `exec` `run_code` |
| Files | `file_read` `file_write` `file_list` `file_find` `file_grep` |
| Sessions | `session_create` `session_exec` |
| Git | `git_clone` |
| Templates / metrics | `template_list` `template_from_image` `metrics` |

Tool JSON schemas come back from `tools/list`. `git_clone` wraps `exec`. Exec and file semantics: [Exec](exec.md), [Filesystem](filesystem.md).

Sessions keep a working directory across `session_exec` calls. They live in the MCP server's memory and don't survive a restart. Env vars and background processes don't persist between calls.

`sandbox_create` defaults to the `pt-base` template — busybox only, no Python, Node, git. Build a runtime-capable template (`template_from_image`, e.g. `python:3.13-slim`), or `run_code` and `git_clone` fail.

### Smoke-test it

```bash
PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… bun <repo>/packages/mcp/index.ts <<EOF
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sandbox_list","arguments":{"limit":1}}}
EOF
```

Expect the ready banner on stderr and all 20 tools from `tools/list`.

## Install the agent skill

Copy `skills/platinum/SKILL.md` (skill name `platinum`), a model-facing SDK cheat sheet, wherever your agent reads skills:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

## Use llms.txt and OpenAPI

| URL | Contents |
|---|---|
| `https://platinum.dev/llms.txt` | Docs index — every page with URL + one-line description |
| `https://platinum.dev/llms-full.txt` | Full docs corpus in one file |
| `https://api.platinum.dev/openapi.json` | OpenAPI 3.1 spec — every path, request/response body, auth scheme. Browsable as the [API reference](/docs/api) |

## Fork on uncertain actions

`fork()` returns `{ id, forked_from, snapshot_id, state }`, not a live handle. Connect and wait before exec:

```ts
import { Platinum, Sandbox } from "@platinum-dev/sdk";

async function tryAction(pt: Platinum, parent: Sandbox, action: string[]) {
  const { id } = await parent.fork();
  const fork = await client.sandboxes.connect(id);
  await fork.waitRunning();
  const r = await fork.exec(action);
  if (r.exit_code === 0) return { keep: fork, result: r };
  await fork.delete();
  return { keep: parent, result: r };
}
```
```python
from platinum import Platinum, Sandbox

def try_action(pt: Platinum, parent: Sandbox, action: list[str]):
    res = parent.fork()
    fork = client.sandboxes.connect(res["id"])
    fork.wait_running()
    r = fork.exec(action)
    if r.exit_code == 0:
        return fork, r
    fork.delete()
    return parent, r
```

## Give each user a sandbox

Tag with `metadata`, cap idle time per plan:

```ts
const sbx = await client.sandboxes.create({
  template: "py3-data",
  metadata: { user_id: user.id, plan: user.plan },
  auto_stop_minutes: user.plan === "free" ? 10 : 60,
});
```
```python
sbx = client.sandboxes.create(
    template="py3-data",
    metadata={"user_id": user.id, "plan": user.plan},
    auto_stop_minutes=10 if user.plan == "free" else 60,
)
```

`GET /v1/billing/usage?group=sandbox` breaks usage down per sandbox — join on `metadata` for attribution. See [Billing](billing.md).

## Send SDK-style create bodies

`POST /v1/sandboxes` accepts SDK-style spellings:

| Field | Behavior |
|---|---|
| `templateID` | Maps to `template` |
| `env` | Merges into `envVars` |
| `metadata` | Passes through (16 KiB cap) |
| Unknown fields (e.g. `timeoutMs`) | Silently stripped |
| `type` | Defaults to `"persistent"`, i.e. `auto_stop_minutes: 0` — set explicitly for an idle timeout |

## See also

- [Webhooks](webhooks.md) — `sandbox.created` / `sandbox.state_updated` / `sandbox.deleted` drive your agent's state machine (stops arrive as `sandbox.state_updated` — no `sandbox.stopped` event)
- [Snapshots](snapshots.md) — fork is the agent primitive: snapshot + clone in one call
- [Templates](templates.md) — build runtime-capable images for `run_code`

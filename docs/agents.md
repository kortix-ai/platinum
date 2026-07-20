---
icon: Bot
title: AI agents
description: MCP server, agent skill, llms.txt, OpenAPI — wire Platinum into any agent.
---

Platinum plugs into any agent through an MCP server, an agent skill, llms.txt, and an OpenAPI spec. Each sandbox is an isolated microVM — a safe place to run agent-generated code. Start with the [Quickstart](quickstart.md), then the [TypeScript](sdk/typescript.md) or [Python](sdk/python.md) SDK.

## Run the MCP server

The MCP server (v0.3.0) exposes 17 task-shaped tools to any MCP client. The first-party path is the `pt` CLI: it reads your key from the OS keychain, so no token is ever written into an agent config file.

```sh
pt login                    # once — key goes into the OS keychain
pt mcp init claude          # or: cursor | windsurf
```

`pt mcp init` merges the server entry below into the agent's config (Claude Code via `claude mcp add --scope user`, Cursor `~/.cursor/mcp.json`, Windsurf `~/.codeium/windsurf/mcp_config.json`). `pt mcp config` prints the same snippet for manual setup:

```json
{
  "mcpServers": {
    "platinum": {
      "type":    "stdio",
      "command": "pt",
      "args":    ["mcp", "start", "--permissions", "read,exec,write"]
    }
  }
}
```

`pt mcp start` runs the server on stdio and picks up the keychain key at launch. For env-configured use (npx / CI), run the stdio entry directly with a minted [API key](api-keys.md); it refuses to start without `PT_TOKEN`:

```sh
PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… bun packages/mcp/index.ts
```

On startup the server logs a ready line to stderr:

```
[platinum-mcp] ready · API=https://api.platinum.dev · v0.3.0 · tools=read,exec,write
```

### Permissions and scoping

Tools register in four groups. A tool outside the granted set is never registered, so the model never sees it. A fresh `pt mcp init` grants `read,exec,write` (11 tools); `manage` is opt-in.

| Flag on `pt mcp start` | Effect |
|---|---|
| `--permissions read,exec,write,manage` | Choose the groups to register. Default is `read,exec,write`; `manage` (create/delete/expose/egress) is opt-in (env: `PT_MCP_PERMISSIONS`) |
| `--readonly` | Register only the `read` group |
| `--allow-public-expose` | Permit `sandbox_expose` with `public:true` (default: private tokenized URLs only) |
| `--confine-sandbox <id>` | Hard-lock every tool to one sandbox: a foreign `sandbox_id` is rejected, and `sandbox_create` / `sandbox_delete` are not registered |
| `--sandbox <id>` | Pin the default-sandbox tools to one box without hard confinement (never auto-creates) |

### The 17 tools

`sandbox_id` is **optional** on every exec and filesystem tool: exec tools reuse or create a small ephemeral default sandbox, filesystem tools reuse it but never create one (a read never spawns a billable VM). Every result echoes the sandbox it ran on.

| Group | Tool | `sandbox_id` | Purpose |
|---|---|---|---|
| **read** | `sandbox_list` | — | List your org's sandboxes (recover ids, check state) |
| | `template_list` | — | List guest-image templates for `sandbox_create` |
| | `fs_read` | optional | Read a file (`encoding: utf8` paged on UTF-8 boundaries, or `base64`) |
| | `fs_list` | optional | List a directory |
| | `fs_search` | optional | `mode: name` glob on filenames, or `mode: content` regex grep |
| | `fs_stat` | optional | Stat a path (exists / size / mode / mtime); missing is not an error |
| **exec** | `run_command` | optional | Run a shell command via `sh -c` |
| | `run_code` | optional | Run a `python` / `node` / `bash` / `sh` snippet |
| **write** | `fs_write` | optional | Write a file (`utf8` / `base64`, 5 MB cap) |
| | `fs_mkdir` | optional | Create a directory (`mkdir -p`) |
| | `fs_delete` | optional | Delete a file or directory (`recurse` for non-empty) |
| **manage** | `sandbox_create` | — | Create a sandbox microVM (template, size, optional `region`) |
| | `sandbox_delete` | `ids[]` | Delete one or more sandboxes (batch) |
| | `sandbox_expose` | required | Expose a port and return the preview URL |
| | `sandbox_unexpose` | required | Remove a port exposure |
| | `sandbox_revoke_exposure` | required | Revoke one leaked preview-URL token |
| | `sandbox_set_egress` | required | Set outbound policy (`block_all` / `allow_only` / `block` / `allow_all`) |

Under `--confine-sandbox`, the thirteen sandbox-bound tools (every exec and filesystem tool plus the four expose/egress tools) are locked to the confined id; `sandbox_list` then reports only that box, and `template_list` is unaffected.

Behavior every agent gets: a stopped default box is auto-resumed once then retried; timeouts return partial output; all output is capped by one shared ~50 KB budget across stdout and stderr (lower it with `max_bytes`) with the cut clearly marked; `429` / `402` errors say **do not retry** and point at `sandbox_list` + `sandbox_delete`. Background processes are reaped when a command returns, so daemonize long-running work with `setsid`. The default `pt-base` template is busybox-based (no Python, Node, or git); pick a richer image with `template_list` + `sandbox_create`. For exec and file behavior, see [Exec](exec.md) and [Filesystem](filesystem.md).

## Install the agent skill

Copy `skills/platinum/SKILL.md` — an SDK cheat sheet for the model — wherever your agent reads skills:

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

`fork()` returns an id, not a live handle. Connect and wait for it before you exec:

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

`GET /v1/billing/usage?group=sandbox` breaks usage down per sandbox. Join on `metadata` for attribution. See [Billing](billing.md).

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

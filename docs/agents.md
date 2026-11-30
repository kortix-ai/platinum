---
icon: Bot
title: AI agents
description: Give a tool-calling agent its own sandboxes, through MCP, a skill, llms.txt or OpenAPI.
---

Connect a tool-calling agent to Platinum and it runs its code, files and browsers in isolated [sandboxes](sandboxes.md). To drive Platinum from your own code instead, use the [SDK](sdk/typescript.md).

## Quickstart

```bash
npm install -g @platinum-dev/cli
pt login
pt mcp init claude     # or: cursor | windsurf
```

Restart the agent and ask it to list its Platinum tools. The server reads your key from the OS keychain, so no token lands in a config file.

## Wire it into your agent

`pt mcp init` adds one entry and keeps a `.bak` of the file on first edit.

| Agent | File it writes |
|---|---|
| `claude` | `.mcp.json` in this project. `--global` registers it user-wide through the `claude` CLI. |
| `cursor` | `~/.cursor/mcp.json`. `--project` writes `./.cursor/mcp.json`. |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` |

For any other MCP client, run `pt mcp config` and paste what it prints:

```json
{
  "mcpServers": {
    "platinum": {
      "type": "stdio",
      "command": "pt",
      "args": ["mcp", "start", "--permissions", "read,exec,write"]
    }
  }
}
```

## Choose what the agent can do

Tools come in four groups. The model never sees a tool outside the grant.

A fresh setup grants `read,exec,write` (39 tools).

| Group | On by default | Tools |
|---|---|---|
| **read** | yes | `sandbox_list`, `template_list`, `fs_read`, `fs_list`, `fs_search`, `fs_stat`, `secret_list`, `secret_get`, `sandbox_secrets_list`, `volume_list`, `volume_ls`, `volume_read`, `volume_history`, `browser_list`, `browser_get` |
| **exec** | yes | `run_command`, `run_code`, and the browser page tools (`browser_navigate`, `browser_read_page`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_press_key`, `browser_evaluate`, `browser_wait_for`, `browser_tab_list`, `browser_tab_new`, `browser_tab_switch`, `browser_tab_close`, `browser_pause`, `browser_resume`) |
| **write** | yes | `fs_write`, `fs_mkdir`, `fs_delete`, `volume_write`, `volume_remove`, `volume_move`, `sandbox_volume_commit`, `sandbox_volume_pull` |
| **manage** | no | `sandbox_create`, `sandbox_delete`, `sandbox_expose`, `sandbox_unexpose`, `sandbox_revoke_exposure`, `sandbox_set_egress`, `secret_bind`, `secret_unbind`, `secret_delete`, `volume_create`, `volume_delete`, `volume_restore`, `volume_fork`, `browser_create`, `browser_delete` |

Set the grant on the `pt mcp start` line:

- `--permissions read,exec,write,manage` picks the groups. Or set `PT_MCP_PERMISSIONS`.
- `--readonly` registers only the read tools.
- `--confine-sandbox <id>` locks every tool to one sandbox. It drops create, delete, and the volume and browser tools.

Leave out `sandbox_id` and the server uses a small default sandbox on `pt-base`, which has Python 3.12 but no Node or git. For more, pick a [template](templates.md) with `sandbox_create`.

### Drive a browser

With [Browsers](browsers.md) on and `manage` granted, an agent can work a real browser. `browser_create` starts one that pauses after 15 idle minutes by default. `browser_navigate`, `browser_read_page`, `browser_click`, `browser_type` and `browser_screenshot` do what they say. The tools never show a CDP URL, and a page tool wakes a paused browser.

## Install the agent skill

The skill is an SDK cheat sheet for the model. Copy it from the Platinum repository:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

## Use llms.txt and OpenAPI

| URL | Contents |
|---|---|
| `https://www.platinum.dev/llms.txt` | Every docs page with its URL and a one-line description |
| `https://www.platinum.dev/llms-full.txt` | All the docs in one file |
| `https://api.platinum.dev/openapi.json` | The OpenAPI spec, also browsable as the [API reference](/docs/api) |

## Identify automated clients

Automated HTTP clients must put an operator contact email in `User-Agent`. Never put credentials there.

```http
User-Agent: ExampleBot/1.0 (contact: operator@example.com)
```

The full policy is at `https://api.platinum.dev/automation.md`.

## See also

- **[Webhooks](webhooks.md)**: sandbox events to drive your agent's state machine
- **[Snapshots](snapshots.md)**: fork a sandbox for each attempt
- **[Develop inside a sandbox](dev-sandbox.md)**: the agent lives in the sandbox instead
- **[Claude Code](claude-code.md)** and **[Codex](codex.md)**: one coding agent per task, each in its own microVM
- **[Background agents](/blog/background-agents-infrastructure)**: agents in parallel, with work that outlives the request

---
icon: Plug
title: AI agents
sidebarTitle: "MCP server & skill"
description: Connect an AI agent to Platinum with the hosted MCP server, the agent skill, llms.txt or OpenAPI.
---

The Platinum MCP server at `https://api.platinum.dev/mcp` gives an AI agent sandbox tools. The agent runs code, reads and writes files, drives a browser and uses volumes. This page also covers the agent skill, llms.txt and the OpenAPI spec.

## Connect your agent

Add `https://api.platinum.dev/mcp` to your agent, then sign in to Platinum in the browser window it opens. The agent gets a token for your organization. It never sees your password or an API key.

### Claude Code

Add `--scope user` to use the server in every project.

```bash
claude mcp add --transport http platinum https://api.platinum.dev/mcp
```

Run `/mcp` in Claude Code, choose `platinum`, and sign in.

### Claude

1. Open the connectors page in Claude, `claude.ai/customize/connectors`.
2. Select **+ Add**, then **Add custom connector**.
3. Enter `https://api.platinum.dev/mcp` and select **Continue**.
4. Keep **OAuth** as the sign-in method and select **Add**.
5. Select **Connect** and sign in.

On a Team or Enterprise plan, an owner adds the connector in **Organization settings > Connectors**. Members then select **Connect**.

### Cursor

Add the server to `~/.cursor/mcp.json`. Cursor asks you to sign in when it first connects.

```json
{
  "mcpServers": {
    "platinum": { "url": "https://api.platinum.dev/mcp" }
  }
}
```

### VS Code

Add the server to `.vscode/mcp.json`. VS Code asks you to sign in when it first connects.

```json
{
  "servers": {
    "platinum": { "type": "http", "url": "https://api.platinum.dev/mcp" }
  }
}
```

### Codex

```bash
codex mcp add platinum --url https://api.platinum.dev/mcp
codex mcp login platinum
```

### Another client

Give the client the URL `https://api.platinum.dev/mcp`. The server uses Streamable HTTP. A client that supports MCP authorization finds the sign-in page by itself.

## Check what the hosted server allows

| Behavior | Hosted server |
| --- | --- |
| Tools | The `read`, `exec` and `write` groups. See [Choose the tools](#choose-the-tools) |
| Access | The scopes you approve at sign-in. A call outside them returns `403 insufficient_scope` as a tool error |
| Default sandbox | `run_code` and `run_command` without a `sandbox_id` reuse or create a small [default sandbox](#use-the-default-sandbox) |
| Sign-in | OAuth 2.1 with PKCE. The connection renews itself for up to 30 days. Signing out of Platinum in that browser ends it sooner. Reconnect from the client to sign in again |
| Transport | Streamable HTTP, one `POST` per message, no session kept between calls |

The consent page lists every scope before you approve it. Sign-in never grants secrets, inference, caches or agents. The secret tools return `403` after sign-in. Use an API key for those.

## Use an API key instead

Use an [API key](api-keys.md) for a client that cannot open a browser, such as a CI job or a script. The client's config holds the key in plain text, so mint one with only the scopes the agent needs. Send the key in the `Authorization` header.

```bash
claude mcp add --transport http platinum https://api.platinum.dev/mcp --header "Authorization: Bearer $PT_TOKEN"
```

For another client, put the URL and the header in its config.

```json
{
  "mcpServers": {
    "platinum": {
      "type": "http",
      "url": "https://api.platinum.dev/mcp",
      "headers": { "Authorization": "Bearer <your API key>" }
    }
  }
}
```

## Choose the tools

The server registers tools in groups. The model never sees a tool outside the granted groups. The default grant is `read,exec,write`, which gives 47 tools. Choose the groups with `?permissions=` on the URL.

```text
https://api.platinum.dev/mcp?permissions=read
```

The value replaces the default. To add `solve` or `manage`, list it with the defaults, for example `?permissions=read,exec,write,manage`.

| Group | Hosted default | Tools |
| --- | --- | --- |
| `read` | yes | `sandbox_list`, `template_list`, `fs_read`, `fs_list`, `fs_search`, `fs_stat`, `secret_list`, `secret_get`, `sandbox_secrets_list`, `volume_list`, `volume_ls`, `volume_read`, `volume_history`, `runner_caches_list`, `browser_list`, `browser_get`, `browser_credential_list` |
| `exec` | yes | `run_command`, `run_code`, `runner_run`, and the browser tools that drive a page: `browser_navigate`, `browser_read_page`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_press_key`, `browser_evaluate`, `browser_wait_for`, `browser_tab_list`, `browser_tab_new`, `browser_tab_switch`, `browser_tab_close`, `browser_pause`, `browser_resume`, `browser_login`, `browser_downloads`, `browser_download_read`, `browser_captcha_detect`. They act on a browser that already exists |
| `write` | yes | `fs_write`, `fs_mkdir`, `fs_delete`, `volume_write`, `volume_remove`, `volume_move`, `sandbox_volume_commit`, `sandbox_volume_pull`, `browser_upload` |
| `solve` | no | `browser_captcha_solve`, `browser_captcha_solve_billed`. See [CAPTCHAs](browsers-captcha.md) |
| `manage` | no | `sandbox_create`, `sandbox_delete`, `sandbox_expose`, `sandbox_unexpose`, `sandbox_revoke_exposure`, `sandbox_set_egress`, `secret_bind`, `secret_unbind`, `secret_delete`, `volume_create`, `volume_delete`, `volume_restore`, `volume_fork`, `volume_convert`, `runner_create`, `runner_finish`, `browser_create`, `browser_delete`, `browser_live_url`, `browser_load_profile` |

Grant `manage` to let an agent create and delete sandboxes, browsers, volumes and runners. `sandbox_expose` on the hosted server makes only private URLs that carry a token.

### Choose the toolsets

A toolset is one product area. `?toolsets=` registers only the tools of the areas you name, within the granted groups. Fewer tools leave more of the model's context for your task.

```text
https://api.platinum.dev/mcp?toolsets=sandbox,volumes
```

| Toolset | Tools |
| --- | --- |
| `sandbox` | `run_command`, `run_code`, the `fs_*` tools, the `sandbox_*` tools and `template_list` |
| `volumes` | The `volume_*` tools, `sandbox_volume_commit` and `sandbox_volume_pull` |
| `browser` | The `browser_*` tools |
| `runners` | The `runner_*` tools |
| `secrets` | The `secret_*` tools and `sandbox_secrets_list` |

Without `?toolsets=`, the server registers every toolset. Platinum can set a smaller default for an organization. `?toolsets=all` always registers every toolset. The two parameters combine, so `?permissions=read,exec,write,manage&toolsets=sandbox` gives the sandbox tools with `manage`.

## Run the server locally

The `pt` CLI runs the same server on stdio on your computer. Use it to pin the agent to one sandbox, or to allow public URLs. It reads your API key from the CLI's credentials file, so no key goes into the agent's config.

Install the CLI and log in. See [CLI](cli.md).

```bash
npm install -g @platinum-dev/cli
pt login
```

Add the local server to an agent with one command.

```bash
pt mcp init claude     # or: cursor | windsurf
```

The command adds a `platinum` entry and leaves the rest of the file as it was. Restart the agent, then ask it to list the Platinum tools.

| Agent | File it writes |
| --- | --- |
| `claude` | `.mcp.json` in the current folder. `--global` registers it for your user through the `claude` CLI |
| `cursor` | `~/.cursor/mcp.json`. `--project` writes `./.cursor/mcp.json` |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` |

For any other MCP client, run `pt mcp config` and paste the output into the client's config.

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

A client that cannot read the credentials file needs the key in its config. `pt mcp config --with-token` writes it there as plain text.

Change the grant with flags on the `pt mcp start` line in the agent's config.

| Flag | Environment variable | Effect |
| --- | --- | --- |
| `--permissions read,exec,write,manage` | `PT_MCP_PERMISSIONS` | Grants these groups |
| `--readonly` | | Grants `read` only |
| `--sandbox <id>` | `PT_MCP_SANDBOX` | Uses this sandbox when a tool gets no `sandbox_id`. The server never creates one |
| `--confine-sandbox <id>` | `PT_MCP_CONFINE_SANDBOX` | Refuses any other sandbox id. It also drops `sandbox_create`, `sandbox_delete`, `secret_delete`, every volume tool and every runner tool |
| `--allow-public-expose` | `PT_MCP_ALLOW_PUBLIC_EXPOSE` | Lets `sandbox_expose` make a public URL. Without it, URLs carry a token |

## Use the default sandbox

`sandbox_id` is optional on the exec and file tools. Without it, `run_command` and `run_code` reuse a default sandbox, or create a small one. A read never creates a sandbox. Every result names the sandbox it ran on.

The default sandbox stops after 15 idle minutes, and the next command starts it again. It deletes itself 30 days after it last stopped.

`run_code` runs `python`, `node`, `bash` or `sh`, and the interpreter must exist in the template. To use another template, grant `manage` so the agent can call `sandbox_create`. See [Templates](templates.md).

## Run CI work on a runner VM

A runner is a CI VM that an agent builds and tests on. Grant `manage` and `exec` so the agent can create and use one.

| Tool | Group | What it does |
| --- | --- | --- |
| `runner_create` | `manage` | Creates a runner. It takes a `size` (`2vcpu` to `32vcpu`), an optional `image` (`ubuntu-2404` or `ubuntu-2204`), optional named `caches` (`{tag, path}`) and a `ttl_seconds` (default 3600, max 86400). The VM is deleted at its `expires_at` |
| `runner_run` | `exec` | Runs a shell command as a managed process and waits up to `timeout_ms` (max 1 hour) for it to exit. It returns the exit code and the tail of stdout and stderr. Cancelling the call kills the command |
| `runner_finish` | `manage` | Deletes the VM. With `success: true` the VM's cache writes become the next version of each cache. With `success: false` they are dropped |
| `runner_caches_list` | `read` | Lists the organization's caches |

`runner_finish` reports each cache's `outcome`, `promoting` or `discarding`, with a `reason`. A cache that did not stop cleanly is discarded even with `success: true`. `deleted: false` means only the delete failed, and the VM's TTL still deletes it.

`sandbox_create` also takes `pool`, `ssh_keys` and `ttl_seconds`. A sandbox with `ttl_seconds` is deleted at the end of that lifetime, not stopped.

## Install the agent skill

The agent skill is a short guide to Platinum for the model. Download it into the folder where your agent reads skills.

```bash
mkdir -p .claude/skills/platinum
curl -fsSL https://www.platinum.dev/.well-known/agent-skills/platinum/SKILL.md -o .claude/skills/platinum/SKILL.md
```

## Use llms.txt and OpenAPI

| URL | Contents |
| --- | --- |
| `https://www.platinum.dev/llms.txt` | An index of the docs, with each page's URL and description |
| `https://www.platinum.dev/llms-full.txt` | All the docs in one file |
| `https://api.platinum.dev/openapi.json` | The OpenAPI spec of the API. The [API reference](/docs/api) renders it |

## Identify automated clients

An automated client must put an operator contact email in its `User-Agent` header, on every request. The API states this policy in the `X-Automation-Policy` header of each response.

```http
User-Agent: ExampleBot/1.0 (contact: operator@example.com)
```

Never put a credential, a token or private account data in `User-Agent`. The full policy is at `https://www.platinum.dev/automation.md`.

## See also

- The [TypeScript SDK](sdk/typescript.md) and the [Python SDK](sdk/python.md) drive Platinum from your own code.
- [Webhooks](webhooks.md) send sandbox events to your agent.
- [Snapshots](snapshots.md) cover fork: a snapshot and a clone in one call.
- [A sandbox for reinforcement learning](/blog/rl-environments-fork) measures one snapshot with a fresh clone per rollout.
- [Background agents](/blog/background-agents-infrastructure) runs agents in parallel, each in its own sandbox.
- [Parallel coding agents](/blog/coding-agent-start-times) measures install and start times for Claude Code, Codex CLI, Gemini CLI and Qwen Code.
- [Code execution sandbox for AI agents](/blog/code-execution-sandbox-ai-agents) runs model-written code away from the host.
- [Hosted MCP code sandbox](/blog/hosted-mcp-server-code-sandbox): follow an HTTP tool call and choose local or hosted transport.

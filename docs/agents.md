---
icon: Plug
title: AI agents
sidebarTitle: "MCP server & skill"
description: Connect a tool-calling agent to Platinum with the MCP server, the agent skill, llms.txt or OpenAPI.
---

The Platinum MCP server gives a tool-calling agent sandbox tools: run code, read and write files, use volumes and expose ports. This page also covers the agent skill, llms.txt and the OpenAPI spec. To drive Platinum from your own code, use the [TypeScript SDK](sdk/typescript.md) or the [Python SDK](sdk/python.md).

## Run the MCP server

The MCP server runs on stdio inside the `pt` CLI. It reads your API key from the CLI's credentials file, so no key goes into the agent's config.

Install the CLI and log in. See [CLI](cli.md).

```bash
npm install -g @platinum-dev/cli
pt login
```

### Add it to your agent

Add the server to an agent with one command.

```bash
pt mcp init claude     # or: cursor | windsurf
```

The command adds a `platinum` entry and leaves the rest of the file as it was. Restart the agent, then ask it to list the Platinum tools.

| Agent | File it writes |
| --- | --- |
| `claude` | `.mcp.json` in the current folder. `--global` registers it for your user through the `claude` CLI |
| `cursor` | `~/.cursor/mcp.json`. `--project` writes `./.cursor/mcp.json` |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` |

### Add it to another client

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

A client that cannot read the credentials file needs `pt mcp config --with-token`. That puts your key in the config as plain text.

### Connect over HTTP

Connect a client that cannot start a local process to the hosted server at `https://api.platinum.dev/mcp`. Send an [API key](api-keys.md) in the `Authorization` header.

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

| Behavior | Hosted server |
| --- | --- |
| Tools | The same tools as `pt mcp start` with the default `read,exec,write` grant |
| Access | The key's scopes. A call outside them returns `403 insufficient_scope` as a tool error |
| Default sandbox | `run_code` and `run_command` without a `sandbox_id` reuse or create a small [default sandbox](#use-the-default-sandbox) |
| Transport | Streamable HTTP, one `POST` per message, no session kept between calls |

The client's config holds the key, so mint one with only the scopes the agent needs.

## Choose the tools

The server registers tools in four groups. A tool outside the granted groups is not registered, so the model never sees it. The default grant is `read,exec,write`, which gives 25 tools.

| Group | Granted by default | Tools |
| --- | --- | --- |
| `read` | yes | `sandbox_list`, `template_list`, `fs_read`, `fs_list`, `fs_search`, `fs_stat`, `secret_list`, `secret_get`, `sandbox_secrets_list`, `volume_list`, `volume_ls`, `volume_read`, `volume_history`, `runner_caches_list` |
| `exec` | yes | `run_command`, `run_code`, `runner_run` |
| `write` | yes | `fs_write`, `fs_mkdir`, `fs_delete`, `volume_write`, `volume_remove`, `volume_move`, `sandbox_volume_commit`, `sandbox_volume_pull` |
| `manage` | no | `sandbox_create`, `sandbox_delete`, `sandbox_expose`, `sandbox_unexpose`, `sandbox_revoke_exposure`, `sandbox_set_egress`, `secret_bind`, `secret_unbind`, `secret_delete`, `volume_create`, `volume_delete`, `volume_restore`, `volume_fork`, `volume_convert`, `runner_create`, `runner_finish` |

Change the grant with flags on the `pt mcp start` line in the agent's config.

| Flag | Environment variable | Effect |
| --- | --- | --- |
| `--permissions read,exec,write,manage` | `PT_MCP_PERMISSIONS` | Grants these groups |
| `--readonly` | | Grants `read` only |
| `--sandbox <id>` | `PT_MCP_SANDBOX` | Uses this sandbox when a tool gets no `sandbox_id`. The server never creates one |
| `--confine-sandbox <id>` | `PT_MCP_CONFINE_SANDBOX` | Refuses any other sandbox id. It also drops `sandbox_create`, `sandbox_delete`, `secret_delete`, every volume tool and every runner tool |
| `--allow-public-expose` | `PT_MCP_ALLOW_PUBLIC_EXPOSE` | Lets `sandbox_expose` make a public URL. Without it, URLs carry a token |

### Use the default sandbox

`sandbox_id` is optional on the exec and file tools. Without it, `run_command` and `run_code` reuse a default sandbox, or create a small one. A read never creates a sandbox. Every result names the sandbox it ran on.

The default sandbox stops after 15 idle minutes, and the next command starts it again. It deletes itself 30 days after it last stopped.

`run_code` runs `python`, `node`, `bash` or `sh`, and the interpreter must exist in the template. To use another template, grant `manage` so the agent can call `template_list` and `sandbox_create`. See [Templates](templates.md).

### Run CI work on a runner VM

A runner is a CI VM that an agent builds and tests on. Grant `manage` and `exec` so the agent can use one.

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

- [Webhooks](webhooks.md) send sandbox events to your agent.
- [Snapshots](snapshots.md) cover fork: a snapshot and a clone in one call.
- [A sandbox for reinforcement learning](/blog/rl-environments-fork) measures one snapshot with a fresh clone per rollout.
- [Background agents](/blog/background-agents-infrastructure) runs agents in parallel, each in its own sandbox.
- [Code execution sandbox for AI agents](/blog/code-execution-sandbox-ai-agents) runs model-written code away from the host.
- [Hosted MCP code sandbox](/blog/hosted-mcp-server-code-sandbox): follow an HTTP tool call and choose local or hosted transport.

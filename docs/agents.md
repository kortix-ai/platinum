---
icon: Plug
title: AI agents
sidebarTitle: "MCP server & skill"
description: Connect a tool-calling agent to Platinum with the MCP server, the agent skill, llms.txt, or OpenAPI.
---

Platinum runs agent-generated code in isolated [sandboxes](sandboxes.md). This page shows how to connect a tool-calling agent: the MCP server, the agent skill, llms.txt, and OpenAPI. To drive Platinum from your own code, use the [SDK](sdk/typescript.md).

## Run the MCP server

The MCP server exposes sandbox operations as tools: run code, read and write files, expose a port. It runs over stdio through the `pt` CLI. The CLI reads your API key from the OS keychain. It writes no token into an agent config file.

Install the CLI and sign in (see [CLI](cli.md)):

```bash
npm install -g @platinum-dev/cli
pt login
```

### Wire it into your agent

One command points an agent at Platinum:

```bash
pt mcp init claude     # or: cursor | windsurf
```

The command writes the Platinum server entry. It leaves every other key untouched and keeps a `.bak` file on the first edit. Restart the agent. Then ask it to list Platinum tools.

| Agent | Config it writes |
|---|---|
| `claude` | `.mcp.json` in the current project (`--global` registers user-wide via the `claude` CLI) |
| `cursor` | `~/.cursor/mcp.json` (`--project` writes `./.cursor/mcp.json`) |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` |

### Configure another client

For any other MCP client, run `pt mcp config`. Paste the printed snippet into the client config:

```json
{
  "mcpServers": {
    "platinum": {
      "type": "stdio",
      "command": "pt",
      "args": [
        "mcp",
        "start",
        "--permissions",
        "read,exec,write"
      ]
    }
  }
}
```

The client starts `pt mcp start` from this entry. The server reads your keychain key at run time.

### Tools and permissions

Tools register in five groups. The server never registers a tool outside the granted set, so the model never sees it. A fresh setup grants `read,exec,write` (42 tools).

| Group | Default grant | Tools |
|---|---|---|
| **read** | yes | `sandbox_list`, `template_list`, `fs_read`, `fs_list`, `fs_search`, `fs_stat`, `secret_list`, `secret_get`, `sandbox_secrets_list`, `volume_list`, `volume_ls`, `volume_read`, `volume_history`, `browser_list`, `browser_get`, `runner_caches_list` |
| **exec** | yes | `run_command` (shell), `run_code` (python / node / bash / sh), and the browser page tools: `browser_navigate`, `browser_read_page`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_press_key`, `browser_evaluate`, `browser_wait_for`, `browser_tab_list`, `browser_tab_new`, `browser_tab_switch`, `browser_tab_close`, `browser_pause`, `browser_resume`, `browser_captcha_detect`, and `runner_run` |
| **write** | yes | `fs_write`, `fs_mkdir`, `fs_delete`, `volume_write`, `volume_remove`, `volume_move`, `sandbox_volume_commit`, `sandbox_volume_pull` |
| **manage** | no | `sandbox_create`, `sandbox_delete`, `sandbox_expose`, `sandbox_unexpose`, `sandbox_revoke_exposure`, `sandbox_set_egress`, `secret_bind`, `secret_unbind`, `secret_delete`, `volume_create`, `volume_delete`, `volume_restore`, `volume_fork`, `browser_create`, `browser_delete`, `runner_create`, `runner_finish` |
| **solve** | no | `browser_captcha_solve` |

Tune the grant on the `pt mcp start` line:

- `--permissions read,exec,write,manage` picks the groups (env: `PT_MCP_PERMISSIONS`). Add `solve` to let the agent solve CAPTCHAs (see [Browsers](browsers.md#captchas)).
- `--readonly` registers only the read tools.
- `--confine-sandbox <id>` locks every tool to one sandbox. The server refuses a foreign id and drops create and delete. It also drops the volume, browser and runner tools.

`sandbox_id` is optional on every file and exec tool. Omit it, and the server reuses or creates a small default sandbox. A read never creates one. Every result names the sandbox it ran on.

The default `pt-base` template is Debian with Python 3.12 and pip, and no Node or git. `run_code` runs Python, bash and sh there. For Node, install it with `apt-get` or select a template with `template_list` and `sandbox_create`. See [Sandboxes](sandboxes.md), [Exec](exec.md), [Filesystem](filesystem.md), and [Networking](networking.md) for what each tool does.

### Run CI work on a runner VM

Grant `manage` and `exec` so an agent can build and test on a CI runner VM:

1. `runner_create` takes a `size` (`2vcpu` to `32vcpu`), an optional `image` (`ubuntu-2404` or `ubuntu-2204`), optional named `caches` (`{tag, path}`), and a `ttl_seconds` (default 3600, max 86400). The VM is deleted at its `expires_at`.
2. `runner_run` runs a shell command as a managed process and waits for it to exit, up to `timeout_ms` (max 1 hour). It returns the exit code and the tail of stdout and stderr. Cancelling the call kills the command.
3. `runner_finish` with `success: true` keeps the VM's cache writes as the next version of each cache. With `success: false` it drops them. Either way it deletes the VM. It reports each cache's `outcome` (`promoting` or `discarding`, with a `reason`): a cache that did not stop cleanly is discarded even with `success: true`. `deleted: false` means only the delete failed; the VM's TTL still deletes it.
4. `runner_caches_list` lists the organization's caches.

`sandbox_create` also takes `pool`, `ssh_keys`, and `ttl_seconds` (a hard lifetime: the sandbox is deleted, not stopped).

### Drive a browser

When [browsers](browsers.md) are on, an agent can create a browser and drive it without writing CDP or Playwright code. Grant `manage` so it can create and delete one:

1. `browser_create` returns a browser id. The browser bills until it is paused or deleted. The tool sets `idle_timeout_minutes` to 15 unless you pass another value.
2. `browser_navigate` opens a URL and reports the final URL, the title, and the HTTP status.
3. `browser_read_page` returns the visible text, the links, or the HTML, in pages of up to 50 KB. `browser_screenshot` returns a JPEG of at most 1 MB.
4. `browser_click`, `browser_type`, and `browser_press_key` send real mouse and keyboard events. `browser_evaluate` runs JavaScript in the page.
5. `browser_pause` stops billing. `browser_delete` removes the browser and its profile.
6. `browser_captcha_detect` reports a CAPTCHA on the page. With the `solve` group, `browser_captcha_solve` tries to pass Cloudflare Turnstile. See [CAPTCHAs](browsers.md#captchas).

The tools never show a CDP URL. The server mints a short-lived URL when it needs one. It keeps the connection for the session, and reconnects after a drop or when the URL expires. A page tool wakes a paused browser. When browsers are off, every browser tool returns one message that says so.

## Install the agent skill

The agent skill is an SDK cheat sheet for the model. Copy `skills/platinum/SKILL.md` to the directory where your agent reads skills:

```bash
mkdir -p .claude/skills/platinum
cp <repo>/skills/platinum/SKILL.md .claude/skills/platinum/
```

## Use llms.txt and OpenAPI

| URL | Contents |
|---|---|
| `https://www.platinum.dev/llms.txt` | Docs index — every page with URL and one-line description |
| `https://www.platinum.dev/llms-full.txt` | Full docs corpus in one file |
| `https://api.platinum.dev/openapi.json` | OpenAPI 3.1 spec — every path, body, and auth scheme. Browsable as the [API reference](/docs/api) |

## Automated HTTP clients

Automated clients MUST include an operator contact email in `User-Agent` on every
request. Platinum publishes this requirement through `X-Automation-Policy`, the
docs, and model-readable discovery documents. The full policy is at `/automation.md`.

```http
User-Agent: ExampleBot/1.0 (contact: operator@example.com)
```

Requests without an operator contact email do not comply with this policy.
Never include credentials, tokens, or private account data in the header.

The control plane records complete header values from all client types before
authentication, including rejected requests and proxy traffic. The website
reports public requests in the background, including the Next-owned `/api/chat`
and `/api/search` routes. Framework static bundles and image optimization are
excluded; API rewrites are collected only by the control plane. Identical web
values are coalesced for 60 seconds per warm runtime.

Operators can read the global `user_agents` table: `raw_user_agent` is unparsed,
case-preserving text; `fingerprint` is its SHA-256 key; `first_seen`, `last_seen`,
and `observation_count` aggregate observations. There is no email extraction,
bot classification, IP/account attribution, or public read endpoint. The count
is not a total website request count.

Platform admins can browse these observations at
`/admin#observability/user-agents` under **Observability → User agents**.
The default view includes every client type, with complete raw text, first/last
seen, and precise observation counts. Search matches literal header text; the
optional email-containing filter matches email-like text already in the header,
not verified identities or account email addresses. Filters run only when this
admin list is requested; ingestion does not parse emails or perform extra work.
Pages and manual refresh use the admin-only
`GET /internal/admin/user-agents.json` endpoint. No raw header list is public.

The request path does not await database I/O or hash headers. Flushes batch
upserts about every two seconds, and graceful shutdown attempts a final drain.
Collection is best-effort, not lossless or zero-cost: each control-plane process
retains at most 10,000 entries and 8 MiB of header/fingerprint string payload,
including in-flight batches. Oversized/excess observations drop whole, never
truncate. Failed batches retry within the same bounds. Crashes, prolonged
outages, and shutdown deadlines can lose observations; uncertain write
acknowledgements can overcount. Admin-only `/metrics` exposes collection,
write-error, drop, and buffer counters without raw header values.

## See also

- [Webhooks](webhooks.md) — `sandbox.created`, `sandbox.state_updated`, and `sandbox.deleted` drive your agent's state machine. Stops arrive as `sandbox.state_updated`; there is no `sandbox.stopped` event.
- [Snapshots](snapshots.md) — fork is the agent primitive: snapshot plus clone in one call.
- [A sandbox for reinforcement learning](/blog/rl-environments-fork) — one snapshot, a fresh clone per rollout, measured.
- [Background agents](/blog/background-agents-infrastructure) — agents in parallel, each in its own sandbox, with work that outlives the request.
- [Templates](templates.md) — build templates with runtimes for `run_code`.
- [Run Claude Code in a cloud sandbox](claude-code.md) and [Run Codex in a cloud sandbox](codex.md) — one coding agent per task, each in its own microVM, with the API key held outside it.

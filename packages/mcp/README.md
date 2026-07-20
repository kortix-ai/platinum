# @platinum-dev/mcp

The Platinum MCP server — 17 task-shaped tools that let any MCP-capable agent
(Claude Code, Cursor, Windsurf, Claude Desktop) drive Platinum sandbox microVMs.
Built on the official `@modelcontextprotocol/sdk` (pinned) over
`@platinum-dev/sdk` — every call goes through the typed SDK client.

## Quick start (the first-party path: the `pt` CLI)

```sh
pt login                    # once — key goes into the OS keychain
pt mcp init claude          # or: cursor | windsurf
# restart the agent, then ask it to list Platinum tools
```

- `pt mcp init <agent>` merges `{"command":"pt","args":["mcp","start","--permissions","read,exec,write"]}`
  into the agent's MCP config — **no token is ever written to the file**; `pt mcp start`
  reads the keychain at launch.
- `pt mcp config [agent]` prints the same snippet for manual setup.
- `pt mcp start` runs this server on stdio.

### Scoping flags on `pt mcp start`

| Flag | Effect |
|---|---|
| `--permissions read,exec,write,manage` | Register selected groups (`read`, `exec`, `write`, `manage`). Default is `read,exec,write`; `manage` is opt-in (env: `PT_MCP_PERMISSIONS`) |
| `--readonly` | Register only read tools (list/read/search) — the model never sees exec/write/manage tools |
| `--allow-public-expose` | Permit `sandbox_expose` with `public:true` (default: private tokenized URLs only; env: `PT_MCP_ALLOW_PUBLIC_EXPOSE`) |
| `--confine-sandbox <id>` | HARD-lock every tool to one box: a foreign `sandbox_id` is rejected, `sandbox_create`/`sandbox_delete` are not registered (env: `PT_MCP_CONFINE_SANDBOX`) |
| `--sandbox <id>` | Pin all default-sandbox tools to one box; never auto-creates (env: `PT_MCP_SANDBOX`) |

## Tools (17)

Grouped by permission; a fresh `pt mcp init` grants `read,exec,write` (11 tools) and `manage` is opt-in.

**read** — `sandbox_list`, `template_list`, `fs_read` (offset/limit paging, `utf8`/`base64`),
`fs_list`, `fs_search` (`mode: name` glob / `mode: content` regex), `fs_stat`
**exec** — `run_command`, `run_code` (`python | node | bash | sh`)
**write** — `fs_write` (5 MB cap), `fs_mkdir` (`mkdir -p`), `fs_delete` (`recurse` for non-empty)
**manage** (opt-in) — `sandbox_create`, `sandbox_delete` (batch, 404 = already gone),
`sandbox_expose` (returns the full preview URL), `sandbox_unexpose`, `sandbox_revoke_exposure`,
`sandbox_set_egress` (`block_all`/`allow_only`/`block`/`allow_all`)

Behavior agents get for free:

- `sandbox_id` is **optional** on exec/fs tools. Exec tools reuse-or-create a small
  **ephemeral default sandbox** (tagged `metadata.mcp_default`, rediscovered via the
  API on every call — survives server restarts and agent context compaction; fs
  tools reuse it but never create it). Every result echoes the sandbox it ran on.
- Stopped default box → **auto-resume + one retry**; resume failure and 404s come
  back as prescriptive errors, never retry loops.
- **Timeouts return partial output**, clearly marked. All output is capped by one shared
  ~50 KB budget across stdout+stderr (agent-lowerable via `max_bytes`) with signposted
  truncation — never a silent cut.
- 429/402 errors explicitly say **do not retry** and point at
  `sandbox_list` + `sandbox_delete` to free capacity.
- Background processes are reaped when a command returns — daemonize with `setsid`.
- The default `pt-base` template is busybox-based; pick a python/node template via
  `template_list` for `run_code`.

## Env-configured use (npx / raw bun)

```sh
PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… bun packages/mcp/index.ts
```

The stdio entry (`index.ts`) fails loudly without `PT_TOKEN`. Prefer `pt mcp start`.

## Development

```sh
cd packages/mcp && bun install
bun test test/output.test.ts        # run per-file (repo CI convention)
for f in test/*.test.ts; do bun test "$f"; done
```

`src/server.ts` exports `buildServer(client, opts)` — one `McpServer` per
transport (the SDK allows a single connect per instance). The stdio entry and the
`pt` CLI both build from this factory; a future Streamable-HTTP mount does too.
The anti-drift fragment test (`test/fragment.openapi.test.ts`) asserts the tool
schemas' API-mirroring fragments (enums, ranges) match `apps/api/openapi.codegen.json`.

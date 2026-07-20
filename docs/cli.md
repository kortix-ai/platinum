---
icon: SquareTerminal
title: CLI
description: pt — sandboxes, templates, volumes, apps, and webhooks from your terminal.
---

The Platinum CLI drives everything from your terminal with the `pt` command — create sandboxes, build templates, and manage volumes, apps, and webhooks.

```bash
npm install -g @platinum-dev/cli
pt init
pt sandbox create -t pt-base
```

## Authenticate

`pt login` mints a key in your browser and hands it to the CLI — no copy-paste. Keys are stored in your OS keychain, or in a local credentials file (`~/.config/platinum/credentials`) where no keychain is available.

| Command | What it does |
|---|---|
| `pt init` | First-run setup: logs in if needed, prints next steps. Idempotent. |
| `pt login` | Browser flow: approve in the dashboard and the key returns to the CLI. `--no-browser` to paste a key instead; `--token pt_live_…` to skip the browser entirely. |
| `pt logout` | Remove stored credentials for the current profile. |
| `pt configure --token pt_live_… [--region r]` | Set a key + defaults non-interactively (verifies the key before saving). |
| `pt whoami` | Show user, org, role, key source, and enabled features for the current credentials. |

For CI, set the key in the environment — it always wins over stored credentials and never touches disk:

```bash
export PLATINUM_API_KEY=pt_live_…
```

Mint least-privilege keys for automation: `pt key create --name ci --scope sandboxes:read --expires-in 30` (see [API keys](api-keys.md)).

## Set global flags and env vars

Every command accepts these, before or after the subcommand.

| Flag | Meaning |
|---|---|
| `-o, --output table\|json\|yaml` | Output format (default `table`). |
| `-q, --quiet` | Minimal output — `pt sandbox create -q` prints only the id. |
| `--profile <name>` | Named profile to use. |
| `--api-url <url>` | Override the API base URL. |
| `--no-input` | Never prompt (CI). |
| `--debug` | Log HTTP to stderr. |

| Env var | Meaning |
|---|---|
| `PLATINUM_API_KEY` | API key; beats stored credentials (`PT_TOKEN` also honored). |
| `PLATINUM_PROFILE` | Profile to use. |
| `PLATINUM_API_URL` | API base URL (`PT_API_URL` also honored). |
| `PLATINUM_OUTPUT` | Default output format. |
| `PLATINUM_REGION` | Default region. |
| `PLATINUM_WEB_URL` | Dashboard origin `pt login` and `pt open` use. |

Precedence everywhere: **flag > env > profile > default**. Tables honor `NO_COLOR`.

### Switch profiles

Non-secret settings live in `~/.config/platinum/config.toml` as named profiles. Each profile carries its own org-scoped key, so use one profile per org to switch accounts.

| Command | What it does |
|---|---|
| `pt config get` | Resolved settings for the current profile. |
| `pt config list` | List profiles (default marked). |
| `pt config use <profile>` | Switch the default profile. |
| `pt config set <key> <value>` | Set `url` \| `web` \| `region` \| `output` per profile. |

```bash
pt login --profile staging --api-url https://api.staging.example.com
pt config use staging
```

## Manage sandboxes

See [Sandboxes](sandboxes.md), [Exec](exec.md), [Filesystem](filesystem.md), [Snapshots](snapshots.md), [Networking](networking.md).

### Create, inspect, and control

| Command | What it does |
|---|---|
| `pt sandbox create [-t tpl] [--name n] [--cpu N] [--ram MB] [--disk GB] [--region r] [--env K=V,K2=V2] [--no-wait] [--timeout s]` | Create and wait until `running` (default timeout 120 s). No `-t` → auto-picks a ready template in your org (prefers `pt-base`). |
| `pt sandbox list [--state s] [--limit n]` | List sandboxes (default 50). `ls` works too. |
| `pt sandbox get <id>` | Show one sandbox. |
| `pt sandbox wait <id> [--state s] [--timeout sec]` | Block until a state (default `running`, 120 s). Stops early on failure states. |
| `pt sandbox metrics <id>` | Live CPU / memory / disk. |
| `pt sandbox resize <id> [--cpu N] [--ram MB] [--disk GB]` | Resize a stopped sandbox. |
| `pt sandbox stop\|start\|pause\|resume <id>` | Lifecycle transitions. |
| `pt sandbox rm <id>` | Delete (`delete` works too). |

### Run commands and move files

| Command | What it does |
|---|---|
| `pt sandbox exec <id> '<cmd>'` | Run a command and wait (default timeout 30 s); prints output and exits with the command's exit code. To keep a process running after exec returns, start it with `setsid`. |
| `pt sandbox cp ./local <id>:/path` | Copy a file in — or out with `pt sandbox cp <id>:/path ./local`. |
| `pt sandbox fs ls\|read\|write\|rm\|mkdir\|stat <id> <path>` | Filesystem ops. `write` reads stdin (or `--from <file>`); `rm -r` recurses. |
| `pt sandbox expose <id> <port>` | Expose a port; prints its preview URL (signed unless exposed publicly). |
| `pt sandbox open <id> [port]` | Open a port URL in the browser (exposes it first when a port is given). |

### Snapshot and clone

| Command | What it does |
|---|---|
| `pt sandbox snapshot <id>` | Point-in-time disk snapshot of a running sandbox. |
| `pt sandbox snapshots <id>` | List its snapshots. |
| `pt sandbox fork <id>` | Fork a running sandbox into a new one. |
| `pt sandbox clone <id> [--snapshot id]` | New sandbox from the latest (or a given) snapshot. |

## Build templates

See [Templates](templates.md).

| Command | What it does |
|---|---|
| `pt template build <name> --image <ref> [--entrypoint cmd]` | Build from a container image. |
| `pt template build <name> --repo <url> [--ref r] [--subdir d] [--dockerfile f] [--token t]` | Build from a git repo (Dockerfile). |
| `pt template list` / `get <id>` | List / show templates. |
| `pt template rm <id>` | Delete. |

Build flags: `--cpu/--ram/--disk` set the template's sandbox defaults, `--size-mb` caps the rootfs, `--region` pins the build, and `--wait` blocks until ready (`--timeout`, default 1800 s).

## Manage volumes

See [Volumes](volumes.md).

| Command | What it does |
|---|---|
| `pt volume create --size <GB>` | Create a persistent volume. |
| `pt volume list` / `get <id>` / `rm <id>` | List / show / delete. |

## Deploy apps

Deploy a container image behind a public URL — on-demand, with releases and rollback.

| Command | What it does |
|---|---|
| `pt app create <slug> --image <ref> --port <n> [--health-path /] [--env K=V,…] [--cpu N] [--ram MB] [--region r]` | Create an app from a container image. Git-source apps: `pt api POST /v1/apps`. |
| `pt app deploy <id>` | Trigger a new deployment. |
| `pt app deployments <id>` | Release history. |
| `pt app rollback <id> [--release n]` | Roll back (default: the previous release). |
| `pt app logs <id>` | Recent logs. |
| `pt app open <id>` | Open the app URL in the browser. |
| `pt app start\|stop\|restart <id>` | Lifecycle. |
| `pt app list` / `get <id>` / `rm <id>` | List / show / delete. |

`pt volume` and `pt app` are gated per organization — if the API reports the feature isn't enabled, it isn't available for your org yet.

## Manage keys and webhooks

See [API keys](api-keys.md) and [Webhooks](webhooks.md).

| Command | What it does |
|---|---|
| `pt key create --name <n> [--scope a,b] [--expires-in days]` | Mint a key — the secret prints **once**. Default scope `*`. |
| `pt key scopes` | Available scopes + presets. |
| `pt key list` / `rm <id>` | List / revoke. |
| `pt webhook create --url https://… [--events a,b]` | Add an endpoint — the signing secret prints **once**. Default events `*`. |
| `pt webhook test <id>` | Send a test event. |
| `pt webhook list` / `rm <id>` | List / delete. |

## Wire up an AI agent

`pt mcp` runs a stdio MCP server and drops it into your coding agent's config. See [AI agents](agents.md) for the tool list and scoping.

| Command | What it does |
|---|---|
| `pt mcp init <claude\|cursor\|windsurf>` | Merge the server into the agent's MCP config (backs up to `.bak`; writes no token). |
| `pt mcp config [--with-token]` | Print the config snippet. `--with-token` embeds a plaintext key for clients that can't read the keychain. |
| `pt mcp start [--readonly] [--permissions <groups>] [--sandbox <id>]` | Run the server on stdio — agents launch this; you rarely run it by hand. |

## Call any endpoint

`pt api` reaches the entire [REST API](/docs/api) — anything without a dedicated command is one request away:

```bash
pt api /v1/sandboxes
pt api POST /v1/sandboxes -d '{"template":"pt-base","cpu":2}'
pt api /v1/sandboxes/<id>/metrics -o yaml
```

| Command | What it does |
|---|---|
| `pt api [METHOD] <path> [-d json\|@file\|-] [--query "k=v&k2=v2"]` | Authenticated request to **any** endpoint. GET by default (POST when `-d` is given). |
| `pt open` | Open the dashboard. |
| `pt completion bash\|zsh\|fish` | Shell completion script (top-level commands). |
| `pt update [--dry-run]` | Update the CLI to the latest version (`upgrade` works too). |

Full flags for any command: `pt <cmd> --help`.

## Put it together

**Create → run → serve.** `setsid` keeps the server alive after `exec` returns.

```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox cp ./server.sh $SBX:/workspace/server.sh
pt sandbox exec $SBX 'setsid sh /workspace/server.sh >/tmp/server.log 2>&1 </dev/null &'
URL=$(pt sandbox expose $SBX 8080)
curl "$URL"
```

**Custom template → sandbox.** Build once, create many.

```bash
pt template build py312 --image python:3.12-slim --wait
SBX=$(pt sandbox create -t py312 -q)
pt sandbox exec $SBX 'python3 -V'
```

**Scripting / CI.** Scoped key via env, JSON output into `jq`.

```bash
export PLATINUM_API_KEY=pt_live_…
pt sandbox list --state running -o json | jq -r '.[].id'
pt sandbox exec "$SBX" 'make test' || echo "tests failed with $?"
```

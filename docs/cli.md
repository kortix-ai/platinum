---
icon: TerminalWindow
title: CLI
description: The pt command. Manage sandboxes, templates, volumes, apps, and webhooks from your terminal.
---

The Platinum CLI is the `pt` command. It creates sandboxes, builds templates, and manages volumes, apps, and webhooks. Use it for interactive work, scripts, and CI.

```bash
npm install -g @platinum-dev/cli
pt init
pt sandbox create -t pt-base
```

## Authenticate

`pt login` mints an API key in your browser and passes it to the CLI. The CLI stores the API key in your OS keychain. Without a keychain, it uses `~/.config/platinum/credentials`.

| Command | What it does |
|---|---|
| `pt init` | First-run setup. Logs in if needed and prints next steps. Idempotent. |
| `pt login` | Browser flow: approve in the dashboard, and the key returns to the CLI. `--no-browser` pastes a key instead. `--token pt_live_…` skips the browser. |
| `pt logout` | Remove stored credentials for the current profile. |
| `pt configure --token pt_live_… [--region r]` | Set an API key and defaults without prompts. Verifies the key before it saves. |
| `pt whoami` | Show user, org, role, key source, and enabled features. |

In CI, set the API key in the environment. The environment wins over stored credentials and never touches disk.

```bash
export PLATINUM_API_KEY=pt_live_…
```

Mint scoped API keys for automation: `pt key create --name ci --scope sandboxes:read --expires-in 30`. See [API keys](api-keys.md).

A CI job can log in with its own OIDC token instead of a stored key. `pt auth oidc exchange` trades the token for a short-lived key and stores it for the profile:

| Command | What it does |
|---|---|
| `pt auth oidc exchange --token <jwt\|@file\|$ENV\|->` | Trade a GitHub Actions, GitLab or Buildkite job token for a short-lived key. `--print-key` prints the key instead of storing it. |
| `pt auth oidc exchange --github [--audience aud]` | The same in GitHub Actions, fetching the job's token (the job needs `permissions: id-token: write`). |
| `pt auth oidc exchange … --org-id org` | Pick the organization when the token matches trusts of more than one (the API answers 409 `ambiguous_org` without it). |
| `pt auth oidc trusts create --issuer url --audience aud --subject glob --scope s [--claim k=glob] [--ttl 15m] [--name label]` / `ls` / `rm <id>` | Org admins: which tokens the organization accepts, and the scopes and lifetime of the keys they get. `rm` revokes every key the trust minted and prints how many. |

## Global flags and environment variables

Every command accepts these flags, before or after the subcommand.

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
| `PLATINUM_API_KEY` | API key. Wins over stored credentials (`PT_TOKEN` also honored). |
| `PLATINUM_PROFILE` | Profile to use. |
| `PLATINUM_API_URL` | API base URL (`PT_API_URL` also honored). |
| `PLATINUM_OUTPUT` | Default output format. |
| `PLATINUM_REGION` | Default region. |
| `PLATINUM_WEB_URL` | Dashboard origin for `pt login` and `pt open`. Default: the API URL without its `api` label (`api.platinum.dev` → `platinum.dev`, `api-staging.platinum.dev` → `staging.platinum.dev`). |

Precedence everywhere: **flag > env > profile > default**. Tables honor `NO_COLOR`.

### Switch profiles

Non-secret settings live in `~/.config/platinum/config.toml` as named profiles. Each profile carries its own org-scoped API key. Use one profile per org to switch accounts.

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

See [Sandboxes](sandboxes.md), [Exec](exec.md), [Filesystem](filesystem.md), [Snapshots](snapshots.md), and [Networking](networking.md).

### Create, inspect, and control

| Command | What it does |
|---|---|
| `pt sandbox create [-t tpl] [--name n] [--cpu N] [--ram MB] [--disk GB] [--region r] [--runtime r] [--env K=V,K2=V2] [-v NAME:/mount] [--ttl 1h] [--no-wait] [--timeout s]` | Create and wait until `running` (default timeout 120 s). `--ttl` is a hard lifetime: the sandbox is deleted, not stopped, after it (60 s to 24 h). No `-t` → auto-picks a ready template in your org (prefers `pt-base`). `-v` mounts a [volume](#manage-volumes). |
| `pt sandbox list [--state s] [--runtime r] [--limit n]` | List sandboxes (default 50). `ls` works too. |
| `pt sandbox get <id>` | Show one sandbox. |
| `pt sandbox rename <id> <name>` | Rename a sandbox. `--clear` removes the name. |
| `pt sandbox ttl <id> <lifetime>` | Set a hard lifetime counted from now (`90s`, `30m`, `2h`, `1d`; 60 s to 24 h): the sandbox or runner is deleted after it. Extends or shortens the current one. |
| `pt sandbox wait <id> [--state s] [--timeout sec]` | Block until a state (default `running`, 120 s). Stops early on failure states. |
| `pt sandbox metrics <id>` | Live CPU / memory / disk. |
| `pt sandbox events <id> [--limit N] [--before id]` | What happened to the sandbox (failed starts, retries, disk pressure), newest first. |
| `pt sandbox resize <id> [--cpu N] [--ram MB] [--disk GB]` | Resize a stopped sandbox, or grow a running sandbox's disk in place. |
| `pt sandbox stop\|start\|pause\|resume <id>` | Lifecycle transitions. |
| `pt sandbox archive <id>` | Archive a stopped sandbox to cold storage. `start` restores it. |
| `pt sandbox rm <id>` | Delete (`delete` works too). |

### Run commands and move files

| Command | What it does |
|---|---|
| `pt sandbox exec <id> '<cmd>'` | Run a command and wait (default timeout 30 s). Prints output and exits with the command's exit code. To keep a process alive after `exec` returns, start it with `setsid`. |
| `pt sandbox run-code <id> '<code>' [--lang python] [--file f]` | Run a code snippet in one call. `lang` is `python` (default), `node`, `bash`, or `sh`. Reads `--file` or stdin when no code arg. Exits with the code's exit code. |
| `pt sandbox ssh <id>` | Open an interactive shell in the sandbox (`shell` works too). A PTY over the API's auth channel — no port 22, no SSH keys, no network exposure. Ctrl-D or `exit` to leave. Pipe stdin to script it: `echo 'ls -la' \| pt sandbox ssh <id>`. |
| `pt sandbox cp ./local <id>:/path` | Copy a file in. Copy out with `pt sandbox cp <id>:/path ./local`. |
| `pt sandbox fs ls\|read\|write\|rm\|mkdir\|stat <id> <path>` | Filesystem operations. `write` reads stdin (or `--from <file>`). `rm -r` recurses. |
| `pt sandbox fs find <id> <glob> [--path p] [--max n]` | Find files by name glob. |
| `pt sandbox fs grep <id> <pattern> [--path p] [--max n]` | Search file contents (`file:line:content` per match). |
| `pt sandbox fs replace <id> <find> <replace> [--path p] [--glob g]` | Regex find/replace across files. |
| `pt sandbox fs watch <id> [path] [--interval ms] [--max-seconds s]` | Stream file-change events (SSE). Ends after `--max-seconds` (default 300). |
| `pt sandbox expose <id> <port>` | Expose a port and print its preview URL (signed unless exposed publicly). |
| `pt sandbox expose <id> <port> --tcp [--proxy-protocol]` | Expose a raw TCP port (game server, database, SSH) and print its public `host:port`. Always public. `--proxy-protocol` sends the guest a PROXY v1 line with the client address. |
| `pt sandbox unexpose <id> <port>` | Remove a port exposure. Kills every token minted for it. |
| `pt sandbox revoke <id> <token> [--reason r]` | Revoke one preview token. The exposure stays up. |
| `pt sandbox egress <id> --mode allow\|deny [--cidrs c1,c2]` | Set the outbound network policy. `allow` blocks the listed CIDRs; `deny` allows only them. |
| `pt sandbox egress-clear <id>` | Clear the egress policy — allow all outbound. |
| `pt sandbox open <id> [port]` | Open a port URL in the browser (exposes it first when a port is given). |

### Snapshot and clone

| Command | What it does |
|---|---|
| `pt sandbox snapshot <id>` | Point-in-time disk snapshot of a running sandbox. |
| `pt sandbox snapshots <id>` | List its snapshots. |
| `pt sandbox snapshot-rm <id> <snap>` | Delete one snapshot. |
| `pt sandbox restore <id> [--snapshot id] [--no-wait] [--timeout s]` | Roll a sandbox back to a snapshot (latest by default). Waits for `running`. |
| `pt sandbox fork <id>` | Fork a running sandbox into a new one. |
| `pt sandbox clone <id> [--snapshot id]` | New sandbox from the latest (or a given) snapshot. |
| `pt sandbox backup <id>` | Back up a running sandbox's filesystem off-host. |
| `pt sandbox restore-from-backup <id>` | Cold-boot the sandbox from its latest backup. |

## Build templates

See [Templates](templates.md).

| Command | What it does |
|---|---|
| `pt template build <name> --image <ref> [--entrypoint cmd]` | Build from an image. |
| `pt template build <name> --repo <url> [--ref r] [--subdir d] [--dockerfile f] [--token t]` | Build from a git repo's Dockerfile. Requires the **apps** feature for your org. |
| `pt template list` / `get <id>` | List / show templates. |
| `pt template update <id> [--version v] [--cpu N] [--ram MB] [--disk GB] [--entrypoint cmd]` | Update version or sandbox defaults. Rebuild to change the image. |
| `pt template rm <id>` | Delete. |

Build flags: `--cpu`, `--ram`, and `--disk` set the template's sandbox defaults. `--size-mb` caps the rootfs. `--region` pins the build. `--wait` blocks until ready (`--timeout`, default 1800 s).

## Manage volumes

`pt vol` (or `pt volume`) manages persistent, versioned disks. A `NAME:/path` operand is a path on a volume; anything else is local. See [Volumes](volumes.md).

```bash
pt vol cp -r ./dataset data:/dataset          # upload a tree (creates `data` if missing)
pt sandbox create -t pt-base -v data:/data -v models:/models:ro
pt vol cp data:/out/report.pdf .              # download
pt vol log data                               # history, newest first
```

| Command | What it does |
|---|---|
| `pt vol create <name>` | Create a volume. |
| `pt vol list [--all] [--limit n]` | List volumes. `--all` includes temporary ones. |
| `pt vol info <name>` | Show one volume and its live mounts. |
| `pt vol mounts <name>` | List the volume's live mounts across every sandbox. |
| `pt vol rename <name> <new>` | Rename. Mounts keep working. |
| `pt vol delete <name> [--missing-ok]` | Delete a volume and its history. Refused while it is mounted. |
| `pt vol limits` | Your organization's volume limits and usage. |
| `pt vol ls <NAME:/dir> [-r] [--at ref]` | List a directory, at head or at a commit or tag. |
| `pt vol cat <NAME:/file> [--at ref]` | Print a file. |
| `pt vol cp <src> <dst> [-r] [--overwrite] [--at ref]` | Upload, download, or copy inside a volume. `-` is stdin or stdout. Uploads skip data the volume already holds. |
| `pt vol mv <NAME:/a> <NAME:/b> [--overwrite]` | Move or rename inside one volume. |
| `pt vol rm <NAME:/path> [-r]` | Remove a file, or a directory with `-r`. |
| `pt vol log <name> [--limit n] [--before cursor]` | Commit history, newest first (default 20). |
| `pt vol tag <name> [tag] [ref] [-d]` | Tag a commit (head by default). No tag lists tags; `-d` removes one. |
| `pt vol restore <name> <ref>` | Make a commit or tag current again, as a new commit. |
| `pt vol fork <name> <new> [--at ref]` | Create a new volume from a commit (head by default). |
| `pt vol commit\|pull\|status <sbx_id>:/mount` | Commit a mount now, pull the latest version into it, or show its state. |
| `pt sandbox create -v NAME:/mount[:ro][:subdir=/path][:optional]` | Mount volumes at create. Repeatable. `:optional` sends `required: false`: the create never fails for that mount (see [Optional mounts](volumes.md#optional-mounts)). |
| `pt shell -v NAME[:/mount][:ro]` | Open a shell in a throwaway sandbox with volumes mounted (at `/mnt/NAME` by default). On exit it commits every read/write mount and deletes the sandbox, unless `--keep`. |

Inside a sandbox, `pt-vol commit|pull|status /data` does the same for a mount without naming the sandbox. `pt vol commit /data` works too when the CLI is installed in the sandbox.

## Manage browsers

`pt browser` manages headless Chromium browsers. Create, resume, and `cdp-url` print the CDP URL, which is a credential. See [Browsers](browsers.md).

| Command | What it does |
|---|---|
| `pt browser create [--name n] [--idle-timeout minutes] [--region r] [--browser-profile bpf_…] [--metadata key=value]` | Create a browser and print its CDP URL. `--browser-profile` starts it with a saved profile's cookies and localStorage. `--metadata` tags it; repeat it for more tags. |
| `pt browser list [--metadata key=value]` / `get <id>` | List browsers, only those tagged with every pair when `--metadata` is given / show one. |
| `pt browser pause <id>` / `resume <id>` | Pause (closes every CDP connection) / resume and print a fresh CDP URL. |
| `pt browser cdp-url <id> [--ttl seconds] [--rotate]` | Mint a CDP URL. `--rotate` invalidates every earlier URL. |
| `pt browser create --cdp-access restricted` | Create a browser whose CDP clients can drive pages but cannot read its cookies. See [Restricted CDP](browsers.md#restricted-cdp). |
| `pt browser live-url <id> [--mode view\|control] [--ttl seconds] [--cdp]` | Print a live link's page, or its scoped CDP URL with `--cdp`. See [Live view](browsers.md#live-view). |
| `pt browser revoke-live-url <id> <link-id>` | Revoke one live link. Open connections on it close. |
| `pt browser handoff start <id> [--instructions text] [--timeout seconds] [--block input\|all]` / `status <id>` / `complete <id> [--failed] [--note text]` | Hand the browser to a person and back. `start` prints their control link. |
| `pt browser rm <id>` | Delete the browser and its profile permanently. |
| `pt browser save-profile <id> <profile-id>` | Save the browser's cookies and localStorage into a saved profile. Prints the cookie count and origins, never values. |
| `pt browser profile create <name> [--sealed] [--metadata key=value]` / `list [--metadata key=value]` / `get <id>` / `rm <id>` | Manage saved profiles. `--sealed` makes a profile that no key can download. |
| `pt browser profile seal <id>` | Seal a saved profile. Browsers still load it and save to it, and no key can download it again. Permanent. |
| `pt browser profile upload <id> <file.json>` | Replace a profile with a Playwright `storageState` file. |
| `pt browser profile download <id> [file]` | Write the profile's `storageState` JSON to a file (mode 0600), or stdout. It holds live session cookies, so treat it as a credential. |
| `pt browser create --web-bot-auth` / `--web-bot-auth-key <key-id>` | Sign every request the browser sends under the platform key / one of your signing keys. See [Web Bot Auth](browsers.md#web-bot-auth). |
| `pt browser signing-key create [--name n] [--signature-agent url] [--private-key-file file]` | Create a Web Bot Auth signing key: generated, or uploaded from a PEM or JWK file (`-` reads stdin). Never prints the private key. |
| `pt browser signing-key list` / `get <id>` / `rotate <id> [--overlap seconds] [--private-key-file file]` / `rm <id>` | List, show, rotate, or delete signing keys. |

## Run CI work on runner VMs

`pt runner` creates CI runner VMs: Ubuntu sandboxes sized and placed for build and test work, deleted at their TTL. Named caches are volumes, one per tag in your organization; each runner mounts its own fork. `finish --success` keeps the runner's cache writes as the next version of each cache, and `--failure` drops them. Both delete the runner.

| Command | What it does |
|---|---|
| `pt runner create --size 2vcpu\|4vcpu\|8vcpu\|16vcpu\|32vcpu [--image ubuntu-2404\|ubuntu-2204] [--cache tag:/path[:size_gb]] [--ttl 1h] [--ssh-key key\|@file] [--env K=V] [--idempotency-key k] [--json]` | Create a runner, wait until it runs, and print its id. `--cache` repeats, up to 8; a tag is 1-63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit, and `size_gb` is 1 to 1000. `--ttl` takes seconds or `30m`, `1h`, `1d` (default 1h, max 24h); `pt sandbox ttl` moves it later. `--idempotency-key` (8-255 characters): a retried create with the same key and flags gets the first runner back instead of a second VM. |
| `pt runner run <id> -- <cmd…> [--cwd dir] [--env K=V] [--timeout 30m]` | Run a command as a managed process, stream its output, and exit with its status. The first Ctrl-C goes to the command. |
| `pt runner ssh <id>` | Open a shell in a runner. A GitHub Actions job id or job URL opens the VM running that job. |
| `pt runner finish <id> --success\|--failure` | Keep or drop the runner's cache writes, then delete it. Prints each cache's outcome: a cache that did not stop cleanly is discarded even with `--success`, and the reason is shown. Exits non-zero if the runner could not be deleted (the verdict on its caches stands, and its TTL deletes it). |
| `pt runner rm <id>` | Delete a runner without a finish. Its cache writes are dropped. |
| `pt runner caches ls` / `rm <tag>` | List your organization's caches / delete one and every version of it. |

```bash
id=$(pt runner create --size 4vcpu --cache npm:/root/.npm)
if pt runner run "$id" -- 'cd /src && npm ci && npm test'; then pt runner finish "$id" --success; else pt runner finish "$id" --failure; fi
```

## Deploy apps

`pt app` is feature-gated per org. Apps deploy an image behind a public URL — on-demand, with releases and rollback.

| Command | What it does |
|---|---|
| `pt app create <slug> --image <ref> --port <n> [--health-path /] [--env K=V,…] [--cpu N] [--ram MB] [--region r]` | Create an app from an image. Git-source apps: `pt api POST /v1/apps`. |
| `pt app deploy <id>` | Trigger a new deployment. |
| `pt app deployments <id>` | Release history. |
| `pt app rollback <id> [--release n]` | Roll back (default: the previous release). |
| `pt app logs <id>` | Recent logs. |
| `pt app open <id>` | Open the app URL in the browser. |
| `pt app start\|stop\|restart <id>` | Lifecycle. |
| `pt app list` / `get <id>` / `rm <id>` | List / show / delete. |

## Manage keys and webhooks

See [API keys](api-keys.md) and [Webhooks](webhooks.md).

| Command | What it does |
|---|---|
| `pt key create --name <n> [--scope a,b] [--expires-in days]` | Mint an API key — the secret prints **once**. Default scope `*`. |
| `pt key scopes` | Available scopes + presets. |
| `pt key list` / `rm <id>` | List / revoke. |
| `pt webhook create --url https://… [--events a,b]` | Add an endpoint — the signing secret prints **once**. Default events `*`. |
| `pt webhook update <id> [--enable\|--disable] [--url u] [--events a,b]` | Pause/resume, or change the url or events. |
| `pt webhook test <id>` | Send a test event. |
| `pt webhook deliveries <id> [--status s]` | List delivery attempts. Filter by status (`failed`, `dead_letter`, …). |
| `pt webhook retry <id> <deliveryId>` | Retry one failed or dead-letter delivery. |
| `pt webhook list` / `rm <id>` | List / delete. |

## Manage secrets

`pt secret` stores an org credential a sandbox can spend but never holds. See [Secrets](secrets.md).

**The value is never a command-line flag.** There is no `--value`. It is read from a hidden prompt when you have a terminal, and from stdin when you do not, so it never reaches your shell history, `ps`, or a CI log.

```bash
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
pt sandbox create -t pt-base --secret search-api       # attach at create
pt sandbox secrets $SBX                                # what does this box carry?
```

Store the finished header value, scheme prefix and all: the proxy writes it verbatim.

| Command | What it does |
|---|---|
| `pt secret create <name> --allow h1,h2 --header a,b [--description d] [--on-echo block\|redact]` | Store a secret. `--allow` is exact hostnames (no wildcards); `--header` is the request headers the value is written into. |
| `pt secret list [--limit n] [--cursor c]` | List secrets. Metadata only — no command returns a value. |
| `pt secret get <name\|id>` | One secret and its live bindings. |
| `pt secret rotate <name\|id>` | Store a new value. Bindings are unchanged, so no sandbox is recreated. |
| `pt secret update <name\|id> [--name n] [--description d] [--allow h1,h2] [--header a,b] [--on-echo block\|redact]` | Edit metadata or routing. Never the value: that is `rotate`. |
| `pt secret rm <name\|id>` | Delete: revokes every binding and erases the stored value. |
| `pt secret bind <secret> --sandbox <id> --alias <name>` | Let one sandbox spend a secret. (`--env-name` is the same flag, still accepted.) |
| `pt secret unbind <bindingId>` | Revoke one binding. |
| `pt sandbox create --secret <name>` | Attach a secret at create. Repeatable; the egress it needs is applied before the VM boots. |
| `pt sandbox secrets <id>` | What that sandbox carries, and whether each credential is `armed` / `arming` / `unavailable`. |

A secret name matches `^[a-z][a-z0-9_-]{0,63}$`: lowercase, starting with a letter, up to 64 characters. `create` needs `--allow` and `--header`, and `bind` needs `--sandbox` and `--alias`. The value comes from a hidden prompt or stdin, never a flag.

Editing `--allow`, `--header`, or `--on-echo` needs the `secrets:use` scope as well as `secrets:write`. Each list you pass replaces the stored list.

## View billing and audit

See [Billing](billing.md) and [Audit log](audit.md). Both read org-scoped data. Limits and the audit log are owner/admin only.

| Command | What it does |
|---|---|
| `pt billing account` | Show the org account — plan, credits, status. |
| `pt billing usage` | Current billing-period usage. |
| `pt billing ledger [--limit n]` | Credit ledger entries — top-ups and charges. |
| `pt billing limits` | Show usage limits. |
| `pt billing limits [--limit USD] [--alert USD]` | Set the monthly limit or alert threshold. Empty string clears one. |
| `pt audit list [--action prefix] [--actor id] [--status s] [--limit n]` | List audit-log events (owner/admin only). Filter by action prefix, actor, or status. |

## Wire up an AI agent

`pt mcp` runs a stdio MCP server and adds it to your coding agent's config. See [AI agents](agents.md) for the tool list and scoping.

| Command | What it does |
|---|---|
| `pt mcp init <claude\|cursor\|windsurf>` | Merge the server into the agent's MCP config (backs up to `.bak`; writes no token). |
| `pt mcp config [--with-token]` | Print the config snippet. `--with-token` embeds a plaintext key for clients that cannot read the keychain. |
| `pt mcp start [--readonly] [--permissions <groups>] [--sandbox <id>]` | Run the server on stdio. Agents launch this; you rarely run it by hand. |

## Call any endpoint

`pt api` reaches the entire [REST API](/docs/api). Anything without a dedicated command is one request away.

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

**Scripting / CI.** Scoped API key via env, JSON output into `jq`.

```bash
export PLATINUM_API_KEY=pt_live_…
pt sandbox list --state running -o json | jq -r '.[].id'
pt sandbox exec "$SBX" 'make test' || echo "tests failed with $?"
```

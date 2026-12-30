# `pt` — the Platinum CLI

Create and drive [Platinum](https://www.platinum.dev) sandboxes, volumes, browsers, templates and webhooks from your terminal.
Docs: [platinum.dev/docs/cli](https://www.platinum.dev/docs/cli).

```sh
npm i -g @platinum-dev/cli    # provides the `pt` command
pt init                       # authenticate + print next steps (`npx @platinum-dev/cli init` also works)
pt sandbox create -t pt-base  # create a sandbox, wait until it's running
```

## Auth

`pt login` opens the dashboard so you can create an API key, then stores it in a `0600` credentials file at `~/.config/platinum/credentials` (the aws-cli / gh model). For CI, set the key in the environment — it wins over the stored key and never touches disk:

```sh
export PLATINUM_API_KEY=pt_live_...
```

- `pt init` — first-run setup: logs you in if needed, then prints what to run next (idempotent).
- `pt configure --token pt_live_...` — set a key non-interactively (also manages named profiles + defaults).
- `pt whoami` — show the identity/org for the current credentials.
- `pt logout` — remove stored credentials.

Keys are **scoped** — mint least-privilege ones with `pt key create --name ci --scope sandboxes:read --expires-in 30`. One for a CI job that deploys one app and does nothing else: `pt key create --name ci --scope app:my-app`.

## Profiles & config

Non-secret settings live in `~/.config/platinum/config.toml` as named `[profile …]`s (default region, output). Select one with `--profile prod` or `PLATINUM_PROFILE`. Precedence for settings is **flag > env > profile > default**.

The key follows its own rule: `PLATINUM_API_KEY` wins over the stored key of the profile. If you pass `--profile` and that profile has a different key of its own, the command is refused before it sends anything: unset `PLATINUM_API_KEY`, or drop `--profile`.

## Output

Human tables by default; machine-readable on demand. Honors `NO_COLOR`.

```sh
pt sandbox list                 # table
pt sandbox list -o json | jq .  # JSON for scripting
pt sandbox get <id> -o yaml     # YAML
```

## Commands

| | |
|---|---|
| `pt sandbox create/list/get/exec/wait/expose/stop/start/rm` | sandboxes (create auto-waits for `running`) |
| `pt sandbox events <id>` | what happened to a sandbox: failed starts, retries, disk pressure |
| `pt sandbox ps <id>` / `logs <id> --process <handle>` | background processes and their output; `logs <id>` alone is the output of the template's entrypoint |
| `pt vol …` | volumes: named, versioned filesystems you mount into sandboxes or onto your machine (`pt vol mount`) |
| `pt browser create/list/get/pause/resume/cdp-url/rm` | headless Chromium over CDP (the CDP URL is a credential) |
| `pt runner create/run/ssh/finish/rm` · `pt runner caches ls/rm` | CI runner VMs with named caches and a hard lifetime |
| `pt runner runs` · `pt runner logs <job>` | the GitHub Actions runs on Platinum Runners, and a job's log |
| `pt auth oidc exchange` · `pt auth oidc trusts …` | log in from CI with the job's OIDC token |
| `pt secret …` | org secrets the egress proxy spends on a sandbox's behalf |
| `pt template list/get/rm` | VM templates |
| `pt app list/get/create/deploy/env/rollback/cancel/logs/traces/trace/alert/preview/log-target/rm` | on-demand apps; `pt app deploy .` deploys a folder, with a Dockerfile or without |
| `pt member list/invite/role/rm` · `pt member invites list/revoke` | your organization's members and invitations |
| `pt key list/create/rm/scopes` | API keys |
| `pt org list/current/rename` | your organizations, and the one the key acts in |
| `pt webhook list/create/test/rm` | webhooks |
| `pt api <METHOD> <path>` | authenticated passthrough to **any** endpoint |
| `pt completion bash\|zsh\|fish` | shell completion |

### Worker deployment

`pt worker deploy <project>` uploads and activates the project. Without celld,
`pt worker deploy <project> --no-activate` uploads only and prints the version,
whether newly created or already present; it leaves the active version unchanged.
Activate it later with `pt worker activate <name> <version>`.
`--no-activate` is refused when celld is installed because celld activates its own deployment.

### Waiters

The sandbox lifecycle is async, so `pt` waits for you:

```sh
pt sandbox create -t pt-base            # blocks until running
pt sandbox create -t pt-base --no-wait  # return immediately
pt sandbox wait <id> --state running --timeout 180
```

### `pt api` — the escape hatch

Anything without a dedicated command is one request away — no waiting on the CLI to catch up with the API:

```sh
pt api /v1/sandboxes
pt api POST /v1/sandboxes -d '{"template":"pt-base","cpu":2}'
pt api POST /v1/sandboxes --data @body.json
cat body.json | pt api POST /v1/sandboxes -d -
pt api /v1/sandboxes/<id>/metrics -o yaml
```

`-d` / `--data` accepts a literal body, `@file`, or `-` to read stdin through
EOF. All three send the supplied UTF-8 text unchanged, including JSON strings,
numbers, booleans and `null`; non-JSON raw bodies remain supported. Reading a file
or stdin unsuccessfully fails the command before sending a request. With data
and no explicit method, the method defaults to POST.

## Development

```sh
bun run dev -- sandbox list   # run from source
bun run build                 # bundle to dist/pt.js (tsup)
bun run build:bin             # standalone binaries (bun --compile)
```

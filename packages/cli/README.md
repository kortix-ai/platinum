# `pt` — the Platinum CLI

Create and drive Platinum sandboxes, templates, volumes, apps and webhooks from your terminal.

```sh
npm i -g @platinum-dev/cli    # provides the `pt` command
pt init                       # authenticate + print next steps (`npx @platinum-dev/cli init` also works)
pt sandbox create -t pt-base  # create a sandbox, wait until it's running
```

## Auth

`pt login` opens the dashboard so you can create an API key, then stores it in a `0600` credentials file at `~/.config/platinum/credentials` (the aws-cli / gh model). For CI, set the key in the environment — it always wins and never touches disk:

```sh
export PLATINUM_API_KEY=pt_live_...
```

- `pt init` — first-run setup: logs you in if needed, then prints what to run next (idempotent).
- `pt configure --token pt_live_...` — set a key non-interactively (also manages named profiles + defaults).
- `pt whoami` — show the identity/org for the current credentials.
- `pt logout` — remove stored credentials.

Keys are **scoped** — mint least-privilege ones with `pt key create --name ci --scope sandboxes:read --expires-in 30`.

## Profiles & config

Non-secret settings live in `~/.config/platinum/config.toml` as named `[profile …]`s (default region, output). Select one with `--profile prod` or `PLATINUM_PROFILE`. Precedence everywhere is **flag > env > profile > default**.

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
| `pt template list/get/rm` | VM templates |
| `pt volume list/get/create/rm` | persistent volumes |
| `pt app list/get/deploy/logs/rm` | on-demand apps |
| `pt key list/create/rm/scopes` | API keys |
| `pt webhook list/create/test/rm` | webhooks |
| `pt api <METHOD> <path>` | authenticated passthrough to **any** endpoint |
| `pt completion bash\|zsh\|fish` | shell completion |

### JuiceFS Shared Volumes

Use `pt volume create --type shared --driver juicefs --size 20 --inode-quota 100000`.
Lifecycle commands generate an idempotency key per run when `--idempotency-key`
is omitted. If a run fails with an unknown outcome (network error or 5xx), the
key is printed on stderr; rerun with `--idempotency-key <key>` to recover the
same request instead of starting a second one. `pt volume sync barrier` prints
the key it used as `idempotency_key` on the receipt. Pass your own key when a
script must be safe to rerun from the start. `pt volume usage
reconcile`, `pt volume operations get/wait`, and `pt volume checkpoints` cover
the async workflow. `checkpoints restore --wait` preserves the fork target in
its output. With Git-v1 capability discovery enabled, `pt volume git` mirrors
project/workspace lifecycle, project usage reconciliation, and bounded Git
reads that return retryable 503 when the host does not finish; it accepts no
repository path, remote, gitdir, or credential. See
the [JuiceFS client parity guide](../../docs/juicefs-client-parity.md).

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
pt api /v1/sandboxes/<id>/metrics -o yaml
```

## Development

```sh
bun run dev -- sandbox list   # run from source
bun run build                 # bundle to dist/pt.js (tsup)
bun run build:bin             # standalone binaries (bun --compile)
```

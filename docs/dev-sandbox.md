---
icon: Terminal
title: Develop inside a sandbox
description: Make a sandbox your development machine, with an agent inside that can spawn its own child sandboxes.
---

A sandbox can be your development machine: a repository, a shell and a coding agent you reach from any device. The agent spins up child sandboxes for heavy work, with a key that can't touch anything else you own.

## Build the template

Do this once. `debian-dev` is not built in; templates are private to your organization.

```bash
pt api POST /v1/templates/from-spec -d '{
  "name": "debian-dev",
  "base_image": "docker.io/library/debian:12",
  "default_cpu": 2, "default_ram_mb": 6144, "default_disk_gb": 20,
  "size_mb": 5120,
  "steps": [{"op": "run", "cmd": "export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y --no-install-recommends tmux git curl ca-certificates less nano ripgrep openssh-client python3 nodejs npm && (npm install -g @anthropic-ai/claude-code || true) && apt-get clean && rm -rf /var/lib/apt/lists/*"}]
}'
```

Wait until `pt template list` shows it `ready`. Change the steps to taste, but keep `tmux` for [Tabs](#keep-terminals-open-with-tabs).

## Create the sandbox

```bash
pt sandbox create -t debian-dev --cpu 2 --ram 6144 --disk 20 --name dev
```

Size the disk for build output: a full disk breaks the terminal too. Grow it any time, without stopping:

```bash
pt sandbox resize <id> --disk 35
```

Disks never shrink. See [Resize](sandboxes.md#resize).

## Run the agent as a non-root user

You get a root shell, and Claude Code refuses `--dangerously-skip-permissions` as root. Make an ordinary user:

```bash
apt-get update && apt-get install -y --no-install-recommends sudo
useradd -m -s /bin/bash dev
usermod -aG sudo dev
echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev
```

Move your repository and the agent's config into `/home/dev` and `chown -R dev:dev /home/dev`. If you must stay root, `IS_SANDBOX=1` tells Claude Code the sandbox is the boundary.

Terminals open a login shell, which skips `~/.bashrc`. If your aliases seem missing, run `printf '[ -f ~/.bashrc ] && . ~/.bashrc\n' > ~/.bash_profile`.

## Keep terminals open with Tabs

Open `https://www.platinum.dev/tabs?id=<sandbox-id>`. Each tab is a tmux session in the sandbox, so it survives a closed browser or a new device. ✕ ends the session.

## Give the agent its own key

Mint a [sandbox-scoped key](api-keys.md#scope-a-key-to-one-sandbox). It can drive this sandbox and its children, and nothing else.

```bash
pt key create --name agent --scope "sandbox:sbx_01K…"
```

Put it in a file every shell sources:

```bash
cat > /etc/pt-agent.env <<'EOS'
export PLATINUM_API_KEY="pt_live_…"
export PT_API_URL="https://api.platinum.dev"
EOS
```

## Spawn children for heavy work

The agent runs a build, a migration or a load test in a child instead of the box it lives on.

```bash
pt sandbox create -t debian-dev --cpu 2 --ram 6144 --disk 20 --no-wait
pt sandbox children <this-sandbox-id>
pt sandbox exec <child-id> -- bash -lc 'cargo check'
pt sandbox rm <child-id>
```

- **No `--parent` needed.** A sandbox-scoped key parents every new sandbox to its own, so the agent can always see what it made.
- **One level only.** A child using the same key creates siblings, not grandchildren. Use it for work pools, not deep agent trees.

## Delete children safely

`pt sandbox children <id> -o json` also prints each child's `parent_id`, so grepping ids out of it can delete the sandbox you're in. Read the `id` field only:

```bash
pt sandbox children <id> -o json \
  | python3 -c 'import sys,json;[print(x["id"]) for x in json.load(sys.stdin)]'
```

- A scoped key can't delete its own sandbox: `403 cannot_delete_scope_root`. A full-access key can, so parse carefully.
- A parent with live children can't be deleted: `409 sandbox_has_children` lists them.

## Back up before you experiment

Sandboxes back up hourly by default. Take one now before a risky change:

```bash
pt sandbox backup <id>
```

A restore loses anything written after the last backup.

## See also

- **[Sandboxes](sandboxes.md)**: lifecycle, resize, parents and children
- **[API keys](api-keys.md#scope-a-key-to-one-sandbox)**: scope a key to one sandbox
- **[Claude Code](claude-code.md)** and **[Codex](codex.md)**: one headless agent per task instead
- **[Claude Code remote](/blog/claude-code-remote)**: SSH and tmux into a sandbox that survives a stop

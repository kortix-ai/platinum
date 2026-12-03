---
icon: Laptop
title: Develop inside a sandbox
description: Turn a sandbox into a persistent development machine with a coding agent inside it that can create its own child sandboxes.
---

Use a sandbox as your development machine. It holds your repository, your terminals and a coding agent, and you reach it from any device. The agent gets a key that reaches only this sandbox and its children.

This is the inverse of [AI agents](agents.md). There, an agent on your laptop drives Platinum. Here, the agent lives inside the sandbox.

## What you need

- The `pt` CLI, signed in. See [CLI](cli.md).
- A template with `tmux`, git and the agent. The next step builds one.

## Build the template

Build a template once. Templates belong to the organization that built them, so `debian-dev` exists only after you build it. Without it, `-t debian-dev` answers "template not found".

```bash
pt api POST /v1/templates/from-spec -d '{
  "name": "debian-dev",
  "base_image": "docker.io/library/debian:12",
  "default_cpu": 2, "default_ram_mb": 6144, "default_disk_gb": 20,
  "size_mb": 5120,
  "steps": [{"op": "run", "cmd": "export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y --no-install-recommends tmux git curl ca-certificates less nano ripgrep openssh-client python3 nodejs npm && (npm install -g @anthropic-ai/claude-code || true) && apt-get clean && rm -rf /var/lib/apt/lists/*"}]
}'
```

The build runs in the background, from `building` to `ready`. Watch it with `pt template list`, and create nothing from it until it is `ready`. Keep `tmux` in the step list: the browser terminals need it.

## Create the sandbox

Create the sandbox with room for a coding agent and a toolchain:

```bash
pt sandbox create -t debian-dev --cpu 2 --ram 6144 --disk 20 --name dev
```

**Size the disk for build output.** A full disk stops the build, and it can stop the terminal server too.

## Grow the disk

Grow the disk with `pt sandbox resize`. A running sandbox grows in place, and its processes keep running:

```bash
pt sandbox resize <id> --disk 35
```

Disk can grow but not shrink. When a running sandbox answers `409 disk_grow_unsupported`, stop it, then resize it. The next start cold-boots it, which ends every process. The files survive.

## Run the agent as a non-root user

Sandboxes give you a root shell. Claude Code refuses `--dangerously-skip-permissions` as root, so create an ordinary user. The `debian-dev` template has no `sudo`, so install it first:

```bash
apt-get update && apt-get install -y --no-install-recommends sudo
useradd -m -s /bin/bash dev
usermod -aG sudo dev
echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev
chown -R dev:dev /home/dev
```

Move the repository and the agent's credentials into that user's home. Root can still run the agent with `IS_SANDBOX=1`, which tells Claude Code that the sandbox is the boundary.

## Open terminals that survive a browser close

Open `https://www.platinum.dev/tabs?id=<sandbox-id>`. Each tab is a tmux session inside the sandbox. It survives a browser close, a reload and a device switch. Close a tab with ✕ to end its session.

tmux opens a login shell, which reads `~/.bash_profile` or `~/.profile`, not `~/.bashrc`. Source `~/.bashrc` from a login shell so your aliases and variables load:

```bash
printf '[ -f ~/.bashrc ] && . ~/.bashrc\n' > ~/.bash_profile
```

## Give the agent its own key

Create a [sandbox-scoped key](api-keys.md). It reaches this sandbox and its children, and nothing else in your organization:

```bash
pt key create --name agent --scope "sandbox:sbx_01K…"
```

Write the key into the sandbox, and source the file from every shell. The `pt` CLI reads `PLATINUM_API_KEY`, and the SDKs read `PT_TOKEN`:

```bash
cat > /etc/pt-agent.env <<'EOS'
export PLATINUM_API_KEY="pt_live_…"
export PT_TOKEN="$PLATINUM_API_KEY"
export PT_API_URL="https://api.platinum.dev"
EOS
```

## Run heavy work in child sandboxes

Run a build, a migration or a load test in a child sandbox, not in the sandbox the agent lives in:

```bash
pt sandbox create -t debian-dev --cpu 2 --ram 6144 --disk 20 --no-wait
pt sandbox list --parent <this-sandbox-id>
pt sandbox exec <child-id> -- bash -lc 'cargo check'
pt sandbox rm <child-id>
```

A scoped key needs no `--parent`. A create with that key always makes a child of the scoped sandbox. The scope covers one level: the scoped sandbox and its direct children.

## Delete children safely

> **Warning:** `pt sandbox children <id> -o json` prints each child's `parent_id`. A loop that greps ids from that output also matches the parent, and deletes the sandbox you work in.

Take ids from the `id` field only:

```bash
pt sandbox children <id> -o json \
  | python3 -c 'import sys,json;[print(x["id"]) for x in json.load(sys.stdin)]'
```

| Delete | Answer |
|---|---|
| The scoped sandbox, with its own scoped key | `403 cannot_delete_scope_root` |
| A parent that still has live children | `409 sandbox_has_children`, with the children's ids |

A full-access key can delete the scoped sandbox. Delete children before the parent.

## Back up before you experiment

Take an off-host backup before a migration or a large refactor. It runs in the background:

```bash
pt sandbox backup <id>
```

`pt sandbox restore-from-backup <id>` cold-boots the sandbox from its latest backup. You lose what was written after that backup.

## Clean up

Stopped sandboxes bill their disk. Delete children you no longer need, then the development sandbox itself when the project ends:

```bash
pt sandbox rm <child-id>
pt sandbox rm <id>
```

## See also

- [Sandboxes](sandboxes.md): lifecycle, parent and child sandboxes
- [API keys](api-keys.md): scope a key to one sandbox
- [CLI](cli.md): the `pt` command reference
- [Run Claude Code](claude-code.md) or [Codex](codex.md) in a cloud sandbox: a headless agent per task

---
icon: Bot
title: Run Claude Code in a cloud sandbox
description: Give every Claude Code task its own microVM, with your API key kept out of it.
---

Run Claude Code headless in a sandbox, one per task. It installs, edits and runs tests there instead of on your machine, and your Anthropic key never enters the VM.

## Store the key as a secret

```bash
printf '%s' "$ANTHROPIC_API_KEY" | pt secret create anthropic --allow api.anthropic.com --header x-api-key
```

The egress proxy writes the key into `x-api-key` on requests to `api.anthropic.com`. Nothing the agent runs can print it.

![The egress proxy writes the stored key into x-api-key, only for api.anthropic.com.](/docs-media/claude-code/key-route.svg)

## Create a sandbox and install

```bash
SBX=$(pt sandbox create -t pt-base --name claude-task --secret anthropic \
  --env ANTHROPIC_API_KEY=unused --cpu 2 --ram 4096 --disk 10 -q)

pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "apt-get update && apt-get install -y git nodejs npm && npm install -g @anthropic-ai/claude-code > /root/install.log 2>&1"}'
```

- `ANTHROPIC_API_KEY=unused` lets Claude Code start. The proxy replaces the header on every request.
- `pt-base` has no Node. The install outlasts `exec`'s 30-second default, so it runs as a background [process](processes.md).
- Build these steps into a [template](templates.md) once to skip them on every task.

Check that it reaches the API:

```bash
pt sandbox exec $SBX --timeout 80 'IS_SANDBOX=1 claude -p "Reply with OK"'
```

## Run a task

```bash
cat > task.sh <<'EOF'
cd /root && git clone https://github.com/your-org/your-repo app && cd app
IS_SANDBOX=1 claude -p "Run the tests and fix the first failure" \
  --dangerously-skip-permissions --output-format json > /root/result.json
EOF
pt sandbox cp task.sh $SBX:/root/task.sh
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh /root/task.sh"}'
```

When it finishes, copy the result out:

```bash
pt sandbox cp $SBX:/root/result.json ./result.json
```

Claude Code refuses `--dangerously-skip-permissions` as root. `IS_SANDBOX=1` tells it the VM is the boundary. To avoid root, see [Run the agent as a non-root user](dev-sandbox.md#run-the-agent-as-a-non-root-user).

## Limit where it can connect

```bash
pt sandbox network $SBX --allow-out github.com,*.github.com,registry.npmjs.org --deny-out all
```

`api.anthropic.com` stays reachable because the secret allows it. See [Allow only some destinations](networking.md#allow-only-some-destinations).

## Pause while you review

```bash
pt sandbox stop $SBX
pt sandbox start $SBX
```

A stop saves memory and running processes, so the agent carries on after `start`. Stopped, it bills only disk. See [Check what came back](sandboxes.md#check-what-came-back).

## Try two approaches at once

```bash
pt sandbox fork $SBX
```

A fork copies the disk and boots fresh. Claude Code is installed, but no process carries over. See [Clone or fork a sandbox](snapshots.md#clone-or-fork-a-sandbox).

## See also

- **[Run Codex in a cloud sandbox](codex.md)**: the same setup for Codex
- **[Develop inside a sandbox](dev-sandbox.md)**: a long-lived agent box
- **[Secrets](secrets.md)**: keys the sandbox never sees
- **[Run Docker in a sandbox](docker.md)**: let the agent build containers

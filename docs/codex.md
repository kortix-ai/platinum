---
icon: Bot
title: Run Codex in a cloud sandbox
description: Give every Codex task its own microVM, with your OpenAI key kept out of it.
---

Run the Codex CLI headless in a sandbox, one per task. The VM is the boundary, so Codex can edit, build and test with no approval prompts, and your OpenAI key never enters it.

## Store the key as a secret

```bash
printf 'Bearer %s' "$OPENAI_API_KEY" | pt secret create openai --allow api.openai.com --header authorization
```

The egress proxy writes `Authorization: Bearer …` on requests to `api.openai.com`.

![The egress proxy writes the stored key into authorization, only for api.openai.com.](/docs-media/codex/key-route.svg)

## Create a sandbox and install

```bash
SBX=$(pt sandbox create -t pt-base --name codex-task --secret openai \
  --env CODEX_API_KEY=unused --cpu 2 --ram 4096 --disk 10 -q)

pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "apt-get update && apt-get install -y git nodejs npm && npm install -g @openai/codex > /root/install.log 2>&1"}'
```

- `CODEX_API_KEY=unused` lets Codex start. The proxy replaces the header on every request.
- `pt-base` has no Node. The install outlasts `exec`'s 30-second default, so it runs as a background [process](processes.md).

## Point Codex at HTTPS

The proxy strips WebSocket upgrades on any host it writes a secret for. Tell Codex to use HTTPS from the start:

```bash
cat > config.toml <<'EOF'
model_provider = "openai-https"

[model_providers.openai-https]
name = "OpenAI over HTTPS"
base_url = "https://api.openai.com/v1"
env_key = "CODEX_API_KEY"
wire_api = "responses"
supports_websockets = false
EOF
pt sandbox exec $SBX 'mkdir -p /root/.codex'
pt sandbox cp config.toml $SBX:/root/.codex/config.toml
pt sandbox exec $SBX --timeout 80 'codex exec --skip-git-repo-check "Reply with OK"'
```

Build the install and config into a [template](templates.md) once to skip them on every task.

## Run a task

```bash
cat > task.sh <<'EOF'
cd /root && git clone https://github.com/your-org/your-repo app && cd app
codex exec --dangerously-bypass-approvals-and-sandbox --json \
  -o /root/last-message.txt "Run the tests and fix the first failure" > /root/events.jsonl
EOF
pt sandbox cp task.sh $SBX:/root/task.sh
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh /root/task.sh"}'
```

When it finishes, copy the result out:

```bash
pt sandbox cp $SBX:/root/last-message.txt ./last-message.txt
```

`--dangerously-bypass-approvals-and-sandbox` turns off Codex's own sandbox and prompts, which is what you want inside a microVM. `--json` streams events and `-o` writes the final message.

## Limit where it can connect

```bash
pt sandbox network $SBX --allow-out github.com,*.github.com,registry.npmjs.org --deny-out all
```

`api.openai.com` stays reachable because the secret allows it. See [Allow only some destinations](networking.md#allow-only-some-destinations).

## Pause while you review

```bash
pt sandbox stop $SBX
pt sandbox start $SBX
```

A stop saves memory and running processes, so the task carries on after `start`. Stopped, it bills only disk. See [Check what came back](sandboxes.md#check-what-came-back).

## Try two fixes at once

```bash
pt sandbox fork $SBX
```

A fork copies the disk and boots fresh. Codex is installed, but no process carries over. See [Clone or fork a sandbox](snapshots.md#clone-or-fork-a-sandbox).

## See also

- **[Run Claude Code in a cloud sandbox](claude-code.md)**: the same setup for Claude Code
- **[Develop inside a sandbox](dev-sandbox.md)**: a long-lived agent box
- **[Secrets](secrets.md)**: keys the sandbox never sees

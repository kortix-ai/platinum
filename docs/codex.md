---
icon: Bot
title: Run Codex in a cloud sandbox
description: Run the Codex CLI headless in a Platinum sandbox, one microVM per task, with the OpenAI key kept outside the VM where your client allows it.
---

Run the Codex CLI in a Platinum sandbox to give every task its own microVM. Codex edits, builds and tests there with no approval prompts, because the VM is the boundary. A stop pauses it with its processes intact.

## Create a sandbox

`pt-base` is Debian 13 with Python and no Node. Give the agent room:

```bash
SBX=$(pt sandbox create -t pt-base --name codex-task --cpu 2 --ram 4096 --disk 10 -q)
```

## Install Codex

`pt sandbox exec` waits 30 seconds by default and about 85 seconds at most. Run installs as a [managed process](processes.md):

```bash
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh -c \"apt-get update && apt-get install -y curl git nodejs npm && npm install -g @openai/codex > /root/install.log 2>&1\""}'
pt sandbox exec $SBX 'codex --version'
```

To skip the install on every task, build the same steps into a [template](templates.md) once.

## Give Codex a key

Codex reads `CODEX_API_KEY`. Two ways to provide it:

| Option | The key lives | Use it when |
|---|---|---|
| An organization [secret](secrets.md) | In Platinum; the egress proxy writes the header | The route check below passes |
| `codex login --with-api-key` inside the sandbox | On the sandbox disk, in `~/.codex` | The route check fails; combine it with a network allowlist |

With a secret, the proxy writes `Authorization: Bearer …` into requests to `api.openai.com`. `unused` satisfies Codex at startup:

```bash
printf 'Bearer %s' "$OPENAI_API_KEY" | pt secret create openai --allow api.openai.com --header authorization
SBX=$(pt sandbox create -t pt-base --secret openai --env CODEX_API_KEY=unused --cpu 2 --ram 4096 --disk 10 -q)
```

Secrets carry HTTP/1.1 only. Check the route before a long run:

```bash
pt sandbox exec $SBX --timeout 80 'codex exec --skip-git-repo-check "Reply with OK"'
```

## Run a task

Write the task as a script, copy it in, and start it as a managed process:

```bash
cat > task.sh <<'EOF'
cd /root && git clone https://github.com/your-org/your-repo app && cd app
codex exec --dangerously-bypass-approvals-and-sandbox --json \
  -o /root/last-message.txt "Run the tests and fix the first failure" > /root/events.jsonl
EOF
pt sandbox cp task.sh $SBX:/root/task.sh
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh /root/task.sh"}'
```

`--dangerously-bypass-approvals-and-sandbox` turns off Codex's own sandbox and prompts. Codex documents it for environments that are sandboxed from outside, which a microVM is. `--json` streams events; `-o` writes the final message. Copy them out when the process ends:

```bash
pt sandbox cp $SBX:/root/last-message.txt ./last-message.txt
```

## Limit where the agent can connect

Allow only the hosts the task needs. A secret's host stays reachable:

```bash
pt sandbox network $SBX --allow-out github.com,*.github.com,registry.npmjs.org --deny-out all
```

With `codex login` instead of a secret, add `api.openai.com` to the list. See [Allow only some destinations](networking.md#allow-only-some-destinations).

## Pause it, keep the session

Stop the sandbox while a change waits for review:

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
```

`restore: "memory"` means the same processes continue. `"disk_only"` means files survived and the task restarts. A stopped sandbox bills disk only. [Stop and start](sandboxes.md#stop-and-start) lists when a stop saves disk only.

## Run attempts in parallel

Fork a configured sandbox to try two fixes at once. The fork copies the disk and boots fresh:

```bash
pt sandbox fork $SBX
```

See [Clone or fork a sandbox](snapshots.md#clone-or-fork-a-sandbox).

## See also

- [Run Claude Code in a cloud sandbox](claude-code.md)
- [Develop inside a sandbox](dev-sandbox.md)
- [Secrets](secrets.md) and [Networking](networking.md)

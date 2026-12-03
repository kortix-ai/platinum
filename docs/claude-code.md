---
icon: ClaudeMark
title: Run Claude Code in a cloud sandbox
sidebarTitle: Run Claude Code
description: Run Claude Code headless in a Platinum sandbox, one sandbox per task, with the API key held outside the sandbox and a stop that keeps the agent running.
---

Run Claude Code in a Platinum sandbox to give every task its own sandbox. The agent installs packages, runs tests and edits files there, never on your machine. A stop pauses it with its processes intact.

For an agent that lives in a sandbox as your development machine, see [Develop inside a sandbox](dev-sandbox.md).

## What you need

- The `pt` CLI, signed in. See [CLI](cli.md).
- An Anthropic API key in `ANTHROPIC_API_KEY` on your machine.
- A repository the agent can clone.

## Store the API key outside the sandbox

Store your Anthropic key as an organization [secret](secrets.md). The egress proxy writes it into the `x-api-key` header of requests to `api.anthropic.com`. The sandbox never holds the value, so code the agent runs cannot print it.

```bash
printf '%s' "$ANTHROPIC_API_KEY" | pt secret create anthropic --allow api.anthropic.com --header x-api-key
```

![Claude Code in the sandbox sends the placeholder key unused. The egress proxy on the host writes the stored secret into x-api-key, only for api.anthropic.com, so the API receives the real key and the sandbox never holds it.](/docs-media/claude-code/key-route.svg)

## Create a sandbox

`pt-base` is Debian 13 with Python and no Node. Attach the secret and give the agent room. Claude Code wants a key to start: `unused` satisfies it, and the proxy overwrites the header on every request.

```bash
SBX=$(pt sandbox create -t pt-base --name claude-task --secret anthropic --env ANTHROPIC_API_KEY=unused --cpu 2 --ram 4096 --disk 10 -q)
```

## Install Claude Code

`pt sandbox exec` waits 30 seconds by default and about 85 seconds at most. Run the install as a [managed process](processes.md); it takes a minute or two:

```bash
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh -c \"(apt-get update && apt-get install -y curl git nodejs npm && npm install -g @anthropic-ai/claude-code) > /root/install.log 2>&1\""}'
```

Then confirm the agent reaches the API through the proxy:

```bash
pt sandbox exec $SBX --timeout 80 'IS_SANDBOX=1 claude -p "Reply with OK"'
```

To skip the install on every task, build the same steps into a [template](templates.md) once, as in [Build the template](dev-sandbox.md#build-the-template).

## Run a task

Write the task as a script, copy it in, and start it as a managed process. It keeps running after your command returns:

```bash
cat > task.sh <<'EOF'
cd /root && git clone https://github.com/your-org/your-repo app && cd app
IS_SANDBOX=1 claude -p "Run the tests and fix the first failure" \
  --dangerously-skip-permissions --output-format json > /root/result.json
EOF
pt sandbox cp task.sh $SBX:/root/task.sh
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh /root/task.sh"}'
```

Claude Code refuses `--dangerously-skip-permissions` as root. `IS_SANDBOX=1` tells it the sandbox is the boundary; [Run the agent as a non-root user](dev-sandbox.md#run-the-agent-as-a-non-root-user) avoids it. Copy the result out when the process ends:

```bash
pt sandbox cp $SBX:/root/result.json ./result.json
```

## Limit where the agent can connect

Allow only the hosts the task needs. The secret's host stays reachable:

```bash
pt sandbox network $SBX --allow-out github.com,*.github.com,registry.npmjs.org --deny-out all
```

See [Allow only some destinations](egress.md#allow-only-some-destinations) for the rules.

## Pause it, keep the session

Stop the sandbox while the agent waits for review. The stop saves memory and running processes when it can:

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
```

`restore: "memory"` means the same processes continue. `"disk_only"` means files survived and the agent restarts. A stopped sandbox bills disk only. [Check what a stop kept](sandboxes-lifecycle.md#check-what-a-stop-kept) lists when a stop saves disk only.

## Run attempts in parallel

Fork a configured sandbox to try two approaches at once. A fork copies the disk and boots fresh, so Claude Code is installed but no process carries over:

```bash
pt sandbox fork $SBX
```

See [Fork a sandbox](snapshots.md#fork-a-sandbox).

## Clean up

Delete the sandbox, and any forks, when the task is done. A stopped sandbox still bills its disk:

```bash
pt sandbox rm $SBX
```

## See also

- [Run Codex in a cloud sandbox](codex.md)
- [Develop inside a sandbox](dev-sandbox.md)
- [Secrets](secrets.md) and [Networking](networking.md)
- [Claude Code remote](/blog/claude-code-remote): SSH in from any device, a tmux session that survives a stop
- [Background agents](/blog/background-agents-infrastructure): many coding agents in parallel, one sandbox each

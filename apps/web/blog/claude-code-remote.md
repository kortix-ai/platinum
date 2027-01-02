---
title: "Claude Code remote: keep it running when your laptop sleeps"
description: "Run Claude Code on a remote machine that never sleeps: a Platinum sandbox you SSH into from any device, a tmux session that survives disconnects, and a stop that keeps it."
date: 2026-11-19
author: Platinum team
tags: [agents, claude-code, ssh]
---

Running Claude Code remote means putting it on a machine that stays up when your laptop closes. A Platinum sandbox is that machine: SSH in from any client, start Claude Code in tmux, and disconnect. Stop the sandbox while you are away, and start it later with the same session still running.

![Any SSH client connects to sshd on a Platinum sandbox's exposed TCP port and attaches to a tmux session. The sandbox stops with its memory saved and starts again at the same address with the same session.](/blog/claude-code-remote/remote.svg "Disconnect, stop, start: the tmux session is still there.")

## Give the sandbox SSH

Install SSH, tmux and Claude Code as a [managed process](/docs/processes), add your public key, run `sshd`, and expose port 22 as a raw TCP port:

```bash
SBX=$(pt sandbox create -t pt-base --name claude-remote --cpu 2 --ram 2048 --disk 10 -q)
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "sh -c \"apt-get update && apt-get install -y openssh-server tmux nodejs npm && npm install -g @anthropic-ai/claude-code > /root/install.log 2>&1\""}'
pt sandbox exec $SBX 'mkdir -p /root/.ssh /run/sshd'
pt sandbox cp ~/.ssh/id_ed25519.pub $SBX:/root/.ssh/authorized_keys
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "/usr/sbin/sshd -D -e"}'
pt sandbox expose $SBX 22 --tcp    # prints host:port
```

Login is by key only. For the Anthropic key itself, attach it as a [secret](/docs/secrets#attach-a-secret-to-a-sandbox) so the sandbox never holds it.

## Start Claude Code in tmux

Connect with the printed host and port, then start Claude Code inside a tmux session:

```bash
ssh -p <port> root@<host>
tmux new -s claude
IS_SANDBOX=1 claude
```

Detach with `Ctrl-b d` and close the connection. Claude Code keeps working. Later, from a laptop, a desktop or a phone's SSH app, run the same `ssh` command and `tmux attach -t claude`.

## Stop it while you are away

A running sandbox bills CPU and RAM. Stop it when nothing needs to happen, and start it when you are back:

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
```

We ran this with a counter in tmux in place of Claude Code, which is just another process:

| Step | What we saw |
|---|---|
| Disconnect and reconnect | The same tmux session; the counter at 25 |
| Stop, wait 30 s, start | `memory_saved: true`, then `restore: "memory"` |
| SSH again, same host and port | The same session; the counter at 29, then 31 |

A stopped sandbox bills disk only. When a start reports `restore: "disk_only"`, files survived but processes did not: start `sshd` and Claude Code again. [Stop and start](/docs/sandboxes-lifecycle#stop-a-sandbox) lists when that happens.

## When to use this instead of headless runs

Use a remote session when you want to watch and steer Claude Code. For one task per sandbox with no terminal, run it headless as in [Background agents](/blog/background-agents-infrastructure).

Related: [Parallel coding agents: measure CLI startup first](/blog/coding-agent-start-times), [Run background agents in separate cloud VMs](/blog/background-agents-infrastructure), [Docker Sandboxes alternative: a sandbox with no session cap](/blog/docker-sandboxes-alternative), [A sandbox for reinforcement learning, cloned per rollout](/blog/rl-environments-fork).

Sources, checked November 2026: [processes](/docs/processes), [networking](/docs/networking#expose-a-raw-tcp-port), [sandboxes](/docs/sandboxes). Run 2026-11-19 on Platinum's development environment with Claude Code 2.1.328.

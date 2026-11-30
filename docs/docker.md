---
icon: Container
title: Run Docker in a sandbox
description: Run a real dockerd and Compose in a sandbox, with no --privileged and no host socket.
---

Every sandbox is a microVM with its own kernel, so `dockerd` runs in it like on any VM. No privileged container, no mounted host socket, nothing shared with other sandboxes. A stop that saves memory keeps your containers running.

![A Platinum host runs one microVM per sandbox under KVM. The sandbox boots its own kernel, dockerd runs inside it as a managed process, and its containers keep running through a stop.](/docs-media/docker/docker-in-a-sandbox.svg)

## Install Docker

`pt-base` is a Debian image. Install Docker and Compose with `apt` as a [managed process](processes.md), since it can outlast one `exec` call:

```bash
SBX=$(pt sandbox create -t pt-base --cpu 2 --ram 2048 --disk 10 -q)
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "apt-get update && apt-get install -y docker.io docker-compose > /root/install.log 2>&1"}'
```

To skip this on every sandbox, bake it into a [template](templates.md) once.

## Start the daemon

Run `dockerd` as a managed process so it keeps running:

```bash
pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd": "dockerd"}'
pt sandbox exec $SBX 'docker run --rm hello-world'
```

## Run a Compose stack

```yaml
services:
  redis:
    image: redis:7-alpine
  counter:
    image: redis:7-alpine
    command: sh -c 'while true; do redis-cli -h redis incr hits > /dev/null; sleep 1; done'
    depends_on: [redis]
```

```bash
pt sandbox exec $SBX 'mkdir -p /root/app'
pt sandbox cp compose.yaml $SBX:/root/app/compose.yaml
pt sandbox exec $SBX --timeout 80 'cd /root/app && docker compose up -d'
pt sandbox exec $SBX 'cd /root/app && docker compose exec -T redis redis-cli get hits'
```

## Stop it and keep the containers

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"    # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/start?wait_for_state=running"   # "restore": "memory"
pt sandbox exec $SBX 'cd /root/app && docker compose ps'
```

The counter keeps counting from where it was. A stopped sandbox bills only its disk.

| After | Containers | Images and volumes |
|---|---|---|
| Start with `restore: "memory"` | Still running | Kept |
| Start with `restore: "disk_only"` | Stopped. Start `dockerd` and `docker compose up -d` again. | Kept |
| A [fork](snapshots.md#clone-or-fork-a-sandbox) | Not running. The fork boots fresh from a copy of the disk. | Copied |

## See also

- **[Managed processes](processes.md)**: keep `dockerd` and other servers running
- **[Templates](templates.md)**: bake Docker into an image once
- **[Networking](networking.md)**: expose a container's port with a preview URL
- **[Run Claude Code in a cloud sandbox](claude-code.md)**: a coding agent that can build and run containers

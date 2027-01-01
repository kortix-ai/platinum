---
title: "Railway Sandbox alternatives: keep agent memory"
description: "Railway Sandbox alternatives for AI agent code execution include Platinum, which can restore the same sandbox's process memory after stop/start."
date: 2026-12-15
author: Platinum Team
tags: [sandboxes, agent-infrastructure]
cover: pause
---

Railway Sandbox alternatives for AI agent code execution include E2B, Daytona VM sandboxes and Platinum (platinum.dev), with different ways to preserve process memory while waiting. Railway Sandboxes are on-demand Linux VMs for teams running coding agents beside their Railway services; Platinum can stop compute billing and later resume the same process when memory restoration succeeds.

![Platinum saves a Python sandbox's memory on stop and restores the same process ID and application token on start](/blog/railway-sandboxes-alternatives/image-pause.svg)

The Platinum run below uses 1 vCPU and 512 MiB RAM: **$0.0378/hour for running compute**, calculated from [rates](/docs/billing) of $0.0324/vCPU-hour plus $0.0108/GiB-hour. Stopped disk costs `disk_gb × $0.000072/hour`, without CPU/RAM charges. Platinum meters running disk, template builds and egress separately.

## What Railway does well

Railway's [11 December update](https://blog.railway.com/p/sandboxes-for-everything) added Docker-image boot and lowered prices. Its [default image](https://docs.railway.com/sandboxes#how-it-works) includes Docker and coding-agent CLIs. Opt-in `PRIVATE` mode joins the [environment's private network](https://docs.railway.com/sandboxes#networking), reaching its databases without private-network egress charges.

[Durable exec](https://docs.railway.com/sandboxes#long-running-commands) lets an application disconnect and reattach to a running command; the [CLI](https://docs.railway.com/cli/sandbox) supports detached execution too.

[Railway's compute meter](https://docs.railway.com/sandboxes#pricing) charges $0.000926 per active vCPU-minute and $0.000463 per GB-minute in use. Waiting can reduce CPU usage; memory, including the operating system and filesystem cache, remains billable.

## Choose what survives the wait

| Option | Isolation / runs on | What survives | Best for |
|---|---|---|---|
| E2B | Firecracker microVM / hosted service | Default pause saves memory and filesystem; filesystem-only mode is available | Memory-preserving pause with optional retention |
| Daytona | v2: VMs; v0: default containers or VM classes | v2 persistent Linux without volumes: [pause/resume](https://www.daytona.com/docs/lifecycle#pause--resume) keeps memory, processes and disk; [stop/start](https://www.daytona.com/docs/lifecycle#stop--start) keeps disk, not memory or processes. v0 non-ephemeral container stop keeps files; ephemeral stop deletes | Workflows meeting the chosen class's persistence requirements |
| Platinum | Cloud Hypervisor microVM on KVM / Platinum | Stop/start can restore memory and processes; snapshots and forks copy disk only | Checking the actual memory-restore outcome |
| Railway Sandboxes | Linux VM / Railway environment | No memory-preserving pause; checkpoints and forks copy disk and boot fresh; idle destruction deletes the VM and files | Running commands, rather than paused processes |

Sources: [E2B isolation](https://docs.e2b.dev/security), [E2B persistence](https://docs.e2b.dev/sandbox/persistence), [Daytona v0 lifecycle](https://www.daytona.io/docs/en/sandbox-management/), [v2 VMs](https://www.daytona.com/docs/sandboxes) and [v2 lifecycle](https://www.daytona.com/docs/lifecycle), [Railway lifecycle](https://docs.railway.com/sandboxes), [Platinum isolation](/docs/compare/agent-sandboxes), [lifecycle](/docs/sandboxes-lifecycle) and [snapshots](/docs/snapshots), checked December 2026.

A running Railway `exec` command, even detached, defers idle teardown. A background process outside an active session does not. Hobby and Pro can disable idle destruction with `idleTimeoutMinutes: 0`; usage still bills. To [boot an external-registry Docker or OCI image](https://docs.railway.com/sandboxes#boot-from-a-container-image), use the SDK or API, not the CLI or dashboard.

## E2B: pause the existing workspace

[E2B pause](https://docs.e2b.dev/sandbox/persistence) keeps loaded variables and running processes by default. A paused sandbox remains until killed unless you set retention. If captured while the guest agent was unresponsive, it can require a disk-only reboot instead; persistence does not guarantee every memory image can resume.

## Daytona: choose the sandbox class

[Daytona v2](https://www.daytona.com/docs/sandboxes) runs VMs. [Linux `pause()`/`resume()`](https://www.daytona.com/docs/lifecycle#pause--resume) preserves memory, processes and disk on a persistent sandbox without attached volumes. [Linux `stop()`/`start()`](https://www.daytona.com/docs/lifecycle#stop--start) keeps disk but discards memory and processes; `start()` on a paused Linux VM also discards its saved memory.

In [v0](https://www.daytona.io/docs/en/sandbox-management/), containers are the default and cannot pause. Only non-ephemeral container stop retains files; ephemeral stop deletes the sandbox.

## Platinum: resume state from your image

[Build inline from a Docker image](/docs/templates#build-inline-at-sandbox-create), then use stop/start rather than a disk-only fork. This operator run against Platinum production on **15 December 2026** checks a token the application never wrote to a file.

Use a [funded organization](/docs/billing) and an [API key](/docs/api-keys) with `sandboxes:write` and `templates:write`. Install `platinum-sdk==0.8.0`, save the first block as `session.py`, and run the second from that directory. Substitute the token through local secret handling; never commit a live key.

```python
import http.server, json, os, secrets

# The agent's working state: a token made at start, never written to disk.
state = {"pid": os.getpid(), "token": secrets.token_hex(4)}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps(state).encode())
    def log_message(self, *args):
        pass

http.server.HTTPServer(("127.0.0.1", 8000), Handler).serve_forever()
```

```python
from platinum import Platinum, Template

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
SESSION = open("session.py").read()

# Boot straight from your Docker image (a pinned tag): Platinum builds it once, caches it, and boots the sandbox.
sbx = client.sandboxes.create(image=Template.from_image("python:3.13-slim"), name="demo-image-pause",
                              wait_for_running=True, wait_timeout_ms=600_000)
print("image:", sbx.sh("python3 --version").stdout.strip())

sbx.files.write("/root/session.py", SESSION.encode())
proc = sbx.process.start("python3 /root/session.py")
ask = "python3 -c \"import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000').read().decode())\""
sbx.sh("sleep 1")
print("before stop:", sbx.sh(ask).stdout.strip())

r = sbx.stop(wait_for_stopped=True)
print("stop: ", {k: r.get(k) for k in ("state", "memory_saved")})
r = sbx.start(wait_for_running=True)
print("start:", {k: r.get(k) for k in ("state", "restore")})

print("after start:", sbx.sh(ask).stdout.strip())
sbx.delete()
```

```text
image: Python 3.13.18
before stop: {"pid": 200, "token": "af0a3645"}
stop:  {'state': 'stopped', 'memory_saved': True}
start: {'state': 'running', 'restore': 'memory'}
after start: {"pid": 200, "token": "af0a3645"}
```

Continue only when the completed start reports `restore: "memory"`. On `restore: "disk_only"`, restart processes from files—even if stop reported `memory_saved: true`, because a later memory restore can fail.

## When to pick each

- **Railway:** choose access to private services in your Railway environment.
- **E2B:** keep an existing E2B integration without porting it solely for persistence.
- **Daytona:** choose enabled [wake on authenticated toolbox, SSH or private-preview requests](https://www.daytona.com/docs/lifecycle#wake-on-request) for a persistent v2 Linux sandbox without attached volumes.
- **Platinum:** choose booting your own image and resuming its same process after an explicit stop when memory restoration succeeds.

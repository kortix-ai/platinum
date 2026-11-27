---
title: "AgentCore Runtime alternative: stop with processes intact"
description: "AgentCore Runtime hosts agents with AWS controls; Platinum is an alternative for sandboxes that preserve memory and running processes across stop/start."
date: 2026-11-27
author: Platinum
tags: [agent-runtime, sandboxes]
cover: pause
---

AgentCore Runtime hosts agents with AWS controls; Platinum (platinum.dev) is an alternative for keeping processes through a sandbox stop. On memory-saving stops, Platinum resumes RAM and running processes rather than reconstructing them from files.

![Platinum can restore saved memory while AgentCore microVM preview storage restores configured files](/blog/agentcore-runtime-alternative/lifecycle.svg)

## What AgentCore Runtime does well

AWS's [next-generation Runtime update](https://aws.amazon.com/blogs/machine-learning/run-agents-securely-and-efficiently-with-the-next-generation-agentcore-runtime) keeps each microVM session hardware-isolated with Firecracker. The update adds reclamation of unused memory within sessions, relevant to agents waiting between turns.

- [IAM execution roles](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-permissions.html) integrate agents with AWS access policies.
- [HTTP, MCP, A2A and AG-UI](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html) provide agent-facing protocol choices.
- [Managed session storage, in preview](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-filesystem-configurations.html), restores workspace files after compute terminates. AWS also supports VPC-connected S3 Files and EFS mounts.

Choose AWS for those managed integrations. Platinum exposes a [sandbox lifecycle API](/docs/sandboxes), rather than AgentCore's managed agent-hosting surface.

## Compare saved state and billing

| Decision | AgentCore Runtime | Platinum |
|---|---|---|
| Isolation | Firecracker microVM sessions (comparison below: microVMs) | [Cloud Hypervisor microVMs on KVM](/docs/compare/agent-sandboxes) |
| Compute lifecycle | MicroVM lifecycle up to 8 hours; [configurable idle timeout](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-lifecycle-settings.html), 15 minutes by default | [No lifetime deadline](/docs/migrate-from-modal); explicit lifecycle timers |
| Stop/resume | MicroVM stop terminates compute; preview session storage restores the configured path to new compute, not RAM or processes; expires after 14 idle days or a runtime version update | [Stop can save RAM and processes](/docs/sandboxes#what-a-stop-saved); check `memory_saved` and `restore`, because disk-only exceptions exist |
| CPU and memory list rates | v2 microVM consumption: $0.1276/vCPU-hour, $0.0169/GB-hour | [$0.0324/vCPU-hour, $0.0108/GiB-hour RAM; stopped disk $0.000072/GB-hour](/docs/billing) |
| What is billed | v2 microVM consumption meters actual CPU and memory; 128 MB memory minimum | See the idle-billing explanation below |

Sources: AWS [sessions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html), [storage](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-filesystem-configurations.html), [pricing](https://aws.amazon.com/bedrock/agentcore/pricing/) and linked Platinum docs; checked November 2026.

For idle agents, AgentCore v2 microVM consumption scales CPU to zero during I/O wait and reclaims unused memory after 120 seconds. Memory the application retains remains billable. Platinum bills reserved vCPU and RAM while running, even during I/O wait; stop it to pay only for disk. Hourly rates alone do not determine the cheaper workload. Storage and other service charges are separate; GB and GiB retain each vendor's units.

## Resume the same process after 16 minutes

An operator ran this against Platinum production on 27 November 2026 using platinum-sdk 0.8.0, 1 vCPU and 512 MB RAM. Code and output are reproduced verbatim except the credential-loading line, replaced by a token placeholder. The original comments describe that credential-loading version; the handler covers SIGTERM, not every kill.

```python
# Production run for the AgentCore Runtime alternative post: a process and its RAM survive a stop that lasts past
# AgentCore's 15-minute idle timeout. Reads the key from the pt CLI credentials file; never prints it.
import pathlib, re, signal, sys, time
from platinum import Platinum

signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))  # so a kill still runs the finally: delete

tok = "pt_live_…"
client = Platinum(token=tok, api_url="https://api.platinum.dev")
t0 = time.time()
sbx = client.sandboxes.create(name="geo-proof-agentcore", cpu=1, ram_mb=512, wait_for_running=True)
print(f"created and running in {time.time() - t0:.1f} s", flush=True)
try:
    proc = sbx.process.start("i=0; while true; do i=$((i+1)); echo $i > /tmp/n; sleep 1; done")
    time.sleep(5)
    print("counter before stop:", sbx.sh("cat /tmp/n").stdout.strip(), "| pid", proc.pid, flush=True)
    r = sbx.stop(wait_for_stopped=True)
    print("stop:", {k: r.get(k) for k in ("state", "memory_saved")}, flush=True)
    t1 = time.time()
    time.sleep(16 * 60)
    r = sbx.start(wait_for_running=True)
    print(f"start after {(time.time() - t1) / 60:.0f} min stopped:", {k: r.get(k) for k in ("state", "restore")}, flush=True)
    print("same pid alive:", sbx.sh(f"kill -0 {proc.pid} && echo yes || echo no").stdout.strip(), flush=True)
    time.sleep(3)
    print("counter after start:", sbx.sh("cat /tmp/n").stdout.strip(), flush=True)
finally:
    sbx.delete()
    print("deleted", flush=True)
```


```text
created and running in 0.8 s
counter before stop: 6 | pid 201
stop: {'state': 'stopped', 'memory_saved': True}
start after 16 min stopped: {'state': 'running', 'restore': 'memory'}
same pid alive: yes
counter after start: 9
deleted
```

The run tests a deliberate Platinum stop, not AWS idle termination. For human approval, stop the sandbox and receive the decision in your application outside it. On start, check `restore` before continuing; rebuild the process if it reports `disk_only`.

## When to pick each

- Choose **AgentCore Runtime** for AWS IAM and VPC integration, managed agent protocols and consumption billing during model or tool waits. Use its session storage when files are the state you need to retain.
- Choose **Platinum** when your application needs explicit sandbox control and the same running processes after a stop. Use managed processes, inspect the saved-state fields and handle disk-only restarts.

---
title: "NVIDIA OpenShell alternatives: E2B, Docker, Substrate, Platinum"
description: "NVIDIA OpenShell alternatives include Agent Substrate, Docker Sandboxes, E2B, and Platinum, with choices for hosted APIs or infrastructure you operate."
date: 2026-11-20
author: Platinum team
tags: [agents, sandboxes, security]
---

NVIDIA OpenShell alternatives include Agent Substrate for Kubernetes you operate, Docker Sandboxes for local or cloud coding agents, and E2B or Platinum (platinum.dev) for a hosted sandbox API. Choose E2B to clone memory and files into new sandboxes, Platinum for disk-only forks and restarting the same sandbox from saved memory, or OpenShell for per-binary policy on your infrastructure.

Platinum runs Cloud Hypervisor microVMs; its [published compute price](https://www.platinum.dev/pricing) for 2 vCPU and 4 GiB RAM is $0.108/hour, plus disk and egress.

![For OpenShell's Docker runtime, outbound requests go from a network-isolated workload to a separate supervisor container; Platinum sends hostname-filtered HTTP(S) requests through a host egress proxy.](/blog/nvidia-openshell-alternatives/where-policy-runs.svg "Container-supervisor and host-proxy egress paths.")

## What NVIDIA OpenShell is

[OpenShell](https://github.com/NVIDIA/OpenShell) is an Apache-2.0 agent runtime with policy enforcement outside the workload. Development has moved to [ai-openshell/openshell](https://github.com/ai-openshell/openshell); the latest release is [v0.1.13, published 16 December 2026](https://github.com/ai-openshell/openshell/releases/tag/v0.1.13).

Its [network policy](https://github.com/ai-openshell/openshell/blob/main/docs/how-it-works/policies/network-rules.mdx) denies connections no rule allows. Inspected endpoints default to audit: request-rule violations are logged, not blocked, until set to `enforce`. 

The [prover](https://github.com/ai-openshell/openshell/blob/main/docs/how-it-works/policies/prover.mdx) checks advisor-proposed rules for added risk and can compare a policy against a defined boundary, within its modeled features. To allow API reads but not writes, configure request rules in `enforce` mode.

[Providers](https://github.com/ai-openshell/openshell/blob/main/docs/how-it-works/providers/overview.mdx) supply placeholders resolved only for approved endpoints. [Drivers](https://github.com/ai-openshell/openshell/blob/main/docs/how-it-works/sandboxes/runtimes.mdx) include Docker, Podman, Kubernetes, and microVMs on Linux/macOS infrastructure you operate; native Windows MXC is [not production-qualified](https://github.com/ai-openshell/openshell/blob/windows/WINDOWS.md). 

The [built-in runtime](https://github.com/ai-openshell/openshell/blob/main/crates/openshell-sandbox-backend/README.md) does not implement optional suspend/resume RPCs.

## Side by side

| Option | Isolation | Runs on | Best for |
|---|---|---|---|
| Agent Substrate | gVisor or Cloud Hypervisor microVM | Your Kubernetes cluster | Many mostly idle agents in your own network |
| Docker Sandboxes | MicroVM | Your computer or Docker-managed cloud | Coding agents with local and cloud workflows |
| E2B | Firecracker microVM | Hosted or self-hosted | Spawning sandboxes from filesystem-and-memory snapshots |
| Platinum | Cloud Hypervisor microVM | Hosted API or self-hosted KVM hosts | Per-user sandboxes with host-enforced egress rules |
| NVIDIA OpenShell | Container or microVM; Windows MXC not production-qualified | Your infrastructure | Per-binary policy and credential mediation |

Sources: each project's own documentation and release pages linked here, checked December 2026.

## Platinum: microVMs with an egress allowlist

Each sandbox has its own kernel. [Outbound traffic](/docs/egress) is open by default; an allowlist plus default deny is one way to restrict it. [Secrets](/docs/secrets) support header injection, where the sandbox holds nothing, and placeholder mode for SDKs that read credentials from environment variables. [Self-hosting](/docs/self-hosting) runs the platform on your own KVM hosts.

This Platinum egress check ran on production on 20 November 2026:

```python
from platinum import Platinum

PROBE = """python3 -c '
import urllib.request
for url in ["https://api.github.com/zen", "https://example.com/"]:
    try:
        print(url, urllib.request.urlopen(url, timeout=5).status)
    except Exception as e:
        print(url, "blocked:", type(e).__name__)
'"""

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
sbx = client.sandboxes.create(
    cpu=1, ram_mb=512, wait_for_running=True,
    network={"allow_out": ["api.github.com"], "deny_out": ["0.0.0.0/0"]},
)
print(sbx.sh(PROBE).stdout.strip())
print(sbx.stop(wait_for_stopped=True)["memory_saved"])
sbx.start(wait_for_running=True)
print(sbx.sh(PROBE).stdout.strip())
sbx.delete()
```

```text
https://api.github.com/zen 200
https://example.com/ blocked: URLError
True
https://api.github.com/zen 200
https://example.com/ blocked: URLError
```

The allowlist held before and after this stop/start. Check [`memory_saved`](/docs/sandboxes-lifecycle#check-what-a-stop-kept): only `true` confirms memory was saved; otherwise the next start can cold-boot from disk.

## Agent Substrate: Kubernetes you operate

[Agent Substrate](https://github.com/agent-substrate/substrate) snapshots idle agents out of memory and restores them on a pool of workers. Its egress gateway restricts outbound traffic and injects credentials outside the sandbox.

For **OpenShell vs gVisor**, choose OpenShell for per-binary agent policy and credential mediation. Choose [gVisor](https://gvisor.dev/docs/) for container isolation when your stack handles agent policy separately. Substrate packages gVisor into a Kubernetes agent runtime; it also supports Cloud Hypervisor microVMs.

## Docker Sandboxes: local and cloud coding agents

[Docker's CLI](https://docs.docker.com/sandboxes-cli/) and local compute are free, including commercial use. Its local and cloud environments have separate credentials and policies. CLI-created pay-as-you-go sandboxes default to a one-hour deadline; the included `sbx +` sandbox has none by default. [`--ttl none`](https://docs.docker.com/sandboxes-cli/cloud/lifetimes/) removes the deadline, subject to account availability; maintenance restarts still apply.

## E2B: hosted Firecracker with memory snapshots

[E2B snapshots](https://docs.e2b.dev/sandbox/snapshots) spawn new sandboxes with the captured filesystem and memory; the original briefly pauses, drops active connections, then resumes. Platinum [snapshots and forks](/docs/snapshots) copy disk only, so new processes start fresh. [Session limits](https://e2b.dev/pricing) are one hour on Hobby and 24 hours on Pro; Enterprise offers multi-day and persistent sessions.

## Which one fits

Test the operation your agent must survive. If it needs a read-only API connection, compare the policy's connection and request enforcement separately. If it branches work, check whether a clone inherits RAM or starts fresh from disk. If it waits between jobs, verify what a stop actually saved before relying on resumed processes.

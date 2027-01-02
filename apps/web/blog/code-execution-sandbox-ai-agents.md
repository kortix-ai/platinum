---
title: "Code execution sandbox: compare providers for AI agents"
description: "Choose a code execution sandbox for AI agents by isolation, retained state and network access, with five providers compared and a Node.js example."
date: 2026-11-18
author: Platinum team
tags: [sandboxes, agents, isolation]
---

Choose a code execution sandbox by its isolation boundary, the state your agent must retain, and the files, credentials and network destinations its code can reach. It runs AI-generated code outside your application process; a timeout alone does not restrict network access.

## Compare code execution sandbox providers

| Provider | Documented runtime | Pick it when |
| --- | --- | --- |
| [E2B](https://e2b.dev/docs) | [Firecracker microVM](https://e2b.dev/resources/best-code-execution-sandboxes-for-ai-agents); pause saves [memory and files](https://docs.e2b.dev/sandbox/persistence) by default | You need variables kept between calls and charts returned by a code-interpreter SDK |
| [Modal](https://modal.com/docs/guide/sandbox-security-and-isolation) | gVisor or a KVM microVM; [Windows Server support](https://modal.com/docs/guide/sandbox-windows) in beta | You already use Modal [Images and Volumes](https://modal.com/docs/guide/sandboxes) |
| [Daytona](https://www.daytona.io/docs/en/sandboxes/) | Linux containers by default; Linux and Windows VMs also available | You need its VM pause/resume and fork workflow |
| [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) | Firecracker microVM | You want Vercel OIDC authentication and Drives for reusable files |
| [Platinum](/docs/sandboxes-lifecycle) | MicroVM; stop can preserve memory, processes and disk | Your production agent must distinguish memory restore from a disk-only restart |

Platinum (platinum.dev) [quickstart](/docs/quickstart) documents sub-second startup and a default `pt-base` size of 1 vCPU, 512 MB RAM and 2 GB disk. [Rates](/docs/billing) are $0.0324/vCPU-hour and $0.0108/GiB-hour of RAM, plus disk and egress. Stopped sandboxes bill disk only.

For production, require a timeout, scoped credentials, network restrictions and verified cleanup regardless of provider. Select the runtime explicitly when several are offered.

## Keep the agent and the executor apart

Your service holds the model keys and decides what runs. The sandbox gets the code, a time limit and resource caps. Execution returns the exit code, stdout and stderr. Retrieve generated files through the [filesystem API](/docs/filesystem). Treat both as untrusted input.

Answer four questions before running anything:

| Question | Decide |
| --- | --- |
| Authority | Which files, hosts and credentials can the code reach? |
| Resources | How much CPU, memory, disk, time and output per call? |
| State | Does the next call reuse this sandbox, restore files, or start empty? |
| Ownership | Which user owns the sandbox, and who may reconnect to it? |

Bind each sandbox to the authenticated task in your own service. Never let the model choose a sandbox ID.

## Choose the isolation boundary

![Three isolation boundaries: containers share the host kernel, gVisor intercepts system calls, and microVMs run a separate guest kernel behind hardware virtualization.](/blog/code-execution-sandbox-ai-agents/isolation.svg "The boundary decides what a kernel bug in agent-written code can reach.")

| Approach | Boundary | Test for |
| --- | --- | --- |
| Linux container | Namespaces and cgroups on the shared host kernel | Kernel exposure. Never mount the Docker socket. |
| gVisor | A user-space kernel answers the code's system calls | Compatibility and syscall-heavy workloads |
| MicroVM | A separate guest kernel behind hardware virtualization | Guest images and VM lifecycle |

None of them replaces credential scoping or network policy. See [Docker security](https://docs.docker.com/engine/security/), [gVisor](https://gvisor.dev/docs/) and [Firecracker](https://firecracker-microvm.github.io/).

## Know what survives

"Persistent" is not a specification. On Platinum:

| Operation | What survives |
| --- | --- |
| Stop, then start with memory restored | Memory, processes and disk |
| Stop, then start disk-only | Files only |
| [Fork or clone](/docs/snapshots) | The disk, in a new sandbox that boots fresh |

Check `memory_saved` on a waited stop and `restore` on a start that reaches `running` ([lifecycle reference](/docs/sandboxes-lifecycle)). Continue saved processes only with `restore: "memory"`; reinitialize them on `"disk_only"`, even if stop reported success. A fork cannot undo an external API call. Python variables are a separate layer: see [code interpreter state](/blog/code-interpreter-state). To pass files between sandboxes, compare [shared volumes](/blog/shared-volume-agent-sandboxes).

## Run agent code with the SDK

Use [Node 18+](/docs/sdk/typescript), prepaid credits and a server-side `PT_TOKEN` with [`sandboxes:write`](/docs/api-keys). This fixed-input smoke test creates billable compute with open outbound access. Set an [egress policy](/docs/egress) before substituting untrusted generated code.

```bash
npm install @platinum-dev/sdk
```

Save as `run-agent-code.mjs`:

```js
import { Platinum } from "@platinum-dev/sdk";

if (!process.env.PT_TOKEN) throw new Error("Set PT_TOKEN server-side");
const client = new Platinum({
  url: "https://api.platinum.dev",
  token: process.env.PT_TOKEN,
});

const agentWrittenCode = "print(sum([17, 23, 41]))";
const sbx = await client.sandboxes.create(
  { template: "pt-base", auto_stop_minutes: 5 },
  { waitForRunning: true },
);
try {
  const result = await sbx.runCode(agentWrittenCode, {
    lang: "python",
    timeoutMs: 10_000,
  });
  result.check();
  process.stdout.write(result.stdout);
} finally {
  await sbx.delete();
}
```

`node run-agent-code.mjs` should print `81`. The `finally` attempts deletion after execution; a failed create wait happens before it. Auto-stop leaves billable disk.

For production, create without waiting, persist the returned sandbox ID, then wait for `running`. Set [`ttl_seconds` at creation](/docs/sandboxes-auto-stop#delete-a-sandbox-after-a-fixed-time), reconcile IDs against sandbox state, and retry failed deletions.

## Test failure paths before rollout

- **Timeout:** the caller gets an error rather than hanging.
- **Out-of-memory:** record failure without retrying the same oversized job indefinitely.
- **Disk-only restart:** files remain; your app recreates processes.
- **Failed cleanup:** the retained ID stays in your cleanup queue until deletion is confirmed.

Sources checked December 2026: provider documentation linked in the table; Platinum [commands and code](/docs/exec), lifecycle, billing and setup references linked above; isolation references beside the diagram.

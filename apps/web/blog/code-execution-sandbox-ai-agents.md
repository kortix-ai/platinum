---
title: "Code execution sandbox for AI agents: a developer guide"
description: "Choose a code execution sandbox for AI agents by its isolation boundary, memory and disk persistence, and execution API, with a runnable SDK example."
date: 2026-11-18
author: Platinum team
tags: [sandboxes, agents, isolation]
---

A code execution sandbox for AI agents runs model-written programs in an isolated runtime; choose one by its isolation boundary, persistence semantics and permitted authority, not startup speed alone. It should not give generated code the permissions of the agent's host application.

An agent that calculates a total needs a different environment from one that installs packages, starts a web server and waits for a person to review its changes. Both need a place to run code. Only the second necessarily needs a workspace that lasts between tool calls.

## Separate the agent from the executor

Keep the model client and orchestration credentials in your trusted service. Send the generated program to an executor with a bounded lifetime and explicit resources. Return its exit status, stdout, stderr and selected artifacts to the agent. Treat those results as untrusted input too: a successful command does not make its output authoritative.

A useful tool contract answers four questions before accepting code:

| Contract | Decision to make |
|---|---|
| Authority | Which files, network destinations and credentials can the code use? |
| Resources | How much CPU, memory, disk, wall time and output can one turn consume? |
| State | Does the next turn reuse this runtime, restore files or start empty? |
| Ownership | Which user or task owns the sandbox, and who may reconnect? |

Do not let a model select an arbitrary sandbox identifier and assume the SDK enforces your application's tenant permissions. Your service must bind a sandbox to the authenticated task. Separate unrelated users' workspaces, and validate artifact paths before exporting files into your application.

## Choose an isolation boundary

Containers, gVisor and microVMs isolate code at different layers. None removes the need for credential scoping or network policy.

![Three stacks: in a container, agent code calls the shared host kernel directly; gVisor's user-space kernel intercepts the calls so fewer reach the host; a microVM runs its own guest kernel behind a KVM boundary and reaches the host only through the VMM.](/blog/code-execution-sandbox-ai-agents/isolation.svg "The boundary decides what a kernel bug in agent-written code can reach.")

| Approach | Boundary | Trade-off to test with your workload |
|---|---|---|
| Native Linux container | Namespaces isolate views of resources; cgroups account for and limit resources. Applications still use the host kernel. | Convenient for existing container workflows, but kernel exposure and privileged configuration need careful review. |
| gVisor | A per-sandbox application kernel handles application system calls instead of exposing the host's full syscall interface directly. | Fits container tooling; syscall compatibility and syscall-heavy workloads need testing. |
| MicroVM | A guest kernel runs behind a hardware-virtualization boundary managed by a virtual machine monitor. | Suits a threat model requiring a separate guest kernel; brings guest-image and VM lifecycle responsibilities. |

[Docker Engine's security documentation](https://docs.docker.com/engine/security/) explains namespaces, control groups, daemon privileges and kernel capabilities (checked November 2026). This row describes ordinary Linux containers, not every product with “Docker” in its name. Do not mount a host's Docker socket into an untrusted execution environment.

[gVisor's architecture documentation](https://gvisor.dev/docs/) describes its userspace application kernel and OCI runtime, `runsc` (checked November 2026). It explicitly identifies reduced application compatibility and higher per-system-call overhead as trade-offs. Test the actual package manager, compiler and filesystem workload you need, not just a trivial arithmetic program.

[Firecracker's project documentation](https://firecracker-microvm.github.io/) describes a VMM that uses Linux KVM to create microVMs and a jailer as another isolation layer (checked November 2026). Firecracker is a mechanism, not a complete hosted agent platform. If you operate a VMM yourself, you still own scheduling, image maintenance, authentication, networking and cleanup.

Platinum's [sandbox documentation](https://www.platinum.dev/docs/sandboxes) describes each sandbox as an isolated microVM. That boundary is one input to the choice, not a reason to rank it above every other executor. Start with your threat model, then check the execution and persistence contracts.

## Distinguish memory continuity from disk persistence

“Persistent” is not a sufficient specification. A directory surviving does not mean a Python interpreter's variables, a background process or an in-memory cache survive.

| Platinum operation | What survives | What the agent must do |
|---|---|---|
| Stop, then start with memory restored | Memory, running processes and disk | Reconnect to its tools; verify external services are still reachable. |
| Stop, then start with disk-only restoration | Files, but not the old processes or their memory | Restart services and reload state from files. |
| Take a snapshot | A point-in-time copy of the root disk; no new sandbox boots | Use it later for rollback or a new sandbox. |
| Clone or fork | Root disk state in a new sandbox that boots fresh | Start processes in the copy and reconstruct in-memory state. |
| Volume persistence | A separate storage history, outside sandbox snapshots | Manage the volume's commits and mounts separately. |

Platinum's [stop/start contract](https://www.platinum.dev/docs/sandboxes#what-a-stop-saved) reports `memory_saved` on stop and `restore` on start. A stop can succeed without saving RAM. Documented causes include an unresponsive guest, a filesystem that cannot freeze, processes stuck on I/O, low host disk space, and a sandbox booting from a volume. Check the response rather than interpreting “stopped” as proof of a memory checkpoint.

The [snapshot and fork contract](https://www.platinum.dev/docs/snapshots) is different: a fork takes a snapshot and creates a running copy while the parent keeps running. The copy cold-boots from disk. It does not inherit the parent's memory or processes. Sandbox snapshots exclude mounted volumes; cloning or forking with volumes mounted is refused until they are detached.

For an agent exploring two fixes, write the baseline to disk before forking. Start the test runner separately in each child. A notebook variable that was never serialized is not part of that baseline. A fork also does not undo an email, database write or API request already sent outside the sandbox; give speculative branches read-only or narrowly scoped external authority.

For an agent waiting on approval, memory-preserving stop can avoid rebuilding an interpreter session. Still checkpoint important work to durable storage. A restored local process does not guarantee a remote socket, expired token or external lock remains valid. Memory continuity is not a substitute for application recovery logic.

## Run a generated program through the public SDK

Platinum's [TypeScript SDK](https://www.platinum.dev/docs/sdk/typescript) exposes sandbox creation, `runCode`, exit checking and deletion. The example below adapts those documented calls into a single disposable execution. It represents the executor side of an agent tool: `agentWrittenCode` is the string your agent would supply, not a call to a model.

Use Node 18 or later. Create an API key using the [quickstart](https://www.platinum.dev/docs/quickstart), set `PT_TOKEN` in your server environment, and fund the organization as described in [billing](https://www.platinum.dev/docs/billing). Keep that token outside the generated program. This example creates billable compute; do not run it with an unlimited production task budget.

```bash
npm install @platinum-dev/sdk
```

Save this as `run-agent-code.mjs`:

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

Run it with `node run-agent-code.mjs`. Expected stdout from this arithmetic program is `81` followed by a newline. This is expected output, not a report of a live authenticated sandbox test.

The `finally` block attempts deletion even when execution fails. The idle stop timer is a backstop, not deletion: a stopped sandbox retains disk. In a service, record the sandbox ID and reconcile failed cleanup independently. Cap the organization's spend and choose explicit resource limits for your workload. The short execution timeout is not an outbound-network restriction; configure network policy separately before accepting arbitrary generated code.

## Match the platform to the workload

Pick a native container workflow when you control the code and already operate the necessary hardening. Pick gVisor when its additional syscall boundary fits your threat model and your dependencies pass compatibility testing. Pick a microVM runtime when a guest-kernel boundary is a requirement. These are architectural choices, not a universal security ranking.

For a hosted alternative, [Modal's sandbox guide](https://modal.com/docs/guide/sandbox) documents untrusted-code execution, named images and volumes, plus resource configuration (checked November 2026). Choose Modal when your application already uses its named images and volumes: reusing those documented abstractions can avoid maintaining a separate workspace setup for agent execution. This is an integration advantage for an existing Modal application, not a claim that other platforms lack images or volumes. Evaluate its lifecycle against your own continuation needs rather than assuming identical persistence semantics.

Use Platinum when its documented microVM execution and stop/start semantics match your task. For a provider-by-provider decision, read the [E2B alternative comparison](https://www.platinum.dev/docs/compare/e2b-alternative) and [Daytona alternative comparison](https://www.platinum.dev/docs/compare/daytona-alternative). Verify the current limits and lifecycle of the specific product you will deploy.

Before rollout, test a timeout, an out-of-memory failure, a disk-only restart and a failed cleanup. Confirm that unrelated users cannot reconnect to one another's workspaces. Those checks exercise the contract your agent depends on more directly than a startup leaderboard does.

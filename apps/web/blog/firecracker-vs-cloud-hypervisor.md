---
title: "Firecracker vs Cloud Hypervisor for agent sandboxes"
description: "Compare Firecracker vs Cloud Hypervisor for agent sandboxes: device models, memory snapshots, live resizing, and the provider APIs that expose them."
date: "2026-11-18"
author: "Platinum team"
tags: [microvm, infrastructure, agents]
image: /blog/firecracker-vs-cloud-hypervisor/firecracker-vs-cloud-hypervisor.svg
imageAlt: "Firecracker (minimal devices, a balloon within boot RAM, memory snapshots) and Cloud Hypervisor (CPU, memory and PCI hotplug, virtio-mem, snapshot and restore) both power a provider API, which decides whether stop keeps RAM, fork copies RAM and resize is live."
---

Firecracker vs Cloud Hypervisor is a choice between a deliberately minimal microVM monitor for container and function workloads and a cloud VM monitor with CPU, memory, and PCI hotplug. Both support memory snapshots. For agent sandboxes, choose by the provider's persistence and resize API, not by assuming that the monitor's features automatically reach your application.

[Firecracker's project overview](https://github.com/firecracker-microvm/firecracker) and [Cloud Hypervisor's project overview](https://github.com/cloud-hypervisor/cloud-hypervisor) describe those scopes (checked November 2026). Platinum uses Cloud Hypervisor; E2B and Vercel Sandbox use Firecracker. That identifies the machinery, not a latency ranking or a guarantee that a stopped process resumes.

![Firecracker (minimal devices, a balloon within boot RAM, memory snapshots) and Cloud Hypervisor (CPU, memory and PCI hotplug, virtio-mem, snapshot and restore) both power a provider API, which decides whether stop keeps RAM, fork copies RAM and resize is live.](/blog/firecracker-vs-cloud-hypervisor/firecracker-vs-cloud-hypervisor.svg)

## Separate the monitor from the sandbox service

A virtual machine monitor (VMM) creates virtual CPUs, presents devices to the guest, and manages guest execution. It is not the complete sandbox service. Image distribution, placement, network policy, credentials, storage, and the agent-facing SDK sit around it.

| Layer | Developer decision |
|---|---|
| VMM | Which guest devices, snapshot mechanisms, and resource changes can the infrastructure support? |
| Host and control plane | How are tenants isolated, resources admitted, disks copied, and failures recovered? |
| Sandbox API | Does stop preserve RAM? Does fork copy memory or just disk? Can a running session grow? |
| Application | Can the agent reconnect external services, recover from cold boot, and checkpoint work? |

This separation prevents a common mistake: buying a provider because its VMM supports a feature that its public API does not promise.

## Trace the two designs

Firecracker was developed at AWS for services such as Lambda and Fargate. Its design intentionally excludes unnecessary devices and guest-facing functions to reduce footprint and attack surface. Its [design document](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md) describes one microVM per process, KVM vCPU threads, and virtio network, block, and vsock devices (checked November 2026).

Cloud Hypervisor began at Intel and is now a Linux Foundation project. Its focus is modern cloud workloads with minimal legacy emulation, rather than emulating a general-purpose historical PC. The project's [initial release README](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v0.1.0/README.md) places the original repository under Intel; its [current project site](https://www.cloudhypervisor.org/) describes Linux Foundation governance (checked November 2026). Its [README](https://github.com/cloud-hypervisor/cloud-hypervisor) lists KVM and Microsoft Hypervisor support, modern paravirtualized devices, hotplug, and machine-to-machine migration (checked November 2026).

| Mechanism | Firecracker | Cloud Hypervisor |
|---|---|---|
| Design emphasis | Minimal machinery for multi-tenant container and function workloads | Modern cloud VMs with a broader resource and device lifecycle |
| Device surface | Deliberately restricted; virtio block, net, and vsock are core components | Virtio devices plus PCI hotplug and device passthrough options |
| Saved execution | Guest RAM and virtual hardware state snapshots | VM snapshot and restore |
| Memory adjustment | Ballooning reclaims or returns memory within the boot allocation | ACPI memory hotplug or virtio-mem, with reserved headroom |
| Running CPU changes | Do not infer a hotplug contract from initial vCPU configuration | Documented CPU hotplug on x86, with boot/max configuration |

Sources for the table: [Firecracker design](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md), [ballooning](https://github.com/firecracker-microvm/firecracker/blob/main/docs/ballooning.md), [snapshot support](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), [Cloud Hypervisor hotplug](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/hotplug.md), and [snapshot/restore](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/snapshot_restore.md), checked November 2026.

More devices are not automatically better. They provide options an operator must configure, constrain, and maintain. Conversely, a small device model does not make host configuration irrelevant. Firecracker's design explicitly calls for defense in depth through seccomp and a jailer, and places network filtering outside the VMM.

## Distinguish memory snapshots from disk copies

Both monitors can preserve execution state. Firecracker saves guest memory and virtual hardware state; disk files are managed separately by the operator. Its snapshot documentation describes private mappings of the memory file, allowing pages to load on demand and writes to become private copies. It also warns that network connections need not survive restoration and that open vsock connections close ([snapshot support](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), checked November 2026).

Cloud Hypervisor also documents pausing, snapshotting, and restoring a VM. Those operations require coordinated storage and compatible configuration, not merely copying a root disk ([snapshot/restore guide](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/snapshot_restore.md), checked November 2026).

For an agent, distinguish three contracts:

| Operation | State to verify | Failure to design around |
|---|---|---|
| Stop and resume with memory | Heap, process execution, and disk return | External sockets and credentials may need reconnection or renewal |
| Disk snapshot and fresh boot | Files return; processes start anew | An in-memory plan or running compiler does not carry over |
| Fork | Explicitly documented disk-only or memory-plus-disk behavior | A filesystem branch is not necessarily a process branch |

Platinum makes this distinction explicit. Its [sandboxes documentation](https://www.platinum.dev/docs/sandboxes#stop-and-start) says stop saves memory and running processes where possible. Check `memory_saved` on stop and `restore` on start. A nonresponsive guest, filesystem freeze failure, insufficient host disk, or a volume-backed root can produce a disk-only stop. A resumed process is therefore a reported outcome, not an unconditional promise.

Platinum's [snapshots, clones, and forks](https://www.platinum.dev/docs/snapshots) preserve disk only and boot fresh. Cloud Hypervisor's ability to snapshot RAM does not change that API contract.

## Treat ballooning and hotplug as different tools

Firecracker's balloon driver asks the guest to allocate pages that the host can reclaim. Deflating returns pages to the guest. This changes usable memory within the VM's boot allocation; it is not a promise to add RAM beyond that allocation. The project warns that a compromised guest driver can defeat balloon-based expectations, so operators must be prepared for the VM to use all memory assigned at boot ([ballooning documentation](https://github.com/firecracker-microvm/firecracker/blob/main/docs/ballooning.md), checked November 2026).

Cloud Hypervisor can reserve guest address space for later memory additions. With ACPI hotplug, adding memory live does not imply that shrinking it applies live. With virtio-mem, both addition and removal are supported, but removal can be partial when the guest cannot free enough memory. CPU hotplug likewise requires a configured maximum and guest cooperation to online added CPUs ([hotplug guide](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/hotplug.md) and [memory configuration](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/memory.md), checked November 2026).

For a developer, the useful test is not whether a resize request succeeds. It is whether the running guest sees the requested resources without losing its processes.

Platinum documents [live CPU and memory resize](https://www.platinum.dev/docs/sandboxes#live-cpu-and-memory-resize) on supported hosts within the headroom configured at boot. Shrink can return `partial: true`. Unsupported changes return `409 sandbox_not_resizable`; a stopped resize cold-boots and loses in-memory state. A `202` pending response is not proof that resources have changed. Read the resulting size before launching a larger job.

## Read provider contracts independently

| Provider | Published monitor | What the public pages establish |
|---|---|---|
| E2B | Firecracker | The homepage identifies Firecracker; lifecycle documentation supports pause/resume with full-state preservation |
| Vercel Sandbox | Firecracker | Sandbox documentation identifies isolated Firecracker microVMs and describes persistent sandboxes with auto-save on stop |
| Platinum | Cloud Hypervisor | Each sandbox has its own kernel on bare metal; stop reports memory preservation; snapshots and forks are disk-only |

Sources: [E2B homepage](https://e2b.dev/) and [sandbox lifecycle](https://e2b.dev/docs/sandbox), [Vercel Sandbox documentation](https://vercel.com/docs/sandbox), checked November 2026; [Platinum public overview](https://www.platinum.dev/llms.txt), [sandboxes](https://www.platinum.dev/docs/sandboxes), and [snapshots](https://www.platinum.dev/docs/snapshots).

The Vercel documentation illustrates why monitor-based assumptions age badly: its current page describes persistent sandboxes. Do not infer “disk-only” or “no persistence” merely from Firecracker, nor transfer E2B's lifecycle guarantees to another Firecracker service.

## Compare boot paths, not isolated boot claims

Neither monitor name determines how long your agent waits for its first useful command. A create request can involve placement, image retrieval, guest initialization, readiness checks, and a client network round trip. A restore can avoid initialization while leaving work for later page faults or reconnects.

Specify the endpoint of any latency comparison: VMM entry, guest userspace, API readiness, or the first completed command. Also distinguish a new boot from a warmed template or a memory restore. Those are different paths, even when a provider exposes them through one create call.

No provider benchmark or speed ranking is presented here. Platinum describes [sub-second starts](https://www.platinum.dev/); consult its [status page](https://www.platinum.dev/status) for published measurements rather than treating a monitor's boot claim as end-to-end application latency.

## When to pick Firecracker

Pick Firecracker when building a function-style execution service whose guest requirements fit its deliberately restricted device model. Its documented jailer, seccomp model, and memory snapshot machinery give an infrastructure team a focused starting point. If your resource shapes are known before boot, Cloud Hypervisor's hotplug options may add little value. These recommendations follow the [Firecracker design](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md) and [snapshot model](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md), checked November 2026.

Choosing a managed sandbox is a separate decision. E2B's documented full-state pause/resume can meet an agent's persistence requirement without changing monitors. Vercel's integration may fit an application already using its platform. Evaluate their APIs and operational fit rather than replacing them solely to obtain a different VMM.

## Pick Cloud Hypervisor for an exposed resource lifecycle

Cloud Hypervisor is a stronger fit when you operate cloud VMs that need its documented CPU, memory, or PCI hotplug mechanisms. For an agent developer buying a service, those capabilities matter only when the service exposes them with clear limits and recovery behavior.

Platinum is worth evaluating when you need a persistent microVM with reported memory-aware stop/start and supported live resource changes. It is not a memory-preserving fork service. Use the [sandbox lifecycle](https://www.platinum.dev/docs/sandboxes) and [snapshot semantics](https://www.platinum.dev/docs/snapshots) as acceptance criteria.

For the broader provider decision, read the [E2B alternatives](https://www.platinum.dev/docs/compare/e2b-alternative) and [Daytona alternative](https://www.platinum.dev/docs/compare/daytona-alternative). Keep the same questions across candidates: what survives stop, what survives fork, what changes live, and what happens when recovery falls back to a fresh boot.

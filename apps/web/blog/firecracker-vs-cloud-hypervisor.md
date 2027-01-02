---
title: "Firecracker vs Cloud Hypervisor: snapshots, GPUs, hotplug"
description: "Firecracker v1.19 vs Cloud Hypervisor v55 in one table: boot, devices, snapshots, memory overcommit, live resize and GPU passthrough, each row linked to its source."
date: "2026-11-18"
author: "Platinum team"
tags: [microvm, infrastructure, agents]
---

Choose **Firecracker** for a focused function runner; choose **Cloud Hypervisor** for cloud VMs needing firmware boot, x86 CPU hotplug, or broader device integration. For agent sandboxes, neither universally wins: both support RAM snapshots on KVM, and Firecracker now includes virtio-mem and developer-preview GPU passthrough.

| Capability | Firecracker v1.19.0, KVM backend | Cloud Hypervisor v55.0 |
| --- | --- | --- |
| Boot model | [Direct Linux kernel boot](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/getting-started.md), with a supplied root filesystem | [Direct kernel or firmware boot](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/README.md#booting-linux), including UEFI |
| Device model | [Virtio block, network, vsock, and vhost-user block](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/device-api.md); [MMIO or optional PCI transport](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/getting-started.md) | [Virtio-pci; vhost-user block, network, and filesystem backends; VFIO](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/device_model.md) |
| Snapshot/restore | [RAM and device state; operator manages disks; demand-paged restore](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/snapshotting/snapshot-support.md) | [RAM, configuration, and device state; eager-copy, on-demand, or copy-on-write restore with constraints](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/snapshot_restore.md) |
| Memory overcommit | [Host memory oversubscription supported](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/design.md#features); [balloon reclamation depends on the guest](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/ballooning.md#security-disclaimer) | [Balloon reclamation and free-page reporting](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/balloon.md); [configurable backing-memory reservation](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/memory.md) |
| Live resource changes | [Virtio-mem pool configured before boot](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/memory-hotplug.md); [block, pmem, network, and VFIO PCI hotplug in developer preview](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/device-hotplug.md); [no documented live vCPU resize](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/src/firecracker/swagger/firecracker.yaml) | [CPU hotplug on x86, memory resizing, and PCI hotplug](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/hotplug.md) |
| GPU/VFIO | [Developer-preview VFIO, including GPUs](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/device-passthrough.md); attached VFIO blocks snapshots and pins guest RAM | [VFIO with NVIDIA GPU configuration](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/vfio.md); [VFIO snapshots need migration-v2 support; no on-demand restore](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/snapshot_restore.md#vfio-devices) |
| Who uses each | [AWS Lambda and Fargate](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/README.md); [E2B](https://github.com/e2b-dev/infra); [Vercel Sandbox](https://vercel.com/docs/sandbox) | [Platinum](https://www.platinum.dev/docs/compare/agent-sandboxes) |

Sources checked December 2026: monitor features use the release-tagged project docs linked above. Firecracker's Nitro backend excludes [snapshots](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/snapshotting/snapshot-support.md), [virtio-mem](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/memory-hotplug.md), and [ballooning](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/ballooning.md).

[Platinum (platinum.dev)](/docs/sandboxes) provides hosted agent sandboxes with their own kernels. Its [rates](/docs/billing) are $0.0324/vCPU-hour and $0.0108/GiB-hour for running compute, plus disk and egress. Its [status page](/status) reports sub-second median sandbox create and resume operations.

![KVM monitor capabilities flow through a provider API; Platinum reports memory_saved after stop and restore after start, while fork and resize follow separate contracts.](/blog/firecracker-vs-cloud-hypervisor/firecracker-vs-cloud-hypervisor.svg)

## Choose snapshots, density, or GPUs

Choose Firecracker when demand-paged RAM restore is enough for a focused runner; choose Cloud Hypervisor when you need eager-copy restore or explicit restore-mode selection. Both can share snapshot-backed pages with copy-on-write under compatible configurations. For overcommit, Firecracker supports host oversubscription, but balloon reclamation is guest-cooperative; Cloud Hypervisor adds an explicit backing-memory reservation policy. Reserve backing memory when you prefer allocation failure at setup to runtime pressure.

Choose Cloud Hypervisor for its documented NVIDIA passthrough path, but VFIO snapshots require a migration-v2-capable device and driver and exclude on-demand restore. Firecracker's preview VFIO disables snapshots and overcommit while attached.

Firecracker's [jailer and seccomp](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/design.md#sandboxing) complement its small device model. Network filtering remains the host's responsibility.

## Memory snapshots are not disk copies

[Firecracker](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/snapshotting/snapshot-support.md) restores can lose network connections; open vsock connections close. Keep disk images consistent with saved RAM. [Cloud Hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/snapshot_restore.md) likewise needs coordinated storage and compatible configuration.

| Operation | What comes back | Plan for |
| --- | --- | --- |
| Stop and resume with memory | Heap, processes, and disk | Reconnecting sockets, renewing tokens |
| Disk snapshot, then boot | Files | Restarting processes |
| Fork | Whatever the provider documents | A filesystem branch is not a process branch |

On Platinum, check `memory_saved` after a [waited stop](/docs/sandboxes-lifecycle#check-what-a-stop-kept), then confirm `restore: "memory"` on completed start. A saved image can still fail to restore. [Snapshots, clones, and forks](/docs/snapshots) are disk-only: write in-memory agent state to files before forking. See [Stop keeps memory](/blog/stop-keeps-memory).

## Ballooning is not hotplug

A [Firecracker balloon](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/ballooning.md) reclaims and returns RAM within the boot allocation; a compromised guest driver can ignore it. Its separate [virtio-mem device](https://github.com/firecracker-microvm/firecracker/blob/v1.19.0/docs/memory-hotplug.md) adds or removes memory from a pool configured before boot.

[Cloud Hypervisor's virtio-mem](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/v55.0/docs/hotplug.md) also uses reserved headroom; removal can be partial when the guest cannot free enough. CPU hotplug needs a boot-time maximum and a guest that brings new CPUs online.

Platinum [changes vCPU and memory while stopped](/docs/sandboxes-resize#change-vcpu-and-memory), then boots at the new size. It [grows disk while running](/docs/sandboxes-resize#grow-the-disk-of-a-running-sandbox).

## The provider's API decides

| Provider | Monitor | What the docs promise |
| --- | --- | --- |
| [E2B](https://e2b.dev/docs/sandbox/persistence) | [Firecracker](https://github.com/e2b-dev/infra) | Pause saves RAM and filesystem by default, with filesystem-only and recovery exceptions; [fork includes memory](https://e2b.dev/docs/sandbox/fork) |
| [Vercel Sandbox](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes) | [Firecracker](https://vercel.com/docs/sandbox) | Persistent by default: stop snapshots the filesystem; resume boots a new session without the old processes |
| [Platinum](/docs/compare/agent-sandboxes) | Cloud Hypervisor | Stop can save memory; start reports actual restoration; forks are disk-only |

Before buying a service, test recovery from a failed memory restore, socket reconnection, and whether a fork inherits running processes. Compare [agent sandboxes](/docs/compare/agent-sandboxes), [E2B](/docs/compare/e2b-alternative), and [Daytona](/docs/compare/daytona-alternative).

## Compare boot paths, not boot claims

A monitor's boot time is not your agent's wait. Create can include placement, image fetch, guest initialization, and network latency. RAM restore skips initialization but can defer work to page faults; disk-only restore cold-boots. Compare first command completed on the same path, cold boot or RAM restore, rather than treating provider create medians as command latency.

Related: [Kata Containers vs Firecracker: runtime or VM monitor](/blog/kata-containers-vs-firecracker), [A sandbox for reinforcement learning, cloned per rollout](/blog/rl-environments-fork), [AI agent security: three controls a sandbox gives you](/blog/ai-agent-security-sandbox), [NVIDIA OpenShell alternatives: where each agent sandbox runs](/blog/nvidia-openshell-alternatives).

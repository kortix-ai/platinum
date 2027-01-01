---
title: "gVisor vs Firecracker: microVM vs container isolation"
description: "Compare gVisor vs Firecracker and microVM vs container isolation: application kernels, guest Linux kernels, KVM requirements and the workloads each fits."
date: 2026-11-24
author: Platinum team
tags: [microvm, security, agents]
---
For gVisor vs Firecracker, choose gVisor for container tooling with a userspace application kernel; choose a Firecracker microVM when the workload needs its own Linux guest kernel. For microVM vs container isolation, the runtime underneath a container image determines the boundary, not the image format.

Platinum (platinum.dev) uses [Cloud Hypervisor microVMs on KVM](/docs/compare/agent-sandboxes), not Firecracker. Its [compute rates](/docs/billing) are $0.0324/vCPU-hour and $0.0108/GiB-hour: 1 vCPU with 1 GiB costs $0.0432/hour while running, before disk and network charges.

## Compare the kernel boundary

| Design | Where application syscalls run | Hardware requirement | What to evaluate |
|---|---|---|---|
| Native Linux container | Shared host Linux kernel | No virtualization required | Host-kernel policy, capabilities, mounts and daemon access |
| gVisor (`runsc`) | Sentry application kernel in userspace | Default Systrap needs no KVM; optional KVM platform | Supported Linux interfaces and workload compatibility |
| Firecracker microVM, KVM mode | Separate guest Linux kernel | Linux host with KVM | Guest kernel, root filesystem and VM lifecycle |

[Docker Engine security](https://docs.docker.com/engine/security/) describes namespaces, cgroups and reduced capabilities. Keep the host Docker daemon outside untrusted workloads' control.

![Three syscall paths through a native container, gVisor Sentry and a microVM guest kernel](/blog/microvm-vs-gvisor-vs-container/boundaries.svg)

## Distinguish gVisor KVM from a microVM

**gVisor can use KVM without booting a guest Linux kernel.** Its [architecture guide](https://gvisor.dev/docs/architecture_guide/intro/) describes the Sentry implementing Linux interfaces itself, rather than passing application syscalls directly to the host. A Linux feature must be implemented in the Sentry before the workload can use it.

The optional KVM platform uses virtualization for address-space isolation and interception, as the [platform guide](https://gvisor.dev/docs/user_guide/platforms/) explains. Inside an existing VM, gVisor recommends Systrap over nested KVM for performance. Therefore, seeing “KVM” alone does not tell you whether an environment has its own Linux guest kernel.

## Choose gVisor or Firecracker

Choose **gVisor** when you want its OCI-compatible `runsc` runtime with Docker or Kubernetes and your application fits its Linux compatibility surface. Test your package installs, browser and filesystem operations before adopting it. If you need container tooling with a guest kernel instead, compare [Kata Containers vs Firecracker](/blog/kata-containers-vs-firecracker).

Choose **Firecracker** for a workload that must mount a block-device filesystem inside its own Linux guest. gVisor's [compatibility guide](https://gvisor.dev/docs/user_guide/compatibility/) says it cannot mount block devices inside the sandbox; exposing a filesystem already mounted on the host is supported.

Firecracker's [design document](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md) specifies one microVM per process and a host-facing configuration API. You supply the guest kernel and root filesystem, then build job dispatch and result collection. Compare [Firecracker vs Cloud Hypervisor](/blog/firecracker-vs-cloud-hypervisor) before choosing a monitor. Firecracker's [current README](https://github.com/firecracker-microvm/firecracker) also documents AWS Nitro Sandboxes as a separate isolation path from KVM.

## Separate isolation from permissions

Native containers can suit trusted jobs. For mutually untrusted code, do not use the shared host kernel as the sole boundary: choose a separate sandbox per tenant with gVisor or a VM. A microVM is not mandatory when gVisor's Linux compatibility fits. The [gVisor security model](https://gvisor.dev/docs/architecture_guide/security/) cautions against ranking security by virtualization hardware alone: host support code, configuration and patching matter.

Neither design prevents code from reading files or credentials you deliberately expose. Restrict mounts, API permissions and outbound destinations separately. Firecracker's design explicitly leaves guest egress filtering to the host. Keep resource limits and host updates part of the deployment, whichever boundary you choose.

## Choose a managed microVM sandbox

Platinum and [E2B](https://github.com/e2b-dev/runtime#what-is-e2b-runtime) offer hardware-isolated, KVM-backed sandboxes for multi-tenant code execution: Platinum uses Cloud Hypervisor; E2B uses Firecracker. [Vercel Sandbox](https://vercel.com/docs/sandbox/concepts/security) also documents a Firecracker microVM per sandbox. These APIs remove the need to operate monitors yourself. Compare [agent-sandbox providers](/docs/compare/agent-sandboxes) for deployment and lifecycle differences, then configure [Platinum sandboxes](/docs/sandboxes) and [outbound policy](/docs/egress) for your application.

Sources checked December 2026: the linked Docker security guide; gVisor architecture, platforms, compatibility and security model; Firecracker README and design; E2B runtime and Vercel security docs; Platinum comparison, billing, Sandboxes and outbound policy docs.

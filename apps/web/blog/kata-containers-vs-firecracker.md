---
title: 'Kata Containers vs Firecracker: runtime or VM monitor'
description: 'Kata Containers vs Firecracker for untrusted code: compare container integration, tenant boundaries and operating work to choose the layer you need.'
date: 2026-12-20
author: Platinum team
tags: [isolation, microvm, infrastructure]
cover: isolate
---

For untrusted code, choose Kata Containers when you want containerd to manage VM-backed containers; choose direct Firecracker when you need host-side API control of each microVM and will build the service around it. Kata Containers vs Firecracker is a runtime-versus-monitor choice: Kata can use Firecracker as its VM monitor.

## Compare the layers

This comparison covers KVM-backed deployments: the Linux host must expose `/dev/kvm`. Firecracker's [getting-started guide](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) documents AWS Nitro Sandboxes separately; that path does not require KVM.

| Decision | Kata Containers | Firecracker directly |
| --- | --- | --- |
| Interface you integrate | containerd shim v2 runtime | Per-microVM HTTP API |
| Workload setup | Guest agent creates container environments and starts processes | You supply the guest kernel, root filesystem and workload startup |
| VM monitor | Configurable; includes QEMU, Cloud Hypervisor and Firecracker | Firecracker itself |
| Isolation unit | A VM can contain multiple containers in one pod | One microVM per Firecracker process |
| Integration advantage | Kubernetes pod lifecycle and container-network integration | Direct control of VM configuration and lifecycle through its host-side API |
| Network policy | Tenant policy remains an operator decision | Host TAP networking and traffic filtering remain your work |

Sources, checked December 2026: Kata [architecture](https://github.com/kata-containers/kata-containers/blob/main/docs/design/architecture/README.md) and [monitors](https://github.com/kata-containers/kata-containers/blob/main/docs/hypervisors.md); Firecracker [design](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md); configuration, production and platform sources linked below.

![The host-side Kata shim launches the VM monitor and communicates with the agent inside its guest; a separate direct Firecracker path leaves guest integration to your service](/blog/kata-containers-vs-firecracker/layers.svg)

## Choose the tenant boundary

A container is not necessarily a VM in Kata. Its shim architecture supports several containers in one VM, so a pod's containers can share a guest kernel. Put mutually untrusted tenants in separate VM-backed sandboxes rather than assuming every container name buys a separate kernel.

With direct Firecracker, deciding how many tenants enter one guest belongs to your service. Define how users map to VMs before choosing how jobs enter the guest. Compare [shared-kernel containers, gVisor and microVMs](/blog/microvm-vs-gvisor-vs-container) when deciding whether you need that guest-kernel boundary.

## Check the storage integration

Yes, Kata Containers can use Firecracker. Its [`kata-deploy` bundle](https://github.com/kata-containers/kata-containers/blob/main/tools/packaging/kata-deploy/shim-components.json) includes the guest kernel and root filesystem image. Operators still configure containerd's `devmapper` snapshotter and provision its thin pool on each workload node. Pods select `runtimeClassName: kata-fc`; Kata launches the monitor and its guest agent starts container processes.

For manual installs, configure guest boot assets using the [Firecracker configuration guide](https://github.com/kata-containers/kata-containers/blob/main/docs/how-to/how-to-use-kata-containers-with-firecracker.md). On Kubernetes, the [Helm guide](https://github.com/kata-containers/kata-containers/blob/main/docs/helm-configuration.md#try-kata-fcvaluesyaml) documents the storage failure: `kata-fc` can exist while pods using it fail to start because `devmapper` is not ready.

## Keep the service responsibilities visible

With direct Firecracker, your service must dispatch jobs into the guest, collect results and tear down tenants. Firecracker's [production host guide](https://github.com/firecracker-microvm/firecracker/blob/main/docs/prod-host-setup.md#jailer-configuration) supports either its `jailer` binary or equivalent or stricter process constraints. Host-side traffic filtering is a separate operator responsibility: Firecracker does not filter guest egress.

For monitor features, see [Firecracker vs Cloud Hypervisor](/blog/firecracker-vs-cloud-hypervisor).

## Choose a hosted KVM sandbox

[E2B](https://github.com/e2b-dev/runtime#what-is-e2b-runtime) and [Vercel Sandbox](https://vercel.com/i/what-is-firecracker) offer hardware-isolated, KVM-backed sandboxes for multi-tenant code execution. E2B's runtime documentation specifies Linux KVM; Vercel documents that Sandbox runs on its KVM-backed Hive platform. Their [E2B isolation](https://docs.e2b.dev/faq/security-and-compliance) and [Vercel security](https://vercel.com/docs/sandbox/concepts/security) pages describe a Firecracker microVM and dedicated guest kernel per sandbox. Compare lifecycle and deployment in [agent-sandbox providers](/docs/compare/agent-sandboxes).

## Where Platinum fits

Platinum (platinum.dev) provides hardware-isolated sandboxes using Cloud Hypervisor on KVM. Every sandbox has its own kernel and monitor process, so the tenant boundary can be one sandbox rather than one container inside a shared guest. Its control plane places sandboxes and its host agents start them; API callers do not operate the monitors. The [self-hosting architecture](/docs/self-hosting/architecture) documents that division. Choose it for a sandbox API rather than building the service yourself.

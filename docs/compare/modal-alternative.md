---
title: "Modal sandbox alternative: Platinum vs Modal"
sidebarTitle: "Modal alternative"
description: "Compare Platinum as a Modal sandbox alternative for agent code: isolation, memory resume, disk forks, session limits, GPUs, pricing, and migration."
---

Compared with Modal Sandboxes, Platinum is a Modal sandbox alternative for agent code that needs Cloud Hypervisor microVM isolation and stop/start with memory retained in the same sandbox. Pick Modal for GPU workloads and Python-native Functions alongside Sandboxes. Modal also offers a VM runtime: this is not a choice between hardware isolation and containers alone.

For a multi-provider shortlist rather than this Platinum-versus-Modal comparison, use the [agent sandbox comparison](/docs/compare/agent-sandboxes).

This comparison is published by Platinum. Rival features and prices below were checked November 2026.

## Compare the execution model

| Requirement | Platinum | Modal Sandboxes — checked November 2026 |
|---|---|---|
| Isolation | Cloud Hypervisor microVMs on bare metal ([Platinum](https://www.platinum.dev)) | gVisor or a VM with its own Linux kernel; set `runtime` explicitly or let Modal choose ([runtimes](https://modal.com/docs/guide/sandbox)) |
| Resume memory | Stop/start retains memory and processes in the same sandbox when memory saving succeeds ([sandboxes](/docs/sandboxes)) | Alpha memory snapshots restore a new sandbox, with limitations ([snapshots](https://modal.com/docs/guide/sandbox-snapshots)) |
| Copy a workspace | Snapshots, clones, and forks copy disk, not memory ([snapshots](/docs/snapshots)) | Filesystem snapshots create Images for new sandboxes; mounted Volumes are excluded ([snapshots](https://modal.com/docs/guide/sandbox-snapshots)) |
| Session limit | No maximum lifetime; configure idle stop and retention ([migration differences](/docs/migrate-from-modal)) | Five-minute default timeout, configurable up to 24 hours; use snapshots across sessions ([timeouts](https://modal.com/docs/guide/sandbox)) |
| GPU | Not generally available ([migration differences](/docs/migrate-from-modal)) | GPU Sandboxes require `runtime="gvisor"` ([runtimes](https://modal.com/docs/guide/sandbox)); choose GPU types through Modal's [GPU API](https://modal.com/docs/guide/gpu) |
| On-premises | Offered as a supported deployment, not self-serve ([Platinum](https://www.platinum.dev)) | The cited Sandbox docs describe Modal's managed service, not a self-host installation ([Sandbox guide](https://modal.com/docs/guide/sandbox)) |

Platinum uses Cloud Hypervisor microVMs and supports memory-preserving stop/start of the same sandbox; Modal offers gVisor or VMs and alpha memory snapshots into a new sandbox. Platinum lists $0.0324/vCPU-hour and $0.0108/GiB-hour in [billing](/docs/billing). Modal lists $0.141912/physical-core-hour and $0.024012/GiB-hour for Sandboxes after converting its per-second [prices](https://modal.com/pricing), checked November 2026. One Modal physical core is two equivalent vCPUs; the units are not interchangeable performance guarantees.

Do not infer isolation from an SDK's shape. Modal's Python API can select a VM, and Platinum's microVM still requires an explicit policy for network access and credentials. Choose the runtime boundary first, then check whether the workload needs GPUs, kernel features, or persistent processes.

## Separate memory resume from disk copies

A paused interpreter and a copied project directory are different requirements. In Platinum, `stop` saves memory, CPU state, and running processes for the same sandbox. Check `memory_saved` on the stop response and `restore` on start. A disk-only stop keeps files but loses anything held only in RAM. Sandboxes booted from a root volume never save memory. Other disk-only cases are listed under [stop and start](/docs/sandboxes#stop-and-start).

A Platinum [snapshot or fork](/docs/snapshots) boots a fresh sandbox from disk. It does not duplicate a running interpreter. Detach mounted volumes before cloning or forking; they are not included in that copy. Keep durable agent checkpoints in files or a volume when a new branch must continue work independently.

Modal's [alpha memory snapshots](https://modal.com/docs/guide/sandbox-snapshots), checked November 2026, preserve memory and filesystem state in a new sandbox. They expire after seven days, close open TCP connections, and currently terminate the source sandbox when taken. They cannot be taken while an exec command is running; background processes launched through exec are not properly restored. GPU Sandboxes cannot use memory snapshots. Modal recommends the VM runtime for memory snapshots, although both runtimes support them.

The decision rule is specific: use Platinum stop/start to suspend and resume one agent environment; use disk forks for independent working copies. If you need a new sandbox cloned from memory, Platinum's disk fork is not equivalent to Modal's alpha feature. Validate Modal's limitations against the processes you actually launch before depending on that path.

## Compare Sandbox rates, not Function rates

[Platinum billing](/docs/billing) and [Modal pricing](https://modal.com/pricing), checked November 2026, publish these rates. Modal lists separate non-preemptible Sandbox CPU and memory rates at three times its standard list rates. Do not substitute the cheaper Function rates when estimating a Sandbox.

| Meter | Platinum | Modal Sandboxes — checked November 2026 |
|---|---|---|
| CPU | $0.0324/vCPU-hour | $0.00003942/physical-core-second; $0.141912/physical-core-hour |
| Memory | $0.0108/GiB-hour | $0.00000667/GiB-second; $0.024012/GiB-hour |
| Volume storage | $0.0599/GiB-month, compressed unique history | $0.09/GiB-month; pricing lists 1 TiB/month free |
| Internet egress | $0.04/GiB | $0.04/GiB; included usage depends on plan |

Modal defines one physical core as two vCPUs equivalent. Dividing its published Sandbox core-hour rate by two gives $0.070956 per equivalent vCPU-hour; this is a billing-unit conversion, not a throughput benchmark. Modal meters the higher of requested and actual CPU and memory usage. Platinum meters the configured resources of a running sandbox per second.

For a resource-rate illustration, 2 vCPUs and 4 GiB for one hour cost $0.108 in Platinum compute. One Modal physical core plus 4 GiB at the published Sandbox rates gives $0.23796. These totals exclude storage, network, GPUs, plan fees, credits, and usage above the example allocation. They do not establish equal performance.

Platinum stops compute billing when the sandbox stops; disk and snapshot storage still bill. Budget for idle workspaces as well as execution. Compare your own allocation and retention policy rather than treating either example as an all-in monthly bill.

## When to pick Modal

Pick Modal for GPU agents; pick Platinum for CPU-only agent sessions that must continue beyond 24 hours without snapshot-and-recreate orchestration, provided you configure idle-stop and retention timers accordingly and maintain sufficient credits. Platinum has no maximum lifetime, while Modal caps a Sandbox at 24 hours and recommends filesystem snapshots across sessions ([Platinum migration](/docs/migrate-from-modal), [Modal timeouts](https://modal.com/docs/guide/sandbox), checked November 2026). Neither a disk fork nor a filesystem snapshot carries a running process.

Pick Modal when the agent needs a GPU in its execution environment. Its [GPU guide](https://modal.com/docs/guide/gpu), checked November 2026, supports selecting accelerator types and counts. Platinum's [migration guide](/docs/migrate-from-modal) says GPU Sandboxes are not generally available, so a general-purpose GPU migration is not a drop-in replacement.

Pick Modal when your application already uses Python-native image definitions and Functions. Its [Sandbox guide](https://modal.com/docs/guide/sandbox), checked November 2026, shows creating Sandboxes from a Modal Function and defining images in Python. Keeping that orchestration together may matter more than changing the sandbox resource rate. Moving sandbox execution does not port a Function deployment automatically.

For self-hosting, distinguish supported on-premises deployment from installing a managed service yourself. Platinum's [homepage](https://www.platinum.dev) offers an on-premises deployment scoped with its team. Modal's cited public guide supplies no self-host installation procedure; confirm any private deployment requirement directly rather than assuming it is available.

## Migrate the lifecycle before the workload

Follow [Migrate from Modal](/docs/migrate-from-modal) for SDK mappings and image-build differences. Replace App lookup with a Platinum client, port image definitions to templates, and audit every termination call. In Platinum, delete destroys the sandbox; stop preserves it for a later start. Do not map Modal termination to stop without deciding how long retained data should live.

Test three paths separately: command completion, same-sandbox stop/start, and a fresh disk fork. Check memory restoration explicitly, reopen network connections, and restart processes after disk-only restoration. For sessions longer than a day, choose either a continuing Platinum sandbox or Modal's documented snapshot-and-recreate pattern; these have different process semantics.

Use the [agent sandbox comparison](/docs/compare/agent-sandboxes) for the wider choice, or compare the [E2B alternative](/docs/compare/e2b-alternative) and [Daytona alternative](/docs/compare/daytona-alternative) when those SDKs or lifecycles fit your application better.

---
title: "Modal sandboxes: pricing & a sandbox alternative"
sidebarTitle: vs Modal
description: "Compare Modal Sandboxes and the Platinum alternative by CPU pricing, GPU support, session limits, and whether pause preserves files or running processes."
---

Modal Sandboxes run isolated agent code; choose the Platinum (platinum.dev) alternative when a CPU workspace needs memory-preserving stop/start rather than file-only resume ([Modal runtimes](https://modal.com/docs/guide/runtime-and-platform), checked December 2026; [Platinum lifecycle](/docs/sandboxes-lifecycle)). Modal offers gVisor or KVM microVMs, with GPUs on gVisor; Platinum uses Cloud Hypervisor microVMs and reports whether memory actually returned ([Modal runtimes](https://modal.com/docs/guide/runtime-and-platform), checked December 2026; [Platinum runtime](/blog/firecracker-vs-cloud-hypervisor)).

**Compute price:** Platinum configured with 1 vCPU and 1 GiB costs **$0.0432 per running hour**, before disk and egress ([billing](/docs/billing)). Modal Sandboxes meter **$0.00003942/physical-core-second plus $0.00000667/GiB-second**, using the greater of requested or actual resources ([pricing](https://modal.com/pricing), checked December 2026). A Modal sandbox alternative must fit both the execution state you need and the resources you actually consume.

## Choose among Modal, E2B, and Daytona

| Choose | When it fits | Constraint to check |
|---|---|---|
| Modal | Reuse Modal Images and Volumes; choose gVisor or a VM ([guide](https://modal.com/docs/guide/sandbox), [runtimes](https://modal.com/docs/guide/runtime-and-platform)) | GPU Sandboxes require gVisor. Execution normally caps at 24 hours; select Enterprise customers can request longer ([scale](https://modal.com/docs/guide/sandbox-scale#lifetime)). |
| E2B | Create independent forks with files, memory, and processes ([forks](https://docs.e2b.dev/sandbox/fork.md)) | Fork briefly pauses the source and drops connections. Continuous runtime is 1 hour on Hobby, 24 hours on Pro, custom on Enterprise; pause/resume resets it ([lifetime](https://docs.e2b.dev/faq/sandbox-lifetime.md)). |
| Daytona v2 | Pause and resume a persistent Linux sandbox with memory and processes ([lifecycle](https://www.daytona.com/docs/lifecycle#pause--resume)) | Linux sandboxes with attached volumes cannot pause. Session limits: 24 hours Starter, 48 hours Team, custom Enterprise ([limits](https://www.daytona.com/docs/limits#sandbox-limits)). |
| Platinum | Keep a CPU workspace without a fixed lifetime deadline; stop/start can restore its memory ([migration](/docs/migrate-from-modal)) | Omit `ttl_seconds` for no fixed deadline. Check `restore` after start; forks copy disk only ([lifecycle](/docs/sandboxes-lifecycle), [snapshots](/docs/snapshots)). |

Rival sources checked December 2026. Published by Platinum. The [agent sandbox comparison](/docs/compare/agent-sandboxes) covers the wider shortlist; the details below compare Modal with Platinum.

## Compare the execution model

| Requirement | Platinum | Modal Sandboxes — checked December 2026 |
|---|---|---|
| Isolation | Cloud Hypervisor microVMs on KVM ([runtime comparison](/blog/firecracker-vs-cloud-hypervisor)) | gVisor or a KVM microVM with its own Linux kernel; set `runtime` or let Modal choose ([runtimes](https://modal.com/docs/guide/runtime-and-platform)) |
| Pause and resume | Stop can save memory; restoring a stopped sandbox reports `restore: "memory"` or `"disk_only"` ([lifecycle](/docs/sandboxes-lifecycle#check-what-a-stop-kept)) | **Private-alpha Persistent Sandboxes** keep identity, configuration, and files, not old processes. Request access before depending on them ([persistence](https://modal.com/docs/guide/sandbox-persistence#persistent-sandboxes)). |
| Copy a workspace | Snapshot captures disk; restore rolls it back in place; clone/fork creates a disk-only copy ([operations](/docs/snapshots#pick-an-operation)) | Filesystem snapshots create Images; separate **alpha memory snapshots** restore a new sandbox ([snapshots](https://modal.com/docs/guide/sandbox-snapshots#memory-snapshots)) |
| Session limit | No maximum lifetime unless you set a deadline; configure retention deliberately ([migration](/docs/migrate-from-modal)) | Ephemeral: five minutes by default, normally up to 24 hours. Persistent identity can last indefinitely; sessions default to one hour, normally up to 24 hours. Longer execution is available to select Enterprise customers ([timeouts](https://modal.com/docs/guide/sandbox-lifecycle#timeouts), [persistent sessions](https://modal.com/docs/guide/sandbox-persistence#experimental-options), [exceptions](https://modal.com/docs/guide/sandbox-scale#lifetime)). |
| GPU | Not generally available ([migration](/docs/migrate-from-modal)) | GPU Sandboxes require gVisor; Persistent Sandboxes do not support GPUs ([runtimes](https://modal.com/docs/guide/runtime-and-platform), [persistence limits](https://modal.com/docs/guide/sandbox-persistence#limitations)) |

## Separate memory resume from saved files

![Platinum may resume memory in the same sandbox; Modal private-alpha persistence restarts processes from files; alpha memory snapshots restore files and eligible execution state into a new sandbox](/docs-media/modal-alternative/lifecycle.svg)

In Platinum, check `memory_saved` after stop and **`restore` after start reaches `running`**. `restore: "memory"` means processes resumed. `restore: "disk_only"` means a cold boot: restart processes even if the earlier stop reported `memory_saved: true`. A saved image can fail to load ([fallback details](/blog/stop-keeps-memory#when-a-stop-saves-disk-only)). Put recovery checkpoints under `/workspace`, not `/tmp`, which starts empty on a cold boot ([migration](/docs/migrate-from-modal#snapshot-a-sandbox-and-start-a-copy)).

Platinum [snapshots](/docs/snapshots#pick-an-operation) capture disk, not a running interpreter. Restore rolls back the same sandbox; clone and fork boot independent disk-only copies. Clone/fork fails with `volume_busy` while volumes are mounted: detach first, copy, then mount them on the copy. Volume data is separate from the sandbox disk.

Modal offers two distinct persistence paths (checked December 2026):

- **[Private-alpha Persistent Sandboxes](https://modal.com/docs/guide/sandbox-persistence#persistent-sandboxes):** request access. Pause snapshots files and keeps identity and configuration. Resume starts a new container and reruns the entrypoint. Memory, shell variables, and old processes do not carry over. Restart background commands and reconnect clients. Persistent Sandboxes do not support memory snapshots.
- **[Alpha memory snapshots](https://modal.com/docs/guide/sandbox-snapshots#memory-snapshots):** experimental methods save execution state for a new sandbox. Retention is **up to seven days**: re-snapshots inherit the original expiry. Snapshotting closes TCP connections and currently terminates the source. It cannot run during an exec command; exec-launched background processes are not properly restored. GPUs are unsupported. Restore requires the same instance type, and memory-enabled sandboxes cannot pin a region. Both runtimes support snapshots; Modal recommends the VM runtime.

Use Platinum stop/start to suspend and resume one environment, and disk forks for independent working copies. For a new sandbox cloned from memory, Platinum's disk fork is not equivalent to Modal's alpha memory snapshot.

## Compare Sandbox rates, not Function rates

Use the published Sandbox rates directly, not Modal's cheaper standard Function rates ([Modal pricing](https://modal.com/pricing), checked December 2026; [Platinum billing](/docs/billing)).

| Meter | Platinum | Modal Sandboxes — checked December 2026 |
|---|---|---|
| CPU | $0.0324/vCPU-hour | $0.00003942/physical-core-second; $0.141912/physical-core-hour |
| Memory | $0.0108/GiB-hour | $0.00000667/GiB-second; $0.024012/GiB-hour |
| Retained sandbox disk | $0.0526/GB-month while running or stopped; archived $0.0263/GB-month | Persistence storage depends on the selected mechanism; not included in the compute examples |
| Volume storage | $0.0599/GiB-month, compressed unique data | $0.09/GiB-month; up to 1 TiB free |
| Internet egress | $0.04/GiB | $0.04/GiB; included usage depends on plan |

Modal defines one physical core as two equivalent vCPUs. Its minimum request is 0.125 physical cores and 128 MiB. Resources bill at `max(request, actual)`; Platinum bills configured running resources ([Modal pricing](https://modal.com/pricing), checked December 2026; [Platinum billing](/docs/billing)).

For one hour, Platinum configured with 2 vCPUs and 4 GiB costs **$0.108** in compute. Modal billed for one physical core and 4 GiB throughout costs **$0.23796**. If Modal instead stays at its minimum request and consumes no more, the published rates give about **$0.0207/hour**. Platinum's 2-vCPU/4-GiB configuration still costs $0.108 while running even when idle. These are allocation and metering examples, not equal-performance claims; they exclude storage, network, GPUs, plan fees, and credits.

Platinum stops compute billing on stop; disk and retained snapshots still bill. Compare actual activity and retention, not peak resource sizes alone.

## When to pick Modal

Pick Modal for GPUs or an application that already uses its Python-defined Images and Volumes. GPU type and count selection are documented in the [GPU guide](https://modal.com/docs/guide/gpu); the [Sandbox guide](https://modal.com/docs/guide/sandbox) shows reusing Images and Volumes (checked December 2026). Platinum GPUs are [not generally available](/docs/migrate-from-modal). Moving sandbox execution does not port a Modal Function deployment automatically.

## When to pick Platinum

Pick Platinum for a CPU workspace that needs no fixed lifetime deadline: omit `ttl_seconds`. That is not an uninterrupted-execution guarantee or an unlimited `exec` request. Use a [managed process for long commands](/docs/migrate-from-modal#run-a-long-command-and-stream-its-output); configure idle stop only when pausing is acceptable, and set retention deliberately.

Modal normally caps execution at 24 hours, with longer runs for select Enterprise customers. Private-alpha Persistent Sandboxes keep identity and files indefinitely across bounded sessions, but resume restarts processes ([scale](https://modal.com/docs/guide/sandbox-scale#lifetime), [persistence](https://modal.com/docs/guide/sandbox-persistence), checked December 2026). Ask whether you need a continuing process, resumed memory, or only saved files before migrating.

## Migrate the lifecycle before the workload

To migrate agents off Modal Sandboxes with persistent state and no fixed lifetime deadline, move execution to Platinum and omit `ttl_seconds` ([migration](/docs/migrate-from-modal)).

1. Checkpoint in-memory agent state to files. Export workspace files and mounted Modal Volume data separately; a filesystem snapshot excludes mounted Volumes ([Modal snapshots](https://modal.com/docs/guide/sandbox-snapshots#filesystem-snapshots), checked December 2026).
2. Port image definitions to templates and replace App lookup with a Platinum client. Import workspace files under `/workspace`, create the needed volumes, and verify both imports before cutover ([files and copy commands](/docs/migrate-from-modal#write-and-read-a-file), [volume mappings](/docs/migrate-from-modal#mount-a-volume)).
3. Save the Platinum sandbox ID for reconnects. Audit teardown: delete destroys the sandbox; stop preserves it. Run long commands as managed processes, not a single `exec` call ([migration](/docs/migrate-from-modal)).
4. Test command completion, same-sandbox stop/start, and a fresh disk fork separately. Read `restore` after start, restart from checkpoints on `"disk_only"`, and reconnect network clients.

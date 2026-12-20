---
title: "E2B alternatives (2026): 7 sandboxes compared"
sidebarTitle: vs E2B
description: "Compare seven E2B alternatives by isolation, pause, persistence, price unit, and migration limits to choose a sandbox for your AI agents."
---

E2B alternatives include Platinum (platinum.dev), Daytona, Modal, Vercel Sandbox, Cloudflare Sandbox, Northflank, and Fly.io Sprites. Choose by what survives between turns: processes, saved files, or shared files.

**Short verdict:** choose Platinum for persistent microVMs sharing live files; stay on E2B to keep its [memory-preserving fork workflow](https://docs.e2b.dev/sandbox/fork.md) (checked December 2026).

For memory between sessions, Platinum [stop/start can restore processes](/docs/sandboxes-lifecycle): confirm `restore: "memory"`. Daytona [VM pause/resume](https://www.daytona.io/docs/en/persistence.md) and eligible [Sprites 2 suspension](https://docs.fly.io/sprites/concepts/lifecycle.md) preserve memory. Modal's alpha [memory snapshots](https://modal.com/docs/guide/sandbox-snapshots#memory-snapshots) restore a new sandbox. [Modal Persistent Sandboxes](https://modal.com/docs/guide/sandbox-persistence) and [Vercel](https://vercel.com/docs/sandbox/concepts/snapshots) keep files; [Cloudflare](https://developers.cloudflare.com/sandbox/concepts/lifetime/) restores local files only from snapshots your application saves and supplies on restart. [Northflank](https://northflank.com/docs/v1/application/sandboxes/configure-and-manage-sandboxes.md) keeps attached-volume data (checked December 2026).

Numbers identify options, not rank. Sources checked December 2026.

## 1. Platinum: persistent microVMs with shared files

| Decision | Platinum |
|---|---|
| Best for | Agents that need persistent workspaces and [live files shared across sandboxes](/docs/volumes). |
| Isolation | One isolated [microVM per sandbox](/docs/sandboxes). |
| Pause and persistence | Check [`restore: "memory"`](/docs/sandboxes-lifecycle#check-what-a-stop-kept) after start. On `restore: "disk_only"`, restart processes even if stop reported `memory_saved: true`. Configure [cleanup](/docs/sandboxes-auto-stop). |
| Price unit | [Per-second compute](/docs/billing#what-is-billed): $0.0324/vCPU-hour plus $0.0108/GiB-hour RAM. One vCPU and 1 GiB cost **$0.0432 per running hour**, before disk and egress. |
| Limitation | [Forks copy disk, not memory or running processes](/docs/snapshots). Clone/fork fails with `volume_busy` while volumes are mounted; detach first. |

Request `type: "sharedfs"` for live shared files. Without a type, creation can fall back to a Disk. Disks give mounts private copies, synchronizing commits in the background; explicit `commit()`/`pull()` control handoffs ([types](/docs/volumes#pick-a-type)).

## 2. Daytona: choose container or VM sandboxes

| Decision | Daytona |
|---|---|
| Best for | Container and VM workloads ([isolation](https://www.daytona.io/docs/en/isolation.md), checked December 2026). |
| Isolation | Containers use namespaces and resource limits; VM classes have their own kernel and hardware virtualization boundary ([classes](https://www.daytona.io/docs/en/isolation.md), checked December 2026). |
| Pause and persistence | Non-ephemeral container stop/start keeps files but clears memory. VM pause/resume preserves memory; stop clears it ([persistence](https://www.daytona.io/docs/en/persistence.md), checked December 2026). |
| Price unit | Linux: $0.0504/vCPU-hour plus $0.0162/GiB-hour RAM; storage $0.000108/GiB-hour after 5 free GiB. Windows CPU: $0.0858/vCPU-hour ([pricing](https://www.daytona.io/pricing), checked December 2026). |
| Limitation | VM creation requires an existing VM snapshot; declarative dynamic builds are container-only ([VM limits](https://www.daytona.io/docs/en/sandboxes#vm-sandboxes), checked December 2026). |

## 3. Modal: reuse Images and Volumes

| Decision | Modal Sandboxes |
|---|---|
| Best for | Reusing Images and Volumes from Modal Functions ([guide](https://modal.com/docs/guide/sandbox), checked December 2026). |
| Isolation | gVisor or a KVM microVM, subject to workload requirements; GPU Sandboxes require gVisor ([runtimes](https://modal.com/docs/guide/runtime-and-platform), checked December 2026). |
| Pause and persistence | Private-alpha Persistent Sandboxes keep identity, configuration, and files. Resume reruns the entrypoint; other processes must be restarted explicitly and memory is lost ([persistence](https://modal.com/docs/guide/sandbox-persistence), checked December 2026). |
| Price unit | CPU physical-core-seconds and GiB-seconds, billed on the greater of requested or actual resources ([Sandbox pricing](https://modal.com/pricing), checked December 2026). |
| Limitation | Persistent Sandboxes do not support memory snapshots. Separate memory snapshots are alpha, using experimental SDK methods ([persistence](https://modal.com/docs/guide/sandbox-persistence), [snapshots](https://modal.com/docs/guide/sandbox-snapshots#memory-snapshots), checked December 2026). |

## 4. Vercel Sandbox: keep execution next to a Vercel app

| Decision | Vercel Sandbox |
|---|---|
| Best for | Vercel-integrated apps ([overview](https://vercel.com/docs/sandbox), checked December 2026). |
| Isolation | A Firecracker microVM with a dedicated kernel ([security](https://vercel.com/docs/sandbox/concepts/security), checked December 2026). |
| Pause and persistence | Default persistence automatically saves files on stop; resume starts a new session, not old processes ([snapshots](https://vercel.com/docs/sandbox/concepts/snapshots), checked December 2026). |
| Price unit | Active CPU-hours and provisioned GB-hours; CPU, memory, transfer, and Drive rates vary regionally. Creation and snapshot storage have separate rates ([pricing](https://vercel.com/docs/sandbox/pricing), checked December 2026). |
| Limitation | Session duration is capped at 45 minutes on Hobby or 24 hours on Pro/Enterprise; persistence does not keep a process running through that boundary ([quotas](https://vercel.com/docs/sandbox/pricing), [lifecycle](https://vercel.com/docs/sandbox/concepts/snapshots), checked December 2026). |

## 5. Cloudflare Sandbox: coordinate Linux work from Workers

| Decision | Cloudflare Sandbox on Containers |
|---|---|
| Best for | Workers-coordinated Linux execution ([overview](https://developers.cloudflare.com/sandbox/), checked December 2026). |
| Isolation | MicroVM per instance, with its own kernel/network ([environments](https://developers.cloudflare.com/sandbox/), checked December 2026). |
| Pause and persistence | Stopping ends processes and local files. Public-beta snapshots save the writable root filesystem; your application saves and restores them explicitly. R2 buckets outlive instances ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/), checked December 2026). |
| Price unit | $5/month Workers Paid prerequisite includes Container usage. Overages meter active vCPU-seconds and provisioned RAM/disk time every 10 ms; Workers, Durable Objects, and egress add charges ([pricing](https://developers.cloudflare.com/containers/pricing/), checked December 2026). |
| Limitation | Snapshots exclude memory and processes. A restored instance reruns its entrypoint ([snapshot scope](https://developers.cloudflare.com/sandbox/concepts/lifetime/), checked December 2026). |

## 6. Northflank: manage sandboxes with deployment infrastructure

| Decision | Northflank |
|---|---|
| Best for | Managed or own-cloud infrastructure ([deployment choices](https://northflank.com/docs/v1/application/sandboxes/quickstart.md), checked December 2026). |
| Isolation | On Northflank Cloud, CPU sandboxes use microVMs and GPU sandboxes use gVisor automatically ([cloud runtimes](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud.md), checked December 2026). |
| Pause and persistence | Pause stops compute billing and processes; attached-volume data survives. Ephemeral storage is lost ([management](https://northflank.com/docs/v1/application/sandboxes/configure-and-manage-sandboxes.md), checked December 2026). |
| Price unit | Selected resource-plan compute per runtime second; volumes per GB-month even while paused ([billing](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud#billing), checked December 2026). |
| Limitation | A Cloud project's region cannot change after creation; moving requires a new project and redeployment ([regions](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud.md), checked December 2026). |

## 7. Fly.io Sprites: automatic sleep with a durable disk

| Decision | Fly.io Sprites 2 |
|---|---|
| Best for | Linux environments waking on requests, commands, or schedules ([overview](https://docs.fly.io/sprites/index.md), checked December 2026). |
| Isolation | A dedicated, hardware-isolated microVM ([isolation](https://docs.fly.io/sprites/index.md), checked December 2026). |
| Pause and persistence | Default idle suspension preserves processes and memory. Warm/cold stops discard processes; durable files survive. The host can move warm-stopped Sprites to cold automatically ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md), checked December 2026). |
| Price unit | Per-second usage expressed in CPU-hours, GB-hours memory, and GiB-hours hot/cold storage; cold storage includes saved suspend images ([rates](https://docs.fly.io/sprites/sprites-2/overview#pricing), checked December 2026). |
| Limitation | Ephemeral disks, more than 16 GiB RAM, or network policies on some hosts prevent suspension; those Sprites warm-stop instead ([eligibility](https://docs.fly.io/sprites/concepts/lifecycle.md), checked December 2026). |

Existing Sprites organizations create Sprites 1 until an admin opts into [Sprites 2](https://docs.fly.io/sprites/sprites-2/overview.md). In Sprites 1, warm pauses preserve processes, cold pauses discard them, and the transition is automatic ([Sprites 1 lifecycle](https://docs.fly.io/sprites/sprites-1/concepts/lifecycle.md), checked December 2026).

## Compare running and stopped costs

| Cost for this configuration | Platinum | E2B Hobby or Pro |
|---|---|---|
| 1 vCPU + 1 GiB RAM, one running hour | $0.0432 in compute | $0.0666 in compute: ($0.000014 + $0.0000045) × 3,600 ([pricing](https://e2b.dev/pricing), checked December 2026) |
| Sandbox disk | $0.000072 per provisioned GB-hour; a 10-GB disk adds $0.00072/hour | Default free disk: 10 GiB on Hobby; 20 GiB on Pro. Higher free-disk limits are documented ([billing](https://docs.e2b.dev/billing.md), checked December 2026) |
| Paused compute | No vCPU or RAM charge; disk still bills | No vCPU or RAM charge ([billing explanation](https://docs.e2b.dev/faq/calculate-sandbox-price.md), checked December 2026) |
| Starting credit | Add prepaid credits before creating a sandbox | Hobby includes $100 one-time usage credit ([pricing](https://e2b.dev/pricing), checked December 2026) |
| Plan charge | Prepaid metered usage | Hobby has no monthly plan fee; Pro adds $150/month before usage ([pricing](https://e2b.dev/pricing), checked December 2026) |

A Platinum 10-GB disk costs $0.00072/hour stopped or $0.00036/hour archived, normally after 7 days. Waiting while running still bills compute; [snapshots, volumes, and egress](/docs/billing#what-is-billed) bill separately. Configure [cleanup](/docs/sandboxes-auto-stop).

Calculate one Linux hour, six CPU-active minutes, then 24-hour disk retention. Exclude fees, credits, egress, and extra snapshots. Configurations differ; months assume 730 hours.

| Configuration | Session compute | Retained disk |
|---|---|---|
| Platinum, 1 vCPU / 1 GiB | $0.0432 | $0.01728 for 10 GB stopped |
| [Daytona Linux](https://www.daytona.io/pricing), 1 vCPU / 1 GiB / 10 GiB disk | $0.0666 | $0.01296, 5 billable GiB after 5 free; [stopped disk bills](https://www.daytona.io/docs/en/billing.md) (checked December 2026) |
| [Vercel Pro, iad1](https://vercel.com/docs/sandbox/pricing), 1 vCPU / 2 GB | $0.0552: $0.0128 active CPU + $0.0424 RAM | 10 GB snapshots: estimated $0.0263 under linear proration: 10 GB × $0.08/GB-month × 24/730 (checked December 2026) |

![Running bills vCPU, RAM and disk; stopped and archived bill disk at different rates; snapshots and volumes bill separately](/docs-media/e2b-alternative/billing-states.svg)

## Compare the execution and state model

| Requirement | Platinum | E2B | Modal Sandboxes |
|---|---|---|---|
| Isolate agent code | A [microVM](/docs/sandboxes) per sandbox | A Linux VM per sandbox ([docs](https://e2b.dev/docs), checked December 2026) | gVisor or VM runtime, subject to workload requirements; GPU Sandboxes require gVisor ([runtime guide](https://modal.com/docs/guide/runtime-and-platform), checked December 2026) |
| Keep a workspace between turns | Persistent by default; stop/start returns to the same sandbox, subject to [retention timers](/docs/sandboxes-auto-stop) | Pause normally saves files and memory; filesystem-only mode exists. A refused pause stays running. An unresponsive-guest pause can complete but require disk-only reboot. Retention is optional ([persistence](https://docs.e2b.dev/sandbox/persistence.md), checked December 2026) | Standard ephemeral timeout: 5 minutes by default, up to 24 hours. Private-alpha Persistent Sandboxes keep identity and files across sessions ([timeouts](https://modal.com/docs/guide/sandbox-lifecycle#timeouts), [persistence](https://modal.com/docs/guide/sandbox-persistence), checked December 2026) |
| Share durable files | [Volumes](/docs/volumes) mount into many sandboxes. Drive: live shared files; Disk: private copies sharing commits | E2B Volumes outlive sandboxes; E2B lists them as private beta ([docs](https://docs.e2b.dev/volumes.md), checked December 2026) | Sandboxes accept the named Images and Volumes used by Modal Functions ([docs](https://modal.com/docs/guide/sandbox), checked December 2026) |
| Keep interpreter variables | A named [code context](/docs/exec#keep-state-between-calls) keeps Python variables between `runCode` calls and returns rich results such as `image/png` | Code Interpreter keeps variables between calls and returns rich results such as charts ([docs](https://e2b.dev/docs), checked December 2026) | Interpreter-variable persistence is not established by the cited [Sandboxes guide](https://modal.com/docs/guide/sandbox) (checked December 2026) |

## Compare migration

Sources checked December 2026.

| Provider | Isolation | State after idle | Billing | Migration |
|---|---|---|---|---|
| [Platinum](/docs/sdk/e2b) | MicroVM | Conditional memory restore | Reserved compute | Supported E2B calls; test matrix differences |
| [Daytona](https://www.daytona.io/docs/en/sandboxes.md) | Container/VM | VM pause: memory; non-ephemeral container stop: files | Allocated resources | Provision from a VM snapshot; pause/resume the VM |
| [Modal](https://modal.com/docs/guide/sandbox-persistence) | gVisor/VM | Persistent: files; separate alpha: memory | Requested/used maximum | Persistent API: files; separate alpha snapshot: new sandbox with memory |
| [Vercel](https://vercel.com/kb/guide/migrate-from-e2b-to-vercel-sandbox) | MicroVM | Files, not processes | Active CPU, provisioned RAM | Replace SDK calls; export files |
| [Cloudflare](https://developers.cloudflare.com/sandbox/concepts/lifetime/) | MicroVM | Explicitly saved/restored snapshot files | Active CPU, provisioned RAM/disk | Implement snapshot save/restore |
| [Northflank](https://northflank.com/docs/v1/application/sandboxes/configure-and-manage-sandboxes.md) | Cloud: CPU microVM/GPU gVisor | Attached volumes only | Resource plan | Move retained files to volumes |
| [Sprites 2](https://docs.fly.io/sprites/sprites-2/sdks.md) | MicroVM | Suspension: memory; stops: durable disk only | Active usage and storage | Read files through exec/CLI; SDK gaps |

## Plan the E2B migration

For supported E2B SDK calls, set `E2B_API_KEY` to a Platinum key and `E2B_DOMAIN` to `e2b.sbx.platinum.dev`. The [matrix](/docs/sdk/e2b#compatibility-matrix) maps timeout to idle-stop minutes, not a wall-clock deadline. Reconnect replays retained buffered output, not a cursor; close stdin explicitly. Template builds, snapshots, volumes, and directory watching are unsupported. Native [`ttl_seconds`](/docs/sandboxes-auto-stop) deletes at the deadline; use idle-stop to retain the workspace.

For native SDK calls, follow the [migration guide](/docs/migrate-from-e2b). Test reconnects, output, and files.

| Existing assumption | Change for Platinum |
|---|---|
| Connecting resumes the workspace | `connect()` returns a handle. Call `start()` or `resume()` explicitly. |
| Code calls share Python variables | Pass a `context` name to `runCode()` (`run_code()` in Python). Without one, each call starts fresh. See [code interpreter](/docs/exec#keep-state-between-calls). |
| Command callbacks stream output | Use [managed processes](/docs/processes) for streaming instead of buffered `exec`. |
| E2B forks inherit volume mounts ([fork docs](https://docs.e2b.dev/sandbox/fork.md), checked December 2026) | Detach volumes before a Platinum disk fork, then mount the intended volume on the child. Volume data is separate from the sandbox disk snapshot. |

## When to pick E2B

Keep E2B for its existing memory-fork workflow: its [fork](https://docs.e2b.dev/sandbox/fork.md) captures filesystem and memory. The original pauses during capture and active connections drop (checked December 2026). Platinum [forks disk only](/docs/snapshots). Daytona [VM forks](https://www.daytona.io/docs/en/persistence.md) also preserve memory; Modal offers separate alpha [memory snapshots](https://modal.com/docs/guide/sandbox-snapshots#memory-snapshots) (checked December 2026).

E2B [Code Interpreter](https://e2b.dev/docs) retains variables and rich results (checked December 2026). Compare result types before switching.

## Related reading

- [Shared volume sandboxes](/blog/shared-volume-agent-sandboxes)
- [What a stopped sandbox keeps](/blog/stop-keeps-memory)
- [Cloudflare Sandbox alternatives](/blog/cloudflare-sandbox-alternatives)
- [Runloop alternatives](/blog/runloop-alternatives)

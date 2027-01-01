---
title: "Daytona alternative: run the Daytona SDK on Platinum microVMs"
sidebarTitle: vs Daytona
description: "Compare Daytona alternatives by SDK version, memory persistence, fork behavior and billing units before moving an AI code execution workload."
---

Daytona alternatives for AI code execution include Platinum (platinum.dev), E2B, Modal and Vercel Sandbox. Choose Platinum to keep supported **Daytona SDK 0.x** calls on hardware-isolated microVMs; its compatibility layer does not support SDK 2.x ([compatibility](/docs/sdk/daytona)).

For published base on-demand CPU and RAM rates, Platinum is cheaper: **2 vCPU and 4 GiB cost $0.108/hour**, versus roughly **$0.166/hour for one SMT-enabled Daytona v2 core and 4 GiB** ([Platinum billing](/docs/billing), [Daytona pricing](https://www.daytona.com/pricing), checked December 2026). This compares rates, not throughput or invoices: Daytona v2 bills the greater of guaranteed or used resources. Storage, region adjustments and credits change the bill ([v2 billing](https://www.daytona.com/docs/billing), checked December 2026).

Choose [E2B for code interpretation and rich results](https://docs.e2b.dev/code-interpreting/analyze-data-with-ai), [Modal for GPU Sandboxes on gVisor](https://modal.com/docs/guide/runtime-and-platform), or [Vercel Sandbox for workflows integrated with Vercel](https://vercel.com/docs/sandbox) (checked December 2026).

## Compare Platinum and Daytona v2

Daytona's [upgrade guide](https://www.daytona.io/docs/en/upgrade-to-v2/) calls v0 the current platform and v2 the next version. TypeScript SDK 2.x calls both through namespaces; Python needs the `v0-sdk` extra for v0, and Go 2.x calls only v2. Upgrading the package does not migrate sandboxes. Daytona v2 [Linux sandboxes](https://www.daytona.com/docs/linux-sandboxes) are VMs; [v0](https://www.daytona.io/docs/en/sandboxes.md) defaults to containers (checked December 2026).

| Decision | Platinum | Daytona v2 |
|---|---|---|
| Isolation | One [microVM per sandbox](/docs/sandboxes), using [Cloud Hypervisor on KVM](/blog/firecracker-vs-cloud-hypervisor) | Linux VM per sandbox, with its own kernel ([Linux sandboxes](https://www.daytona.com/docs/linux-sandboxes), checked December 2026) |
| Keep existing SDK calls | Supported Daytona **0.x** calls through a compatibility endpoint; SDK 2.x unsupported ([matrix](/docs/sdk/daytona)) | Native SDK 2.x, with `.v0` and `.v2` namespaces in Python and TypeScript ([upgrade guide](https://www.daytona.io/docs/en/upgrade-to-v2/), checked December 2026) |
| Keep memory between tasks | Stop/start can restore memory and processes. Check `restore: "memory"`; handle `"disk_only"` by restarting processes ([lifecycle](/docs/sandboxes-lifecycle#check-what-a-stop-kept)) | Create with `persistent: true`. Pause/resume keeps memory; stop/start boots from disk. Pause requires no attached volumes ([Linux settings](https://www.daytona.com/docs/linux-sandboxes), [lifecycle](https://www.daytona.com/docs/lifecycle), checked December 2026) |
| Branch a running agent | Fork copies disk only; the child cold-boots. Detach volumes first ([snapshots](/docs/snapshots)) | Linux fork copies memory by default. Source must be persistent, with no volumes attached ([fork](https://www.daytona.com/docs/lifecycle#fork), checked December 2026) |

Use a memory-preserving fork when a child must inherit a loaded interpreter or running server. Use a disk fork when each attempt should restart its processes from the same files.

## Compare other Daytona alternatives

| Alternative | Isolation | Migration choice |
|---|---|---|
| E2B | Firecracker microVMs ([security](https://docs.e2b.dev/faq/security-and-compliance), checked December 2026) | Use E2B's native SDK, or check Platinum's separate [E2B compatibility matrix](/docs/sdk/e2b) and [stock-SDK example](/blog/e2b-compatible-sandbox). |
| Modal | gVisor or a KVM microVM; the SDK chooses an appropriate runtime if unspecified. GPU Sandboxes require gVisor ([runtime guide](https://modal.com/docs/guide/runtime-and-platform), checked December 2026) | Use Modal's SDK; select the VM runtime explicitly when that boundary is required. |
| Vercel Sandbox | Firecracker microVM with a dedicated kernel ([security](https://vercel.com/docs/sandbox/concepts/security), checked December 2026) | Use Vercel's Sandbox SDK ([overview](https://vercel.com/docs/sandbox), checked December 2026). |

## Point Daytona SDK 0.x at Platinum

Create a Platinum [API key](/docs/api-keys), export it as `PT_TOKEN`, then install a documented tested release ([setup](/docs/sdk/daytona#setup)).

```sh
npm install @daytona/sdk@0.240.0
export DAYTONA_API_KEY="$PT_TOKEN"
export DAYTONA_API_URL=https://api.platinum.dev/api/daytona
```

Do not send a Platinum key through SDK 2.x. Platinum's [compatibility warning](/docs/sdk/daytona#setup), checked with 2.12.0, says that version ignores `DAYTONA_API_URL` and sends the key to Daytona Cloud.

![Daytona SDK 0.x routes supported calls to Platinum; SDK 2.x is outside the compatibility boundary](/docs-media/daytona-alternative/sdk-boundary.svg)

Run supported command and file calls; `snapshot` selects a Platinum template.

```ts
import { Daytona } from '@daytona/sdk';

const client = new Daytona();
const sandbox = await client.create({ snapshot: 'pt-base' });
const result = await sandbox.process.executeCommand('echo hello');
await sandbox.fs.uploadFile(Buffer.from('value'), '/tmp/value.txt');
console.log(result.result, String(await sandbox.fs.downloadFile('/tmp/value.txt')));
await client.delete(sandbox);
```

## Audit the compatibility gaps

The [compatibility matrix](/docs/sdk/daytona#compatibility-matrix) distinguishes partial support from unavailable APIs.

| Existing dependency | Plan before switching |
|---|---|
| Sessions | One shell per session keeps `cd` and `export`. Session command input (`sendSessionCommandInput`) returns `501`; use native [managed processes](/docs/processes) for interactive work. For a stateful interpreter instead, use [named Python contexts](/blog/code-interpreter-state). |
| PTY | Unavailable through the layer. Use native managed processes or the [terminal](/docs/terminal). |
| Inline image builds or snapshot registry | Inline `buildInfo` returns `501`. The layer does not host the snapshot registry. Build a native [template](/docs/templates), then select its name. |
| Volumes | Volumes at create are unsupported through the layer. Use native [volumes](/docs/volumes); choose Drive for live shared files or Disk for private copies that share commits. |
| Git, LSP or GUI automation | Unsupported through the layer. A workload depending on these SDK APIs is not an unchanged migration. |
| Secrets | The compatibility layer does not map Daytona secrets. Attach Platinum org [secrets](/docs/secrets) through the native API; the host injects them into allowed outbound request headers, not as raw values inside the guest. |

Unsupported operations on hosted layer routes return a typed `501`; services the layer does not host return `404` ([error behavior](/docs/sdk/daytona#compatibility-matrix)).

## Separate self-hosting from BYOC

Platinum documents the hosted Daytona 0.x [compatibility endpoint](/docs/sdk/daytona) and, separately, [self-hosting](/docs/self-hosting) its control plane and KVM hosts. The public self-hosting guide does not establish that the Daytona endpoint is available on that install. Daytona Enterprise BYOC runs sandboxes on customer infrastructure; it is not the same as operating a self-hosted control plane ([Enterprise BYOC](https://www.daytona.com/pricing), checked December 2026).

## Compare Daytona v2 billing units

Daytona v0 [billing](https://www.daytona.io/docs/en/billing.md) describes reserved vCPU, RAM and disk. Do not apply the v2 table below to a v0 workload (checked December 2026).

Daytona v2 figures below are its public **on-demand** rates for the AMD Zen 3 / Intel Ice Lake group, before regional adjustments. Its pricing page lists region selection at 1.15–2× base prices. Preemptible capacity has separate rates and can be reclaimed ([pricing](https://www.daytona.com/pricing), checked December 2026).

| Meter | Platinum | Daytona v2 on-demand |
|---|---|---|
| CPU | $0.0324 per **vCPU-hour** ([billing](/docs/billing)) | Displayed as $0.101 per **core-hour**. One core equals two vCPUs where SMT is available and enabled ([pricing](https://www.daytona.com/pricing), checked December 2026). |
| Memory | $0.0108 per GiB-hour ([billing](/docs/billing)) | $0.0162 per GiB-hour ([pricing](https://www.daytona.com/pricing), checked December 2026) |
| Disk and paused storage | $0.000072 per provisioned GB-hour while running or stopped; archived rate $0.000036. A 10-GB disk adds $0.00072/hour while running or stopped ([billing](/docs/billing)). | Ephemeral SSD is free. Persistent data beyond the base image, plus saved memory while paused, bills at $0.000108 per GiB-hour ([pricing](https://www.daytona.com/pricing), [v2 billing](https://www.daytona.com/docs/billing), checked December 2026). |
| Starting balance | Add prepaid credits before creating a sandbox ([billing](/docs/billing#add-credits)) | Personal organizations receive $100 for adding a card and $100 for verifying email ([pricing](https://www.daytona.com/pricing), checked December 2026). |

Do not treat one Daytona core as one Platinum vCPU or infer equal throughput from the unit conversion. Price the CPU type, region and storage your workload actually needs. Platinum snapshots, volumes and egress bill separately from sandbox compute and disk ([billing](/docs/billing)).

## When to pick Daytona

- Keep Daytona when your application uses SDK 2.x; Platinum's endpoint is for supported 0.x calls, not a 2.x migration ([Platinum compatibility](/docs/sdk/daytona)).
- Choose Daytona's Linux memory fork when a child must continue the parent's processes. Create the source as persistent and leave volumes detached ([fork](https://www.daytona.com/docs/lifecycle#fork), checked December 2026).
- Use Daytona v0 for its [Windows and GPU environments](https://www.daytona.io/docs/en/sandboxes.md). V2's [Windows](https://www.daytona.com/docs/windows-sandboxes) and [GPU](https://www.daytona.com/docs/gpu-sandboxes) pages say full support is coming soon. V2 [macOS](https://www.daytona.com/docs/macos-sandboxes) requires a reserved Mac (checked December 2026).
- Compare the personal-organization credits above before paying for a small trial.

## When to pick Platinum

- Keep a workload built around the supported Daytona 0.x command and file APIs, with a microVM for each agent. For parallel coding agents, measure [CLI installation separately from startup](/blog/coding-agent-start-times).
- Branch disk state while restarting processes deliberately, rather than inheriting the parent's memory. For stop/start instead, check [what a stopped sandbox keeps](/blog/stop-keeps-memory).
- Use [native volumes](/docs/volumes) when the application needs storage independent of a sandbox; the [shared-volume example](/blog/shared-volume-agent-sandboxes) explains live sharing versus private copies.

Start with the [Quickstart](/docs/quickstart), then test one workload against the compatibility matrix.

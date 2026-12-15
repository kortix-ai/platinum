---
title: "Vercel Sandbox alternative: Platinum vs Vercel Sandbox"
sidebarTitle: vs Vercel Sandbox
description: "Compare Platinum and Vercel Sandbox for agent code: microVM isolation, what stop keeps, forks of a running sandbox, session limits, billing and self-hosting."
---

Platinum is a Vercel Sandbox alternative for agents that must come back with their memory and running processes after a stop. Both run each sandbox in its own microVM. Pick Vercel Sandbox when your app already lives on Vercel, or when active-CPU billing suits a mostly idle agent.

This comparison is published by Platinum. Vercel facts link Vercel's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

## Compare the sandbox model

| | Platinum | Vercel Sandbox |
|---|---|---|
| Isolation | A Cloud Hypervisor microVM on KVM per sandbox ([Sandboxes](/docs/sandboxes)) | A Firecracker microVM per sandbox, with its own filesystem and network ([overview](https://vercel.com/docs/sandbox)) |
| Start | Under a second ([Quickstart](/docs/quickstart)) | Vercel says sandboxes start in milliseconds ([overview](https://vercel.com/docs/sandbox)) |
| Stop, then resume | The same sandbox comes back with memory and processes, where the host can save them ([lifecycle](/docs/sandboxes-lifecycle#check-what-a-stop-kept)) | A persistent sandbox saves its filesystem on stop, and a new session boots from it ([persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes)) |
| Snapshot | Disk of a running sandbox. The sandbox keeps running ([Snapshots](/docs/snapshots)) | Filesystem and installed packages. Taking one stops the sandbox ([snapshots](https://vercel.com/docs/sandbox/concepts/snapshots)) |
| Fork | Copies the disk as it is now. The source keeps running ([Snapshots](/docs/snapshots#fork-a-sandbox)) | Starts from the source's last saved snapshot, without unsaved changes from the running session ([SDK reference](https://vercel.com/docs/sandbox/sdk-reference)) |
| Session length | No maximum lifetime. Retention timers and `ttl_seconds` are opt-in ([Auto-stop & cleanup](/docs/sandboxes-auto-stop)) | 45 minutes on Hobby, 24 hours on Pro and Enterprise, per session ([pricing](https://vercel.com/docs/sandbox/pricing)) |
| Size | 1 to 16 vCPU, up to 32,768 MB RAM, up to 100 GB disk, within your tier ([limits](/docs/sandboxes#limits)) | Up to 8 vCPU and 16 GB on Pro, 32 vCPU and 64 GB on Enterprise; 64 GB disk ([pricing](https://vercel.com/docs/sandbox/pricing)) |
| Images | Templates from any Docker image, or from steps in code ([Templates](/docs/templates)) | Vercel managed images, or your OCI images in Vercel Container Registry ([overview](https://vercel.com/docs/sandbox)) |
| Shared files | A Drive is one live file system that many sandboxes read and write at once ([Volumes](/docs/volumes#pick-a-type)) | One sandbox writes to a drive at a time; others read it through drive snapshots ([snapshots](https://vercel.com/docs/sandbox/concepts/snapshots)) |
| Regions | `eu-west` and `us-east` ([Regions](/docs/regions)) | 19 regions ([pricing](https://vercel.com/docs/sandbox/pricing)) |
| Where it runs | Platinum's cloud, or self-hosted on KVM machines you control ([Self-hosting](/docs/self-hosting)) | Vercel's managed service ([overview](https://vercel.com/docs/sandbox)) |

## Keep memory across a stop

A Vercel persistent sandbox saves files when its session stops. Vercel suggests an `onResume` hook to restart background services ([persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes), checked December 2026). A Platinum stop saves memory and processes, so a dev server or a loaded interpreter is still there after `start`.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });

await sbx.stop({ waitForStopped: true });
// { id: "sbx_…", state: "stopped", memory_saved: true }
await sbx.start({ waitForRunning: true });
// { id: "sbx_…", state: "running", restore: "memory", ram_restored: true }
await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)

sbx.stop(wait_for_stopped=True)
# {'id': 'sbx_…', 'state': 'stopped', 'memory_saved': True}
sbx.start(wait_for_running=True)
# {'id': 'sbx_…', 'state': 'running', 'restore': 'memory', 'ram_restored': True}
sbx.delete()
```
```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox stop $SBX
pt sandbox start $SBX
pt sandbox rm $SBX
```
```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base"}' | jq -r .id)

curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"stopped","memory_saved":true}
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"running","restore":"memory","ram_restored":true,…}
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

Some stops save the disk only. Read `memory_saved` on the stop and `restore` on the start before you rely on a running process ([what a stop kept](/docs/sandboxes-lifecycle#check-what-a-stop-kept)). A Platinum fork or snapshot holds the disk only, like Vercel's.

## Compare the bill

The two products meter CPU differently. Vercel bills active CPU time and provisioned memory ([pricing](https://vercel.com/docs/sandbox/pricing), `iad1` rates, checked December 2026). Platinum bills the vCPU and RAM a running sandbox reserves, per second ([Billing](/docs/billing)).

| Meter | Platinum | Vercel Sandbox, Pro |
|---|---|---|
| CPU | $0.0324 per vCPU-hour, reserved | $0.128 per hour of active CPU |
| Memory | $0.0108 per GiB-hour | $0.0212 per GB-hour, provisioned |
| Snapshot storage | $0.0526 per GiB-month | $0.08 per GB-month |
| Egress | $0.04 per GiB | Included in Vercel's flat-rate CDN on Pro |
| Per create | None listed | $0.60 per million creations |

Take 2 vCPU and 4 GiB for one running hour. Platinum compute costs $0.108 at any CPU load. At Vercel's list rates, the same shape costs $0.11 at 10% CPU and $0.34 at full load. Vercel memory is in GB and Platinum's is in GiB, so treat the totals as estimates. Hobby includes a free monthly quota, and Pro usage first draws on a $20 monthly credit ([pricing](https://vercel.com/docs/sandbox/pricing)).

A stopped sandbox bills no compute on either side. Platinum still bills the stopped sandbox's disk. Vercel bills the automatic snapshot taken at each stop.

## When to pick Vercel Sandbox

- Your app already deploys on Vercel. Sandboxes authenticate with your project's OIDC token, with no extra key ([overview](https://vercel.com/docs/sandbox), checked December 2026).
- Your agent waits on model calls most of the time. Active-CPU billing then charges little for CPU while it waits.
- You need a region near users outside Europe and the US East. Vercel lists 19 regions ([pricing](https://vercel.com/docs/sandbox/pricing)).
- You want up to 32 vCPU and 64 GB in one sandbox on an Enterprise plan ([pricing](https://vercel.com/docs/sandbox/pricing)).
- You want static egress IPs and VPC peering through Vercel Secure Compute ([overview](https://vercel.com/docs/sandbox), checked December 2026).

## When to pick Platinum

- A stop must keep a running process, such as a dev server or a loaded Python kernel.
- A session must run longer than 24 hours without snapshot-and-resume code.
- Many sandboxes must write the same files at once, through a [Drive](/docs/volumes).
- You fork a sandbox mid-task and need the disk as it is now, while the source keeps running.
- You must run sandboxes on your own hardware. Platinum's source is public under the Elastic License 2.0, and the [self-hosted install](/docs/self-hosting) runs the same API and SDKs.
- Your code already uses the E2B SDK. Point it at Platinum with two environment variables ([E2B SDK compatibility](/docs/sdk/e2b)).

## Related reading

- [Agent sandbox comparison](/docs/compare/agent-sandboxes): see every provider on one table.
- [What a stopped sandbox keeps](/blog/stop-keeps-memory): follow a running process through stop and start.
- [Firecracker vs Cloud Hypervisor](/blog/firecracker-vs-cloud-hypervisor): compare the two virtual machine monitors.

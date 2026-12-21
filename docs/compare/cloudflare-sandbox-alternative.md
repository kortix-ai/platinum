---
title: "Cloudflare Sandbox alternative: Platinum vs Cloudflare"
sidebarTitle: vs Cloudflare Sandbox
description: "Compare Platinum and the Cloudflare Sandbox SDK on Containers: microVM isolation, what survives idle time, snapshots, session limits, pricing and where each runs."
---

Platinum is a Cloudflare Sandbox alternative for agents whose memory, processes and disk must outlive an idle period. Cloudflare's Sandbox SDK runs Linux code in Containers that a Worker controls. Pick Cloudflare when your application is already built on Workers and Durable Objects.

This comparison is published by Platinum. Cloudflare facts link Cloudflare's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

## Compare the sandbox model

| | Platinum | Cloudflare Sandbox SDK on Containers |
|---|---|---|
| Isolation | A Cloud Hypervisor microVM on KVM per sandbox ([Sandboxes](/docs/sandboxes)) | Each instance is a microVM with its own kernel and network ([platform details](https://developers.cloudflare.com/containers/platform-details/)) |
| Start | Under a second ([Quickstart](/docs/quickstart)) | Cloudflare says cold starts are often 1 to 3 seconds, depending on the image ([platform details](https://developers.cloudflare.com/containers/platform-details/)) |
| Who calls it | Any code with an API key: SDKs for TypeScript and Python, the `pt` CLI, or REST ([Sandboxes](/docs/sandboxes)) | Your Worker, through a Durable Object per instance ([Sandbox SDK](https://developers.cloudflare.com/sandbox/)) |
| Idle behavior | Stops after `auto_stop_minutes`, if you set it. A stopped sandbox keeps memory, processes and disk ([lifecycle](/docs/sandboxes-lifecycle)) | Stops when its inactivity timeout ends, up to 6 hours. Memory, processes and disk end with it ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/)) |
| Guaranteed run time | No maximum lifetime ([Auto-stop & cleanup](/docs/sandboxes-auto-stop)) | Cloudflare guarantees no set run time ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/)) |
| Snapshot | Disk snapshots, kept until you delete them ([Snapshots](/docs/snapshots)) | Filesystem snapshots in public beta. They expire 30 days after creation or last restore ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/)) |
| Fork | One call copies a running sandbox's disk into a new sandbox ([Snapshots](/docs/snapshots#fork-a-sandbox)) | Your application restores a snapshot into an instance ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/)) |
| Size | 1 to 16 vCPU, up to 32,768 MB RAM, up to 100 GB disk, within your tier ([limits](/docs/sandboxes#limits)) | Instance types from 1/16 vCPU to 4 vCPU, 12 GiB and 20 GB disk ([pricing](https://developers.cloudflare.com/containers/pricing/)) |
| Images | Templates from any Docker image, or from steps in code ([Templates](/docs/templates)) | An image you provide, built for `linux/amd64` ([platform details](https://developers.cloudflare.com/containers/platform-details/)) |
| Where it runs | Platinum's cloud, or self-hosted on KVM machines you control ([Self-hosting](/docs/self-hosting)) | Cloudflare's network ([Sandbox SDK](https://developers.cloudflare.com/sandbox/)) |

## Keep state through idle time

Cloudflare keeps disk and memory only while an instance runs. After it stops, only a snapshot or a mounted R2 bucket carries data forward ([lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/), checked December 2026). A restored snapshot brings back files, and processes start again.

A Platinum sandbox keeps its state when it stops. Set an idle timer, and let a request wake it again.

| Step | Platinum behavior |
|---|---|
| Idle for `auto_stop_minutes` | The sandbox stops, keeping memory and processes ([Auto-stop & cleanup](/docs/sandboxes-auto-stop)) |
| Stopped for `auto_archive_days` | The disk moves to cold storage at half the disk rate ([lifecycle](/docs/sandboxes-lifecycle#archive-a-sandbox)) |
| A request to a preview URL | Starts the stopped or archived sandbox ([lifecycle](/docs/sandboxes-lifecycle#turn-off-wake-on-preview)) |
| An API call with `resume` | Starts the sandbox, then runs the call ([lifecycle](/docs/sandboxes-lifecycle#resume-a-sandbox-on-a-call)) |

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create({
  template: "pt-base",
  auto_stop_minutes: 15,
  auto_archive_days: 1,
  auto_delete_days: 30,
});
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(
    template="pt-base",
    auto_stop_minutes=15,
    auto_archive_days=1,
    auto_delete_days=30,
)
```
```bash
# no CLI flags for the timers: use the SDK or cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","auto_stop_minutes":15,"auto_archive_days":1,"auto_delete_days":30}'
```

Some stops save the disk only. Read `memory_saved` and `restore` before you rely on a running process ([what a stop kept](/docs/sandboxes-lifecycle#check-what-a-stop-kept)).

## Compare the bill

Cloudflare Containers need the $5 per month Workers Paid plan. They bill active CPU, plus provisioned memory and disk, in 10 ms steps ([pricing](https://developers.cloudflare.com/containers/pricing/), checked December 2026). Platinum bills the vCPU and RAM a running sandbox reserves, per second ([Billing](/docs/billing)).

| Meter | Platinum | Cloudflare Containers |
|---|---|---|
| CPU | $0.0324 per vCPU-hour, reserved | $0.072 per vCPU-hour of active use |
| Memory | $0.0108 per GiB-hour | $0.009 per GiB-hour, provisioned |
| Disk | $0.000072 per GB-hour, also while stopped | $0.000252 per GB-hour, provisioned, while running |
| Egress | $0.04 per GiB | $0.025 per GB in North America and Europe, after 1 TB included |
| Included | None. A new org starts at $0 | 375 vCPU-minutes, 25 GiB-hours and 200 GB-hours each month |

Per-second prices above are multiplied by 3,600. Take Cloudflare's `standard-3` shape, 2 vCPU, 8 GiB and 16 GB, for one running hour. Platinum costs about $0.152. Cloudflare costs about $0.09 at 10% CPU and $0.22 at full load, before its plan fee. Cloudflare also bills Workers and Durable Objects usage separately ([pricing](https://developers.cloudflare.com/containers/pricing/)).

## When to pick Cloudflare Sandbox

- Your application already runs on Workers. A Worker then controls each sandbox and holds its credentials ([Sandbox SDK](https://developers.cloudflare.com/sandbox/), checked December 2026).
- Short tasks fit in an instance that ends when idle. You pay nothing to keep it, and a snapshot or R2 bucket carries the files.
- Some tasks need only JavaScript, Python or WebAssembly. Dynamic Workers run that code without a Linux instance ([Sandbox SDK](https://developers.cloudflare.com/sandbox/)).
- A small instance fits the work. Types start at 1/16 vCPU and 256 MiB ([pricing](https://developers.cloudflare.com/containers/pricing/)).
- Your traffic stays inside Cloudflare's included egress: 1 TB a month in North America and Europe ([pricing](https://developers.cloudflare.com/containers/pricing/)).

## When to pick Platinum

- A sandbox must keep memory and processes through idle time, not only files.
- A session must run for days with no hard stop.
- One sandbox needs more than 4 vCPU or 12 GiB.
- Code outside Cloudflare creates and drives sandboxes, through the SDKs, the CLI or REST.
- You must run sandboxes on your own hardware. Platinum's source is public under the Elastic License 2.0, and the [self-hosted install](/docs/self-hosting) runs the same API and SDKs.
- Your code already uses the E2B SDK. Point it at Platinum with two environment variables ([E2B SDK compatibility](/docs/sdk/e2b)).

## Related reading

- [Cloudflare Sandbox alternatives](/blog/cloudflare-sandbox-alternatives): follow a preview server through an idle stop.
- [Agent sandbox comparison](/docs/compare/agent-sandboxes): see every provider on one table.
- [What a stopped sandbox keeps](/blog/stop-keeps-memory): follow a running process through stop and start.

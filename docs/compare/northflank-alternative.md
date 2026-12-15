---
title: "Northflank sandbox alternative: Platinum vs Northflank"
sidebarTitle: vs Northflank
description: "Compare Platinum and Northflank sandboxes for agent code: microVM isolation, what pause keeps, snapshots and forks, GPUs, BYOC, and list prices."
---

Platinum is a Northflank sandbox alternative for agents that must pause and resume with memory, processes and disk intact. Northflank runs sandboxes as services on its application platform, in its cloud or yours. Pick Northflank for GPU sandboxes, lower list rates, or sandboxes beside your other Northflank services.

This comparison is published by Platinum. Northflank facts link Northflank's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

## Compare the sandbox model

| | Platinum | Northflank sandboxes |
|---|---|---|
| Isolation | A Cloud Hypervisor microVM on KVM per sandbox ([Sandboxes](/docs/sandboxes)) | MicroVMs for CPU sandboxes, gVisor for GPU sandboxes ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud)) |
| Start | Under a second ([Quickstart](/docs/quickstart)) | Northflank says boot times stay under a second ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud)) |
| Unit | A sandbox, created from a template ([Sandboxes](/docs/sandboxes)) | A deployment service running a container image ([sandboxes](https://northflank.com/docs/v1/application/sandboxes)) |
| Pause, then resume | `stop` keeps memory, processes and disk where the host can save them ([lifecycle](/docs/sandboxes-lifecycle#check-what-a-stop-kept)) | Pause ends running processes and terminal sessions. Ephemeral storage is lost; attached volumes survive ([manage sandboxes](https://northflank.com/docs/v1/application/sandboxes/configure-and-manage-sandboxes)) |
| Snapshot and fork | Disk snapshots, restore, clone and one-call fork of a running sandbox ([Snapshots](/docs/snapshots)) | Not documented on the sandbox pages checked |
| Resize | A stopped sandbox takes a new vCPU, memory and disk size; a running one can grow its disk ([Resize](/docs/sandboxes-resize)) | A plan change; ephemeral storage is lost ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud)) |
| GPU | Not generally available ([migration differences](/docs/migrate-from-modal)) | One or eight H100 or RTX PRO 6000 GPUs in GPU-enabled regions ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud)) |
| SDKs | TypeScript, Python, the `pt` CLI and REST; the E2B SDK through a compatibility layer ([E2B SDK compatibility](/docs/sdk/e2b)) | JavaScript and Python clients ([sandboxes](https://northflank.com/docs/v1/application/sandboxes)) |
| Where it runs | Platinum's cloud, or self-hosted on KVM machines you control ([Self-hosting](/docs/self-hosting)) | Northflank's cloud, or your AWS, GCP, Azure or other cloud ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud)) |

## Keep memory through a pause

A paused Northflank sandbox loses its processes and its ephemeral files. Only an attached volume carries files across ([manage sandboxes](https://northflank.com/docs/v1/application/sandboxes/configure-and-manage-sandboxes), checked December 2026). A stopped Platinum sandbox keeps its disk, and usually its memory and processes too.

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

Some stops save the disk only. Read `memory_saved` on the stop and `restore` on the start before you rely on a running process ([what a stop kept](/docs/sandboxes-lifecycle#check-what-a-stop-kept)).

## Compare the bill

Both bill CPU and memory per hour while a sandbox runs, and neither bills compute while it is paused or stopped. Northflank lists cloud rates on its [pricing page](https://northflank.com/pricing), checked December 2026. Platinum lists every rate on [Billing](/docs/billing).

| Meter | Platinum | Northflank cloud |
|---|---|---|
| CPU | $0.0324 per vCPU-hour | $0.01667 per vCPU-hour |
| Memory | $0.0108 per GiB-hour | $0.00833 per GB-hour |
| Persistent storage | Disk $0.0526 per GB-month; volumes $0.0599 per GiB-month | Persistent disk $0.11657 per GiB-month |
| Egress | $0.04 per GiB | $0.06 per GB; ingress is free |
| Free allowance | None. A new org starts at $0 | Up to $20 a month across 2 services, 2 jobs and 1 database |

Take 2 vCPU and 4 GiB for one running hour. Platinum compute costs $0.108. Northflank lists its `nf-compute-200` plan, 2 vCPU and 4 GB, at $0.06667 an hour. Northflank's compute is cheaper at list price. Count stored state too: a paused Northflank sandbox keeps files only on a billed volume.

On your own cloud, Northflank bills $0.02083 per node vCPU-hour, and your provider bills the machines ([pricing](https://northflank.com/pricing)). A self-hosted Platinum install runs on machines you control ([Self-hosting](/docs/self-hosting)).

## When to pick Northflank

- The agent needs a GPU. Northflank offers H100 and RTX PRO 6000 sandboxes ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud), checked December 2026). Platinum GPUs are not generally available.
- CPU and memory list rates decide the choice, and pause can drop processes.
- You want sandboxes in your own AWS, GCP or Azure account, managed by the vendor ([Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud)).
- Your services, jobs and databases already run on Northflank, and sandboxes should sit beside them ([pricing](https://northflank.com/pricing)).

## When to pick Platinum

- A pause must keep memory and running processes, not only files on a volume.
- You snapshot, roll back or fork a running sandbox in one call.
- Many sandboxes must write the same files at once, through a [Drive](/docs/volumes).
- You run the whole platform yourself. Platinum's source is public under the Elastic License 2.0, and the [self-hosted install](/docs/self-hosting) runs the same API and SDKs.
- Your code already uses the E2B SDK. Point it at Platinum with two environment variables ([E2B SDK compatibility](/docs/sdk/e2b)).

## Related reading

- [Agent sandbox comparison](/docs/compare/agent-sandboxes): see every provider on one table.
- [What a stopped sandbox keeps](/blog/stop-keeps-memory): follow a running process through stop and start.
- [Firecracker vs Cloud Hypervisor](/blog/firecracker-vs-cloud-hypervisor): compare the two virtual machine monitors.

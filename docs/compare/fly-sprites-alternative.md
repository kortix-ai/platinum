---
title: "Fly.io Sprites alternative: Platinum vs Sprites"
sidebarTitle: vs Fly.io Sprites
description: "Compare Platinum and Fly.io Sprites for persistent agent computers: what idle time keeps, checkpoints and forks, sizing, metering, and self-hosting."
---

Platinum is a Fly.io Sprites alternative for agents that must keep memory and processes through long idle periods, not only through short pauses. Both give each agent a persistent Linux computer in a hardware-isolated VM. Pick Sprites when usage-based metering and a fixed, generous size fit better than choosing sizes yourself.

This comparison is published by Platinum. Sprites facts link Fly.io's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

## Compare the sandbox model

| | Platinum | Fly.io Sprites |
|---|---|---|
| Isolation | A Cloud Hypervisor microVM on KVM per sandbox ([Sandboxes](/docs/sandboxes)) | A hardware-isolated VM per Sprite ([Sprites](https://fly.io/sprites)) |
| Short idle | Stops after `auto_stop_minutes`, if you set it, keeping memory and processes ([Auto-stop & cleanup](/docs/sandboxes-auto-stop)) | After about 30 idle seconds, a Sprite goes warm: suspended with memory intact ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md)) |
| Long idle | Stays stopped with memory until you start it. An archived sandbox also starts with its memory ([lifecycle](/docs/sandboxes-lifecycle#archive-a-sandbox)) | Later goes cold: disk only, and processes start fresh on wake ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md)) |
| Wake | A preview URL request or an API call with `resume` ([lifecycle](/docs/sandboxes-lifecycle#resume-a-sandbox-on-a-call)) | The next request. Fly.io lists 100 to 500 ms from warm and 1 to 2 s from cold ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md)) |
| Checkpoint | Snapshots of a running sandbox's disk; restore rolls the sandbox back ([Snapshots](/docs/snapshots)) | Filesystem checkpoints, taken automatically and on demand; restore replaces the whole filesystem ([working with Sprites](https://docs.fly.io/sprites/working-with-sprites.md)) |
| Fork | One call copies a running sandbox's disk into a new sandbox; the source keeps running ([Snapshots](/docs/snapshots#fork-a-sandbox)) | Not documented on the pages checked |
| Size | You choose 1 to 16 vCPU, up to 32,768 MB RAM, up to 100 GB disk, within your tier ([limits](/docs/sandboxes#limits)) | 8 vCPU and 100 GB, fixed; memory is managed by the platform ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md)) |
| Images | Templates from any Docker image, or from steps in code ([Templates](/docs/templates)) | Ubuntu 25.10 with common tools preinstalled ([working with Sprites](https://docs.fly.io/sprites/working-with-sprites.md)) |
| Where it runs | Platinum's cloud, or self-hosted on KVM machines you control ([Self-hosting](/docs/self-hosting)) | Fly.io's managed service ([Sprites](https://fly.io/sprites)) |

## Keep memory past the warm window

A warm Sprite keeps memory, and a cold one keeps only disk. The lifecycle page does not say when a Sprite goes cold ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md), checked December 2026). A Platinum sandbox keeps memory while stopped, and while archived, until you start it.

Some Platinum stops save the disk only. Read `memory_saved` on the stop and `restore` on the start before you rely on a running process ([what a stop kept](/docs/sandboxes-lifecycle#check-what-a-stop-kept)).

## Branch a running sandbox

A fork boots a new sandbox from the source's disk as it is now. The source keeps running. Use it to try several approaches from one prepared state.

```ts
const f = await sbx.fork();
```
```python
f = sbx.fork()
```
```bash
pt sandbox fork $SBX
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/fork" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","forked_from":"sbx_…","snapshot_id":"snap_…","state":"resuming",…}
```

The fork holds the disk, not memory or processes. It has the source's size and counts against your organization's total ([Snapshots](/docs/snapshots#fork-a-sandbox)).

## Compare the bill

Sprites bill CPU and memory only while a Sprite is active. Warm and cold Sprites bill no compute ([Sprites](https://fly.io/sprites), checked December 2026). Platinum bills the vCPU and RAM a running sandbox reserves, per second, and a stopped sandbox bills only disk ([Billing](/docs/billing)).

| Meter | Platinum | Fly.io Sprites |
|---|---|---|
| CPU | $0.0324 per vCPU-hour, reserved while running | $0.0385 per CPU-hour, while active |
| Memory | $0.0108 per GiB-hour, reserved while running | $0.021875 per GB-hour, while active |
| Disk | $0.0526 per GB-month of `disk_gb` you set, running or stopped | $0.000683 per GB-hour hot (about $0.50 per GB-month) and $0.000027 cold, on bytes written |
| Trial | A new org starts at $0; add credit | $1 trial credit for 7 days |

The meters measure different things, so compare your own usage. Platinum bills the size you set, whatever the load. Sprites charge for the storage you use, not a size you pick ([Sprites](https://fly.io/sprites)). A 10 GB Platinum disk costs about $0.53 a month. The same 10 GB on a hot Sprite costs about $5.

## When to pick Fly.io Sprites

- You want no sizing decisions. Every Sprite has 8 vCPU and 100 GB ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md), checked December 2026).
- Your agent sits idle often and wakes quickly. Warm Sprites bill no compute and wake in 100 to 500 ms ([lifecycle](https://docs.fly.io/sprites/concepts/lifecycle.md)).
- You want checkpoints with no code. Sprites checkpoint after continuous work, when idle, and on shutdown ([Sprites](https://fly.io/sprites)).
- You already run Fly Machines or Managed Postgres. The trial credit works across those products too ([Sprites](https://fly.io/sprites)).

## When to pick Platinum

- An agent must keep memory and processes through hours or days of idle time.
- You fork a running sandbox into parallel attempts in one call.
- Each sandbox needs a size you choose, from 1 vCPU, or a template built from your own Docker image.
- You must run sandboxes on your own hardware. Platinum's source is public under the Elastic License 2.0, and the [self-hosted install](/docs/self-hosting) runs the same API and SDKs.
- Your code already uses the E2B SDK. Point it at Platinum with two environment variables ([E2B SDK compatibility](/docs/sdk/e2b)).

## Related reading

- [Agent sandbox comparison](/docs/compare/agent-sandboxes): see every provider on one table.
- [What a stopped sandbox keeps](/blog/stop-keeps-memory): follow a running process through stop and start.
- [Firecracker vs Cloud Hypervisor](/blog/firecracker-vs-cloud-hypervisor): compare the two virtual machine monitors.

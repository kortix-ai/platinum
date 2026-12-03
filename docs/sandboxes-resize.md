---
icon: ArrowsOut
title: Resize a sandbox
sidebarTitle: Resize
description: Change the vCPU, memory and disk of a stopped sandbox, or grow the disk of a running one.
---

Resize a sandbox to change its vCPU, memory or disk after you create it. A stopped sandbox takes a new size of any kind. A running sandbox can only grow its disk.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });

await sbx.resize({ disk_gb: 3 });
// { state: "running", cpu: 1, ram_mb: 512, disk_gb: 3, applies_at: "now", … }
await sbx.stop({ waitForStopped: true });
await sbx.resize({ cpu: 2, ram_mb: 1024 });
// { state: "starting", cpu: 2, ram_mb: 1024, disk_gb: 3, … }
await sbx.waitRunning({ timeoutMs: 60_000 });
await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)

sbx.resize(disk_gb=3)
sbx.stop(wait_for_stopped=True)
sbx.resize(cpu=2, ram_mb=1024)
sbx.wait_running(timeout=60)
sbx.delete()
```

The disk grew while the sandbox ran. The vCPU and memory changed while it was stopped, and the sandbox booted again at the new size.

## Pick when to resize

| | Running sandbox | Stopped sandbox |
|---|---|---|
| Grow `disk_gb` | yes, in place | yes |
| Change `cpu` or `ram_mb` | no: stop it first | yes |
| Shrink `disk_gb` | no | no |
| Memory and processes | kept | lost: the sandbox cold-boots |
| State after the call | `running` | `starting`, then `running` |

## Grow the disk of a running sandbox

Grow the disk by passing a larger `disk_gb`. The sandbox keeps running, and its filesystem sees the new size when the call returns.

```ts
await sbx.resize({ disk_gb: 20 });
```
```python
sbx.resize(disk_gb=20)
```
```bash
pt sandbox resize $SBX --disk 20
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"disk_gb":20}'
# {"id":"sbx_…","state":"running","cpu":1,"ram_mb":512,"disk_gb":20,"applies_at":"now"}
```

The grow also adds a `disk_resized` [event](sandboxes-events.md).

## Change vCPU and memory

In the dashboard:

1. Stop the sandbox.
2. Open the sandbox and go to **Settings**.
3. Under **Resize**, set **vCPU**, **RAM (MiB)** and **Disk (GiB)**.
4. Click **Apply**.

Change vCPU and memory of a `stopped` sandbox by passing the new size.

```ts
await sbx.stop({ waitForStopped: true });
await sbx.resize({ cpu: 4, ram_mb: 8192 });
await sbx.waitRunning({ timeoutMs: 60_000 });
```
```python
sbx.stop(wait_for_stopped=True)
sbx.resize(cpu=4, ram_mb=8192)
sbx.wait_running(timeout=60)
```
```bash
pt sandbox stop $SBX
pt sandbox resize $SBX --cpu 4 --ram 8192
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" \
  -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cpu":4,"ram_mb":8192}'
# {"id":"sbx_…","state":"starting","cpu":4,"ram_mb":8192,"disk_gb":2,"host_id":"host_…"}
```

The sandbox boots again from its disk at the new size. Files are kept. Processes and memory from before the stop are gone. A `failed-start` sandbox can be resized the same way.

### When the resize fails

| Status | `code` | Cause |
|---|---|---|
| `409` | `sandbox_not_resizable` | The sandbox is running and you changed `cpu` or `ram_mb`. Stop it first. |
| `400` | `disk_shrink_unsupported` | `disk_gb` is smaller than now. A disk only grows. |
| `400` | `no_change` | The size you asked for is the current size. |
| `400` | `spec_over_tier_cap` | The size is over your tier's per-sandbox limit. |
| `409` | `disk_grow_unsupported` | The running sandbox cannot grow its disk in place. Stop it and resize. |
| `503` | `capacity` | Its host has no room for the new size now. Try again later. |

A failed resize leaves the sandbox at its old size.

## Limits

| Limit | Value |
|---|---|
| `cpu` | 1 to 16, at most your tier's limit |
| `ram_mb` | 256 to 32,768, at most your tier's limit |
| `disk_gb` | grows only, up to 100, at most your tier's limit |

See [Sandbox limits](billing.md#sandbox-limits) for each tier.

## Billing

A resized sandbox bills at its new size from the resize on. See [Billing](billing.md#sandboxes) for rates.

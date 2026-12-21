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
// { state: "running", disk_gb: 3, applies_at: "now", … }
await sbx.stop({ waitForStopped: true });
await sbx.resize({ cpu: 2, ram_mb: 1024 });
// { state: "starting", cpu: 2, ram_mb: 1024, … }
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

The disk grows while the sandbox runs. The vCPU and memory change while it is stopped, and the sandbox boots again at the new size.

## Pick when to resize

| | Running sandbox | Stopped sandbox |
|---|---|---|
| Grow `disk_gb` | yes, in place | yes |
| Change `cpu` or `ram_mb` | no, stop it first | yes |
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
# {"id":"sbx_…","state":"running","cpu":1,"ram_mb":512,"disk_gb":20,"host_id":"host_…","applies_at":"now"}
```

The grow also adds a `disk_resized` [event](sandboxes-events.md). Change `disk_gb` alone in this call: `cpu` and `ram_mb` need a stopped sandbox.

## Let the disk grow by itself

Set `disk_autogrow_max_gb` to let a running sandbox grow its own disk. When the disk passes 90% used, it grows by half, at least 10 GB, up to that size. Pass `0` to turn it off. It is off by default.

```ts
// sbx.resize() does not take this field: send the request directly
await client.request("POST", `/v1/sandboxes/${sbx.id}/resize`, { disk_autogrow_max_gb: 50 });
```
```python
# sbx.resize() does not take this field: send the request directly
client.request("POST", f"/v1/sandboxes/{sbx.id}/resize", json={"disk_autogrow_max_gb": 50})
```
```bash
pt api POST /v1/sandboxes/$SBX/resize -d '{"disk_autogrow_max_gb": 50}'
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"disk_autogrow_max_gb":50}'
# {"id":"sbx_…","state":"running","disk_gb":2,"disk_autogrow_max_gb":50,"applies_at":"now",…}
```

The size never passes your tier's per-sandbox disk limit. Each grow adds a `disk_resized` event and bills at the new size.

## Change vCPU and memory

In the dashboard:

1. Stop the sandbox.
2. Open the sandbox and go to **Settings**.
3. Under **Resize**, set **vCPU**, **RAM (MiB)** and **Disk (GiB)**.
4. Click **Apply**.

Stop the sandbox, then pass the new size.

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

The sandbox boots again from its disk at the new size. Files are kept. Processes and memory from before the stop are gone. You can resize a `failed-start` sandbox the same way, also at its current size, to boot it again from its disk.

## Limits

| Limit | Value |
|---|---|
| `cpu` | 1 to 16, or 64 with a GPU, at most your tier's limit |
| `ram_mb` | 256 to 32,768, or 262,144 with a GPU, at most your tier's limit |
| `disk_gb` | grows only, up to 100, at most your tier's limit |
| Template minimum | `cpu` and `ram_mb` cannot go below the template's own size |

See [Sandbox limits](billing.md#sandbox-limits) for each tier.

## Errors

| Status | `code` | Cause |
|---|---|---|
| `400` | `no_change` | The size you asked for is the current size. |
| `400` | `disk_shrink_unsupported` | `disk_gb` is smaller than now. A disk only grows. |
| `400` | `spec_below_minimum` | The size is below the minimum for any sandbox. The body names the `minimum`. |
| `400` | `below_template_minimum` | `cpu` or `ram_mb` is below the template's size. |
| `400` | `spec_over_tier_cap` | The size is over your tier's per-sandbox limit. The body names the `cap`. |
| `402` | `insufficient_credits` | Add credits, then resize. |
| `409` | `sandbox_not_resizable` | The sandbox is running and you changed `cpu` or `ram_mb`, or it is in another state. Stop it first. |
| `409` | `disk_grow_unsupported` | The running sandbox cannot grow its disk in place. Stop it and resize. |
| `409` | `operation_in_progress` | Another start or resize of the sandbox runs now. Read the sandbox, then try again. |
| `429` | `pool_exceeded` | The new size puts your organization over its running total. Stop other sandboxes. |
| `503` | `capacity` | Its host has no room for the new size now. Try again later. |

A failed resize leaves the sandbox at its old size.

## Billing

A resized sandbox bills at its new size from the resize on. See [Billing](billing.md#sandboxes) for rates.

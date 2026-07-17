---
icon: Database
title: Volumes
description: Persistent disks — create once, attach to sandboxes, keep data across sandbox lifecycles.
---

A volume is a persistent disk that outlives any sandbox. Create it once, attach it to a sandbox, and the data stays when the sandbox is gone. A volume attaches to one sandbox at a time.

A volume lives on one host. It attaches only to sandboxes on that host, and [snapshots and backups](snapshots.md) never capture volume data. If the host is lost, so is the volume.

## Create a volume

One synchronous call — it returns once the disk is ready.

```ts
import { Platinum } from "@platinum-dev/sdk";
const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });

const vol = await client.volumes.create({ size_gb: 10, sandbox_id: "sbx_01K…" });
```
```python
from platinum import Platinum
client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

vol = client.volumes.create(size_gb=10, sandbox_id="sbx_01K…")
```
```bash
pt volume create --size 10
curl -sS -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"size_gb": 10, "sandbox_id": "sbx_01K…"}'
```

| Field | Type | Default | Notes |
|---|---|---|---|
| `size_gb` | int 1–500 | `1` | Fixed after create |
| `mount_path` | string | `/mnt/data` | Where the guest mounts it |
| `sandbox_id` | string | — | Pin to that sandbox's host, and auto-attach if it's running |
| `host_id` | string | — | Pin to a host directly |

Omit both pins and the scheduler picks a ready host.

A new volume comes back `available`. Pass a `sandbox_id` for a running sandbox and it comes back `attached` — created and mounted in one call. If create fails, the volume is removed, so there is nothing to poll or clean up.

## Attach at sandbox create

Pass `volume_ids` and the sandbox is scheduled onto the volumes' host, each mounted at its own `mount_path` during boot.

```ts
const vol = await client.volumes.create({ size_gb: 10 });
const sbx = await client.sandboxes.create(
  { template: "pt-base", volume_ids: [vol.id as string] },
  { waitForRunning: true },
);
```
```python
vol = client.volumes.create(size_gb=10)
sbx = client.sandboxes.create(template="pt-base", volume_ids=[vol["id"]],
                          wait_for_running=True)
```

## Hot-attach to a running sandbox

Attach returns once the volume is mounted, about a second later.

```ts
await client.volumes.attach("vol_…", "sbx_01K…", { mountPath: "/mnt/cache" });
```
```python
client.volumes.attach("vol_…", "sbx_01K…", mount_path="/mnt/cache")
```
```bash
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/attach" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"sandbox_id": "sbx_01K…", "mount_path": "/mnt/cache"}'
```

Attachments survive `stop`/`start` — the volume comes back mounted. Deleting the sandbox (or a failed start) releases it back to `available`, data intact.

## Move data between sandboxes

To hand data to another sandbox, detach the volume and attach it to the other one on the same host. Detach flushes all writes to disk, so the next attach sees exactly what the last writer left.

## List, get, detach, delete

```ts
const vols = await client.volumes.list();
const one  = await client.volumes.get("vol_…");
await client.volumes.detach("vol_…");
await client.volumes.delete("vol_…");
const all  = await client.volumes.list({ includeDeleted: true });
```
```python
vols = client.volumes.list()
one  = client.volumes.get("vol_…")
client.volumes.detach("vol_…")
client.volumes.delete("vol_…")
all_ = client.volumes.list(include_deleted=True)
```
```bash
pt volume list
pt volume get vol_…
pt volume rm vol_…
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/detach" -H "Authorization: Bearer $PT_TOKEN" -d '{}'
```

Delete refuses while a volume is attached — detach first. Delete removes the data for good. The record is kept for `include_deleted` listings, but the data is not recoverable.

## Manage volumes in the dashboard

The [Volumes tab](https://platinum.dev/dashboard#volumes) lists volumes with live state and covers create, detach, and delete. The sandbox create form offers available volumes to attach. The tab appears only when volumes are enabled for your org.

## Limits and scopes

| | |
|---|---|
| State flow | `pending` → `available` ⇄ `attached` → `deleted` |
| Size | 1–500 GB, fixed at create |
| Attach model | One sandbox at a time, same host only |
| Isolation | Every endpoint is org-scoped — volumes outside your org are invisible |
| Feature gate | Volumes can be disabled per deployment; then every `/v1/volumes` route returns `404` |
| API key scopes | `volumes:read` / `volumes:write` — see [API keys](api-keys.md) |

| Status | When |
|---|---|
| `404` | Volume or sandbox not in your org — or volumes disabled for the deployment |
| `409` | Volume not `available`, sandbox not `running`, the two are on different hosts, or the volume is already attached |
| `207` | Create succeeded but auto-attach failed — the volume is `available`, and `auto_attach` says why. Call `/attach` when ready |
| `503` | No ready host to place the volume on |
| `504` | The volume operation didn't finish in time |

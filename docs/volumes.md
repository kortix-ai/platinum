---
icon: Database
title: Volumes
description: Persistent host-local disks — create once, attach to sandboxes, keep data across sandbox lifecycles.
---

A volume is a persistent disk that outlives any sandbox: create it once, attach it to a sandbox, and the data stays when the sandbox is gone. A volume attaches to one sandbox at a time.

Volumes are host-local. A volume attaches only to sandboxes on its own host, and [snapshots and backups](snapshots.md) capture the rootfs only — never volume contents. If the host is lost, the volume is lost with it.

## Create a volume

One synchronous call — the API waits while the host allocates and formats the disk.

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
| `sandbox_id` | string | — | Pin to that sandbox's host **and** auto-attach if it's running |
| `host_id` | string | — | Pin to a host directly |

Omit both pins and the scheduler picks a ready host.

Success returns `state: "available"`. On failure or timeout the row is removed — nothing to poll, no stuck `pending` volumes. With `sandbox_id` on a running sandbox the volume comes back `state: "attached"` instead — mounted in one call.

## Attach at sandbox create

Pass `volume_ids` and the sandbox is scheduled onto the volumes' host, each volume mounted at its own `mount_path` during boot.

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

Attach blocks until the volume is mounted (~1 s) and returns the guest device path.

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

A volume attaches to one sandbox at a time. To hand data over, detach, then attach elsewhere on the same host. Detach flushes every write down to the backing file, so the next attach sees exactly what the last writer left.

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

Delete refuses while attached — detach first.

Delete removes the backing file on the host. The record is soft-deleted (kept for `include_deleted` listings) but the data is not recoverable.

## Manage volumes in the dashboard

The [Volumes tab](https://platinum.dev/dashboard#volumes) lists volumes with live state and covers create (with an optional running-sandbox attach target), detach, and delete. The sandbox create form offers available volumes as attach options. The tab appears only when volumes are enabled for your org.

## Handle limits and errors

| | |
|---|---|
| Backing | sparse ext4 file on host-local NVMe (`/var/platinum/data/volumes/<id>.ext4`) — no object storage. Host disk is consumed only as data is actually written |
| Host locality | a volume lives on one host for its lifetime. Cross-host sandbox moves (an operator action) refuse sandboxes with attached volumes — detach first |
| Attach model | single-attach: one sandbox at a time, same host only |
| Guest mount | at `mount_path` (default `/mnt/data`), hot-plugged as a virtio-blk device (`/dev/vdb`, `/dev/vdc`, …) |
| Size | 1–500 GB, fixed at create |
| States | `pending` → `available` ⇄ `attached` → `deleted` |
| Detach flush | guest `sync` + unmount, then a host-side fsync of the backing file |
| Isolation | every endpoint is org-scoped — volumes are invisible and unattachable outside their org |
| Feature gate | `flags.volumes_enabled`, per deployment — off means every `/v1/volumes` route returns `404`. A per-org override additionally hides the dashboard tab (the API gate is deployment-wide only) |
| API key scopes | `volumes:read` / `volumes:write` — see [API keys](api-keys.md) |

| Status | When |
|---|---|
| `404` | volume or sandbox not in your org — or volumes disabled for the deployment |
| `409` | volume not `available` (attach or `volume_ids` at create), sandbox not `running`, volume and sandbox on different hosts, `volume_ids` spanning hosts, attach while attached (`attached_to` in the body), delete while attached (the holding `sandbox_id` in the body) |
| `207` | create succeeded but auto-attach failed — the volume is `available`, and `auto_attach: { ok: false, error_code, detail }` says why (`ATTACH_TIMEOUT`, `ATTACH_FAILED`, `SANDBOX_NOT_ELIGIBLE`). Call `/attach` when ready |
| `503` | no ready host to place the volume on |
| `504` | host agent didn't complete within 30 s |

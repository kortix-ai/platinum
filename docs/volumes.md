---
icon: Database
title: Volumes
description: Persistent disks that outlive sandboxes. Create a volume once, attach it, and keep the data.
---

A volume is persistent storage that outlives a sandbox. Platinum has two explicit products with intentionally different guarantees.

Volumes are feature-gated per org. Manage them in the [dashboard](https://platinum.dev/dashboard#volumes) or through the API.

## Choose a volume type

| Type | Backing | Best for | Constraints |
|---|---|---|---|
| **Local Volume** | host-local sparse ext4 over virtio-blk | databases and latency-sensitive single-sandbox state | host-pinned; one writable sandbox at a time; host loss loses the volume |
| **Shared Volume** | dedicated S3-compatible object namespace via host-side FUSE + virtio-fs | files, datasets, model weights, source, caches, and collaborative agents | portable and multi-attach, but not block storage or full POSIX/transactional semantics; never use for databases, SQLite, or lockfiles |

## Constraints

- Local Volumes attach to one sandbox at a time and only on their pinned host.
- Shared Volumes can attach to multiple sandboxes and hosts. Every attachment has its own mount path, optional confined `subpath`, and `rw` or `ro` mode.
- Concurrent Shared writes to the same file are last-writer-wins at object granularity. Cross-file operations are not transactional; visibility and durability depend on the object-FUSE cache. Use a single writer per path.
- Sandbox snapshots/backups retain attachment metadata, not volume contents. Use explicit volume snapshots for volume data.

## Create a volume

| Field | Type | Default | Notes |
|---|---|---|---|
| `name` | string | — | Required, unique case-insensitively per organization. Rename does not move data. |
| `type` | `local` \| `shared` | `local` | Choose behavior above. Shared is private beta per organization. |
| `size_gb` | int 1–500 | `1` | Local allocation size. For Shared it is an observable private-beta soft limit: direct uploads are admitted against it, but mounted writes are not yet a billing-grade hard quota. |
| `mount_path` | string | `/mnt/data` | Mount point inside the sandbox |
| `sandbox_id` | string | — | Place the volume on that sandbox's host; auto-attach if the sandbox runs |

The call is synchronous. It returns when the disk is ready. If create fails, the API removes the volume. There is nothing to poll or clean up.

A new volume returns in state `available`. Pass a `sandbox_id` for a running sandbox and it returns `attached`. Omit `sandbox_id` and the API picks the host.

```ts
import { Platinum } from "@platinum-dev/sdk";
const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });

const vol = await client.volumes.create({ name: "project-db", type: "local", size_gb: 10, sandbox_id: "sbx_01K…" });
```
```python
from platinum import Platinum
client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

vol = client.volumes.create("project-db", type="local", size_gb=10, sandbox_id="sbx_01K…")
```
```bash
pt volume create --name project-data --type shared --size 10
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"name":"project-data","type":"shared","size_gb":10}'
```

## Attach at sandbox create

Pass `volume_ids` at create. The scheduler places the sandbox on the volumes' host. Each volume mounts at its own `mount_path` during boot.

```ts
const vol = await client.volumes.create({ size_gb: 10 });
const sbx = await client.sandboxes.create(
  { template: "pt-base", volume_ids: [vol.id as string] },
  { waitForRunning: true },
);
```

## Explicit volume snapshots

Volume snapshots are separate from sandbox snapshots. A Shared snapshot first rejects active `rw` attachments, blocks direct mutations, copies `data/` into an S3 generation, then writes its manifest last. Only `ready` manifests are restorable. This is consistent only because writers are quiesced; it is not an atomic snapshot of concurrent writes.

```ts
const snapshot = await client.volumes.snapshots.create("vol_…");
await client.volumes.snapshots.restore("vol_…", snapshot.id);
```

Shared restore is quiesced but S3 has no multi-object atomic rename: an error is returned if the copy fails, never a fake success. Local Volume snapshots and restores currently return `409 local_snapshot_offline_capture_required` rather than pretending a live sparse ext4 file was captured safely; they require a detached, offline host capture primitive.

## Shared Volume file API and quota boundary

Use the direct file API while a Shared Volume is unmounted or mounted. Uploads stream through the control plane and require `Content-Length`; the API enforces the configured size against direct writes and reports `usage_bytes`/`object_count` after mutations. Direct mutations are serialized per volume so concurrent uploads cannot each reserve the same remaining capacity; callers receive `409` and retry when another mutation is active. Because FUSE mount writes bypass the control plane, `size_gb` is not a hard organization quota or billing meter yet.

```ts
// Byte-like bodies infer the length. A ReadableStream needs the known byte count
// so the API can reserve quota before it starts reading the stream.
await client.volumes.files.upload("vol_…", "datasets/train.jsonl", stream, {
  contentLength: datasetBytes,
  contentType: "application/jsonl",
});
const page = await client.volumes.files.list("vol_…", { path: "datasets" });
```

```python
# Bytes infer their length. Iterators and async iterators stay streaming when
# given the known length; the SDK never buffers them to discover it.
client.volumes.upload("vol_…", "datasets/train.jsonl", chunks(),
                      content_length=dataset_bytes,
                      content_type="application/jsonl")
```

```bash
# The CLI sends the local file as a stream; it does not read it all into memory.
pt volume files upload vol_… ./train.jsonl --path datasets/train.jsonl
pt volume files download vol_… datasets/train.jsonl ./train-copy.jsonl
```

Presigned **downloads** are supported. Presigned uploads are intentionally disabled during the private beta: they would bypass snapshot barriers and direct upload admission. Use the streaming upload API for now.
```python
vol = client.volumes.create(size_gb=10)
sbx = client.sandboxes.create(template="pt-base", volume_ids=[vol["id"]], wait_for_running=True)
```
```bash
# no CLI flag — use: pt api POST /v1/sandboxes -d '{"template":"pt-base","volume_ids":["vol_…"]}'
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-base", "volume_ids": ["vol_…"]}'
```

## Attach to a running sandbox

The sandbox must run on the volume's host. Attach returns when the volume is mounted.

Attachments survive `stop` and `start`. The volume comes back mounted. When you delete the sandbox, the volume returns to `available` with data intact. A failed start also releases the volume.

```ts
await client.volumes.attach("vol_…", "sbx_01K…", { mountPath: "/mnt/cache" });
```
```python
client.volumes.attach("vol_…", "sbx_01K…", mount_path="/mnt/cache")
```
```bash
pt volume attach vol_… --sandbox sbx_01K… --mount-path /mnt/cache
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/attach" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"sandbox_id": "sbx_01K…", "mount_path": "/mnt/cache"}'
```

## Move data between sandboxes

Detach the volume, then attach it to another sandbox on the same host. Detach flushes all writes to disk. The next attach sees exactly what the last writer left.

## List and get

Pass `includeDeleted` to include deleted volume records in the list.

```ts
const vols = await client.volumes.list();
const one  = await client.volumes.get("vol_…");
const all  = await client.volumes.list({ includeDeleted: true });
```
```python
vols = client.volumes.list()
one  = client.volumes.get("vol_…")
all_ = client.volumes.list(include_deleted=True)
```
```bash
pt volume list
pt volume get vol_…
```
```curl
# routes are listed in /docs/api — or use the SDK or CLI
```

## Detach

```ts
await client.volumes.detach("vol_…");
```
```python
client.volumes.detach("vol_…")
```
```bash
pt volume detach vol_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/detach" \
  -H "Authorization: Bearer $PT_TOKEN" -d '{}'
```

## Delete

Delete removes the data for good. The record stays for `include_deleted` listings, but the data is not recoverable. Delete fails while the volume is attached — detach first. Delete explicit snapshots before deleting a Shared Volume; snapshot generations are not part of sandbox backups.

```ts
await client.volumes.delete("vol_…");
```
```python
client.volumes.delete("vol_…")
```
```bash
pt volume rm vol_…
```
```curl
# route is listed in /docs/api — or use the SDK or CLI
```

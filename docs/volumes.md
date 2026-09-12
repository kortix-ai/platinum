---
icon: Database
title: Volumes
description: Keep data between sandboxes with Local and Shared Volumes.
---

A volume is persistent storage that outlives a sandbox. Use volumes for application data, datasets, model weights, and reusable files.

Manage volumes in the [dashboard](https://platinum.dev/dashboard#volumes) or through the API.

## Choose a volume type

| Type | Use it for | Sharing |
|---|---|---|
| **Local Volume** | Databases and application state that need fast disk access | One sandbox at a time, on the same host |
| **Shared Volume** | Datasets, model weights, source files, and files used by several sandboxes | Read-only access from multiple sandboxes across hosts |

Local Volumes stay on one host. Host loss also loses their data. Keep a separate backup of important files.

Shared Volumes support at most one writable attachment when write access is available for your organization. Read-only attachments can coexist with that writer.

The Shared Volumes created in this guide are not suitable for databases, SQLite, lockfiles, or package installations that require symlinks. They do not support file locking, hard links, atomic rename, or general random and append writes.

[Sandbox snapshots and backups](snapshots.md) do not include volume contents. Use [volume snapshots](#volume-snapshots) to save volume data.

### File locking does not work between sandboxes

`flock(2)` and `fcntl(F_SETLKW)` succeed inside a sandbox, and two sandboxes
holding a lock on the same file will **both** believe they hold it. The locks
are real on the filesystem itself — taken on a host they serialise correctly,
including between hosts — but they are not carried across the boundary where
the volume is re-exported into the sandbox, and each sandbox has its own
exporter. Nothing reports an error; the second lock is simply granted.

That makes locking worse than an unsupported feature: it looks like it works.
Use something that is genuinely shared instead — atomic `rename(2)`, exclusive
`O_EXCL` creation, or a lock held outside the sandboxes.

Concurrent appends are a separate question and are not affected: two sandboxes
appending to one file with `O_APPEND` were measured losing no lines. Overlapping
writes to the same byte range are still not merged.

## Create a volume

Choose a name and a volume type. Volume names must be unique within your organization, regardless of capitalization.

| Field | Default | Description |
|---|---|---|
| `name` | Required | Volume name |
| `type` | `local` | `local` or `shared` |
| `size_gb` | `1` | Capacity from 1–500 GiB, subject to your organization’s limits |
| `mount_path` | `/mnt/data` | Default directory for a Local Volume inside the sandbox |
| `sandbox_id` | — | Local only: create beside this sandbox and attach if it is running |

This example creates a Shared Volume for reusable files.

```ts
import { Platinum } from "@platinum-dev/sdk";
const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });

const volume = await client.volumes.create({
  name: "project-data", type: "shared", size_gb: 10,
});
```
```python
from platinum import Platinum
client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

volume = client.volumes.create("project-data", type="shared", size_gb=10)
```
```bash
pt volume create --name project-data --type shared --size 10
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"project-data","type":"shared","size_gb":10}'
```

Use `type: "local"` for a Local Volume. Set `sandbox_id` when you want to use it with an existing sandbox.

## Attach when creating a sandbox

Pass `volumes` with a volume ID and an absolute mount path. Use a different mount path for each volume.

For a Shared Volume, set `mode` to `ro` for read-only access. Set `subpath` to expose only a relative directory within the volume.

```ts
const sandbox = await client.sandboxes.create({
  template: "pt-base",
  volumes: [{ volume_id: "vol_…", mount_path: "/mnt/project", mode: "ro" }],
}, { waitForRunning: true });
```
```python
sandbox = client.sandboxes.create(
    template="pt-base",
    volumes=[{"volume_id": "vol_…", "mount_path": "/mnt/project", "mode": "ro"}],
    wait_for_running=True,
)
```
```bash
pt sandbox create --template pt-base --volume 'vol_…:/mnt/project::ro'
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template":"pt-base","volumes":[{"volume_id":"vol_…","mount_path":"/mnt/project","mode":"ro"}]}'
```

For Local Volumes, use `mode: "rw"`. Platinum places the sandbox on the volume’s host.

## Attach to a running sandbox

Use the sandbox ID and the directory where you want the volume mounted. A Local Volume requires a sandbox on the same host.

```ts
await client.volumes.attach("vol_…", "sbx_…", {
  mountPath: "/mnt/project", mode: "ro",
});
```
```python
client.volumes.attach("vol_…", "sbx_…", mount_path="/mnt/project", mode="ro")
```
```bash
pt volume attach vol_… --sandbox sbx_… --mount-path /mnt/project --mode ro
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/attach" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sandbox_id":"sbx_…","mount_path":"/mnt/project","mode":"ro"}'
```

A `200` response means the attachment is ready. A `202` response means it is still in progress. Check the volume’s attachments before using the mounted directory.

Attachments survive sandbox stops and starts. Deleting a sandbox keeps the volume data.

## Upload files to a Shared Volume

Use the file API when the volume is detached or mounted read-only. Uploads require a known content length; SDKs calculate it for byte and file bodies.

```ts
await client.volumes.files.upload(
  "vol_…", "datasets/train.jsonl",
  new TextEncoder().encode('{"text":"example"}\n'),
  { contentType: "application/jsonl" },
);
```
```python
client.volumes.upload(
    "vol_…", "datasets/train.jsonl", b'{"text":"example"}\n',
    content_type="application/jsonl",
)
```
```bash
pt volume files upload vol_… ./train.jsonl --path datasets/train.jsonl
```
```curl
curl -sS -X PUT "$PT_API_URL/v1/volumes/vol_…/files?path=datasets/train.jsonl" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/jsonl" \
  --data-binary @train.jsonl
```

Direct uploads have a default request limit of 128 MiB. Split larger datasets into smaller files.

A `409` response can mean another file operation is in progress. Wait for it to finish before retrying.

Shared Volumes support temporary download links. Direct uploads through presigned links are not supported.

## Volume snapshots

Volume snapshots save volume data separately from sandbox snapshots. These examples apply to Local Volumes and the Shared Volumes created in this guide.

Detach a Local Volume before creating or restoring its snapshot. For Shared Volumes, detach writable attachments before creating a snapshot.

```ts
const snapshot = await client.volumes.snapshots.create("vol_…");
```
```python
snapshot = client.volumes.create_snapshot("vol_…")
```
```bash
pt volume snapshots create vol_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/snapshots" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'
```

Shared snapshots support up to 10,000 files and directory entries. Long file paths can reduce this limit. Split larger datasets across volumes.

### Restore a snapshot

Restore replaces the volume’s current data. Save any changes you need before restoring. Detach all Shared Volume attachments before restoring.

Use the ID of a ready snapshot.

```ts
await client.volumes.snapshots.restore("vol_…", "vsnap_…");
```
```python
client.volumes.restore_snapshot("vol_…", "vsnap_…")
```
```bash
pt volume snapshots restore vol_… vsnap_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/snapshots/vsnap_…/restore" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'
```

If a Shared Volume restore fails, retry the same snapshot before writing new files.

## List volumes

```ts
const volumes = await client.volumes.list();
const volume = await client.volumes.get("vol_…");
```
```python
volumes = client.volumes.list()
volume = client.volumes.get("vol_…")
```
```bash
pt volume list
pt volume get vol_…
```
```curl
curl -sS "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/volumes/vol_…" -H "Authorization: Bearer $PT_TOKEN"
```

## Detach a volume

Close files and leave the mounted directory before detaching. If the volume is busy, stop the processes using it and retry.

For a Shared Volume, specify the sandbox and mount path to select an attachment.

```ts
await client.volumes.detach("vol_…", { sandboxId: "sbx_…", mountPath: "/mnt/project" });
```
```python
client.volumes.detach("vol_…", sandbox_id="sbx_…", mount_path="/mnt/project")
```
```bash
pt volume detach vol_… --sandbox sbx_… --mount-path /mnt/project
```
```curl
curl -sS -X POST "$PT_API_URL/v1/volumes/vol_…/detach" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sandbox_id":"sbx_…","mount_path":"/mnt/project"}'
```

After detaching, you can attach the volume to another sandbox. Local Volumes still require the same host.

## Delete a volume

Deleting a volume permanently removes its data. Detach all attachments first. Delete Local Volume snapshots before deleting their volume.

Deleting a Shared Volume also deletes its snapshots. Shared deletion can continue in the background; the volume remains in `deleting` state until it finishes.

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
curl -sS -X DELETE "$PT_API_URL/v1/volumes/vol_…" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Limits and errors

Your organization’s limits determine volume capacity, volume count, snapshots, and attachments per sandbox.

| Response | What to do |
|---|---|
| `403` | Check whether your organization has access to the requested volume operation. |
| `409` | Check attachment state, ongoing operations, or your volume count before retrying. |
| `413` | Reduce the requested size or upload size. Check your remaining capacity. |
| `429` | Wait before retrying; you have reached a request rate limit. |

A quota rejection on a writable Shared Volume can appear as a filesystem input/output error during write or sync.

Recursive directory deletion supports up to 10,000 entries per request. Delete smaller subdirectories if you reach this limit.

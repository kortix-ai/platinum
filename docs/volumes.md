---
icon: HardDrive
title: Volumes
sidebarTitle: Overview
description: Named file systems that outlive sandboxes. Mount one into one sandbox or many.
---

A volume is a named file system that outlives your sandboxes. Mount it into any sandbox in your organization to keep home directories, agent memory, datasets and build caches.

Manage volumes in the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes).

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const vol = await client.volumes.create("data");

const sbx = await client.sandboxes.create({ volumes: { "/data": vol } }, { waitForRunning: true });
await sbx.exec("echo hello > /data/hello.txt");
await sbx.delete();

console.log(await vol.files.readText("/hello.txt")); // hello
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
vol = client.volumes.create("data")

sbx = client.sandboxes.create(volumes={"/data": vol}, wait_for_running=True)
sbx.exec("echo hello > /data/hello.txt")
sbx.delete()

print(vol.files.read_text("/hello.txt"))  # hello
```

The sandbox is gone and the file is still on the volume. Mount `data` into the next sandbox to continue.

## Pick a type

A volume is shared unless you ask for a block volume. The type is fixed at create.

| | **Shared** (default) | **Block** |
| --- | --- | --- |
| What a mount sees | One live file system. Every mount sees each write. | Its own copy. Changes move between mounts as commits. |
| Many writers | Yes | Yes. Commits merge file by file. |
| Locks across sandboxes | `flock`, POSIX `fcntl` and OFD locks | No. Locks hold inside one sandbox. |
| History, tags, restore, fork | Yes | Yes |
| Create it from | dashboard, SDK, CLI, MCP, API | SDK, CLI, MCP or API, with `type: "block"` |

Pick **shared** when sandboxes work on the same files at the same time. Pick **block** when each sandbox works on its own copy and publishes changes when it is ready.

## Create a volume

Create a volume by name. `open` returns the volume, and creates it first if it doesn't exist.

1. Open the **Volumes** tab and click **New volume**.
2. Enter a **Name**.
3. Click **Create volume**.

```ts
const vol = await client.volumes.create("models");
const data = await client.volumes.open("data"); // get it, or create it
const builds = await client.volumes.create("builds", { type: "block" });
```
```python
vol = client.volumes.create("models")
data = client.volumes.open("data")  # get it, or create it
builds = client.volumes.create("builds", type="block")
```
```bash
pt vol create models
pt vol create builds --type block
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "models"}'
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "builds", "type": "block"}'
curl -X PUT "$PT_API_URL/v1/volumes/data" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'
```

## Mount a volume

Mount a volume by passing `volumes` at sandbox create, keyed by mount path. Mount one folder with `subdir`, and stop writes with `readOnly`.

```ts
const users = await client.volumes.open("users");
const models = await client.volumes.get("models");
const sbx = await client.sandboxes.create({
  volumes: {
    "/home/app": users.subdir("/users/42"),
    "/models": models.readOnly(),
  },
}, { waitForRunning: true });
```
```python
users = client.volumes.open("users")
models = client.volumes.get("models")
sbx = client.sandboxes.create(
    volumes={
        "/home/app": users.subdir("/users/42"),
        "/models": models.read_only(),
    },
    wait_for_running=True,
)
```
```bash
pt sandbox create -v users:/home/app:subdir=/users/42 -v models:/models:ro
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"volumes": {
        "/home/app": {"volume": "users", "subdir": "/users/42"},
        "/models": {"volume": "models", "read_only": true}}}'
```

The mounts are in place before your first command runs.

### Start the sandbox when a mount fails

By default, a mount that fails fails the create. Mark a mount optional to start the sandbox without it. Platinum retries the mount and attaches it when it can.

```ts
volumes: { "/team": team.subdir("/team").optional() }
```
```python
volumes={"/team": team.subdir("/team").optional()}
```
```bash
# No CLI flag for an optional mount. Use the SDK or the API.
```
```curl
"volumes": {"/team": {"volume": "team", "subdir": "/team", "required": false}}
```

The `sandbox.volume_mount_updated` webhook fires each time the mount's state changes.

### Attach to a running sandbox

```ts
const mount = await sbx.volumes.attach("/scratch", await client.volumes.open("scratch"));
await sbx.volumes.detach("/scratch");
```
```python
mount = sbx.volumes.attach("/scratch", client.volumes.open("scratch"))
sbx.volumes.detach("/scratch")
```
```bash
pt vol attach $SBX scratch:/scratch
pt vol detach $SBX:/scratch
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/_" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"volume": "scratch", "mount_path": "/scratch"}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID" -H "Authorization: Bearer $PT_TOKEN"
```

On a block volume, `detach` commits first. Pass `commit: false` to drop the uncommitted changes.

## Share a volume across sandboxes

Share a volume by mounting the same shared volume in each sandbox. Every mount reads and writes the same files.

```ts
const team = await client.volumes.create("team");
const workers = await Promise.all([1, 2, 3].map(() =>
  client.sandboxes.create({ volumes: { "/team": team } }, { waitForRunning: true })));

await workers[0].exec("echo ready > /team/status");
console.log((await workers[1].exec("cat /team/status")).stdout); // ready
```
```python
team = client.volumes.create("team")
workers = [client.sandboxes.create(volumes={"/team": team}, wait_for_running=True) for _ in range(3)]

workers[0].exec("echo ready > /team/status")
print(workers[1].exec("cat /team/status").stdout)  # ready
```

What every mount of a shared volume can count on:

- **Close-to-open.** After a writer closes a file, every later `open` on any sandbox sees the new contents.
- **Locks.** `flock`, POSIX `fcntl` and OFD locks hold across every mount. Locks of a sandbox that stops answering expire with its lease.
- **Writer limit.** A shared volume takes a fixed number of live read/write mounts. Read-only mounts and stopped sandboxes do not count.

## Commit and pull a block volume

Each mount of a block volume is a private copy. A commit publishes the mount's changes, and a pull brings in other mounts' commits.

A block mount commits on its own in the background. It also takes in other mounts' commits on its own, file by file. Force a commit when the next step needs your changes in the volume now:

```ts
const mount = sbx.volumes.get("/data");
await mount.commit();
await mount.pull();
```
```python
mount = sbx.volumes.get("/data")
mount.commit()
mount.pull()
```
```bash
pt vol commit $SBX:/data
pt vol pull $SBX:/data
# Inside the sandbox, name the mount path only: pt vol commit /data
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/commit" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/pull" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

When two mounts change the same file, the newer write wins the whole file. The other version stays beside it as a conflict copy, such as `notes (conflict …).txt`.

The `sync_mode` field is deprecated: the API accepts it and ignores it. A volume made before keeps its old behaviour until Platinum converts it.

## Convert a volume between block and shared

A block volume in `drive` sync mode can become a shared volume in place. It keeps its id, name, size and mount paths, and running sandboxes switch to the shared volume without a restart. Its history stays: earlier commits still read, restore and fork.

The move runs in the background. Check first with a dry run, then start it and read its state:

```ts
const vol = await client.volumes.get("data");
await vol.convert("shared", { dryRun: true });
await vol.convert("shared");
const run = await vol.conversion(); // { state: "running" | "done" | "interrupted", result, detail, type }
```
```python
vol = client.volumes.get("data")
vol.convert("shared", dry_run=True)
vol.convert("shared")
run = vol.conversion()  # {"state": "running" | "done" | "interrupted", "result", "detail", "type"}
```
```bash
pt vol convert data shared --dry-run
pt vol convert data shared --wait
pt vol convert data            # the latest conversion
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/convert" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{"to": "shared"}'
curl "$PT_API_URL/v1/volumes/data/convert" -H "Authorization: Bearer $PT_TOKEN"
```

When `state` is `done`, `result` says how it ended:

| `result` | Meaning |
| --- | --- |
| `converted` | The volume is shared now. `live_mounts` sandboxes switched; `pause_ms` is how long writes under the mount path were refused (`EPERM`) during the switch. No write is lost. |
| `busy` | A running sandbox held the mount, such as a process with a file or its working directory there. The volume is still block. Start the move again once that sandbox is stopped. |
| `blocked`, `failed` | The volume is still block. `detail` says why. |

`interrupted` means the control plane running the move stopped. The volume is unchanged; start the move again and it carries on from what it already copied.

A shared volume converts to block the same way, with `"block"` as the target (`vol.convert("block")`, `pt vol convert data block`): one converted from block goes back to its block history, with what changed while it was shared written onto it, and one created shared gets a new block history holding its files. Running sandboxes get a block mount back at the same path. A block volume keeps each file's bytes, permission bits and modification time. Symbolic links are copied. Hard-linked files and unsupported entries block conversion. Extended attributes and ownership are not guaranteed. A volume larger than the organization's largest block volume is refused (`too_large`).

After a move to shared:

- The volume follows the shared volume rules above, such as the writer limit.
- It bills at the same rate on what the shared volume stores. The history kept from its block days is not billed.
- A volume with its own `retention` cannot move: shared volumes keep history on the default policy.

## Delete a volume

Delete a volume by name. Detach it from every sandbox first.

> **Warning:** Deleting a volume deletes its history and its tags. You cannot restore it.

```ts
await client.volumes.delete("data");
```
```python
client.volumes.delete("data")
```
```bash
pt vol delete data
```
```curl
curl -X DELETE "$PT_API_URL/v1/volumes/data" -H "Authorization: Bearer $PT_TOKEN"
```

## Limits

Some limits depend on your tier. `pt vol limits` shows your organization's values and usage.

| Limit | Value |
| --- | --- |
| Name | 1 to 63 letters, digits, `.`, `_` or `-`, starting with a letter or digit |
| Volumes per organization | Depends on your tier: `max_volumes` (`null` is no limit) |
| Size of one volume | Depends on your tier: `max_bytes_per_volume` |
| Stored data per organization, history included | Depends on your tier: `max_stored_bytes` |
| Stored data of one volume, history included | 4 x its size. A `never_expire` volume: the larger of 400 GiB and 4 x its size, or its `max_stored_bytes` when that is smaller (see [Keep every version](volumes-history.md#keep-every-version)) |
| Block volume mounts per sandbox | 8 |
| Mounts per sandbox, any type | 64 |
| Live read/write mounts of one shared volume | Fixed per volume |

A full volume behaves like a full disk inside the sandbox. The limits of the files API and the S3 API are on [Volume files and S3](volumes-files.md#limits).

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `volume_not_found` | 404 | No volume has that name in this organization. |
| `volume_exists` | 409 | The name is taken. |
| `volume_busy` | 409 | The volume is mounted. Detach it first. |
| `retention_mismatch` | 409 | An open named a `retention` other than the existing volume's. Change it with `PATCH`, or open without it. |
| `sandbox_not_running` | 409 | Attach, commit and pull need a running sandbox. |
| `sharedfs_writers_full` | 409 | The shared volume is at its limit of live read/write mounts. Mount it read-only, or retry when a mount ends. |
| `template_lacks_shared_volume_support` | 409 | The template is too old to mount a shared volume. Build a new template from any image (see [Templates](templates.md)). |
| `template_lacks_volume_support` | 409 | The template is too old to mount volumes. Build a new template. |
| `quota_exceeded` | 403 | A limit was hit. `limit` names it, with `max` and `used`. |
| `sharedfs_unsupported` | 422 | The call works on block volumes only. |
| `sharedfs_unavailable` | 503 | Shared volumes are unavailable now. Retry, or create a block volume. |
| `already_shared` | 409 | Move to shared: the volume is already shared. |
| `not_drive_mode` | 409 | Move to shared: only a `drive` sync mode volume moves. Set `sync_mode` to `drive` with `PATCH` first. |
| `own_retention` | 409 | Move to shared: the volume has its own `retention`. Set it to `null` with `PATCH` first. |
| `temporary_volume` | 409 | Move to shared: a temporary volume cannot move. |
| `root_disk` | 409 | Move to shared: a sandbox's root disk cannot move. |
| `exclusive_mount` | 409 | Move to shared: an exclusive mount holds the volume. Detach it first. |
| `guest_cannot_share`, `host_cannot_share` | 409 | Move to shared: a sandbox mounting the volume runs a template or host that cannot mount a shared volume. `error` names it. |
| `already_block` | 409 | Convert to block: the volume is already block. |
| `too_large` | 409 | Convert to block: the shared volume holds more than the organization's largest block volume takes. |
| `block_head_gone` | 409 | Convert to block: the block version the volume was converted from is gone. |
| `convert_in_progress` | 409 | A conversion of this volume is running, either way. Read it with `GET …/convert`. |
| `volume_not_ready` | 503 | Move to shared: the volume is still being created. Retry. |

The SDKs raise a matching error class, such as `VolumeBusyError` and `QuotaExceededError`.

## Billing

A volume bills for the data it stores, its history included, until you delete it. See [Billing](billing.md) for the rate and how Platinum measures it.

## See also

- [Volume files and S3](volumes-files.md): read and write files without a sandbox, use any S3 client, sync a bucket
- [Mount a volume on your machine](volumes-mount.md): a volume as a folder on Linux or macOS
- [Volume history](volumes-history.md): browse versions, tag, restore and fork
- [Snapshots](snapshots.md): point-in-time copies of a sandbox's own disk
- [CLI](cli.md): every `pt vol` command

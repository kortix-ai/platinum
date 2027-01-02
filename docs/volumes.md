---
icon: HardDrive
title: Volumes
sidebarTitle: Overview
description: A shared drive for your agents. Files outlive the sandbox, every change is a version you can restore, and each volume is also an S3 bucket.
---

A volume is a shared drive for your agents. Its files outlive the sandbox, every change is saved as a version you can restore, and each volume is also an S3 bucket.

Mount one volume into one sandbox or many. Read and write its files with no sandbox running.

## Quickstart

Write a file from a sandbox, delete the sandbox, then read the file from the volume.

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
```bash
pt vol create data
SBX=$(pt sandbox create -v data:/data -q)
pt sandbox exec "$SBX" 'echo hello > /data/hello.txt'
pt sandbox rm "$SBX"

pt vol cat data:/hello.txt   # hello
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data"}'
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"volumes": {"/data": {"volume": "data"}}}' | jq -r .id)
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": "echo hello > /data/hello.txt"}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"

curl "$PT_API_URL/v1/volumes/data/files/content?path=/hello.txt" -H "Authorization: Bearer $PT_TOKEN"   # hello
```

The sandbox is gone and the file stays on the volume. Mount `data` into the next sandbox to continue.

Manage volumes in the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes).

## What a volume gives you

| You want to | Use | Page |
| --- | --- | --- |
| Keep files when a sandbox is deleted | Mount the volume at sandbox create | [Mount a volume](#mount-a-volume) |
| Let many sandboxes work on the same files | A Drive, mounted in each sandbox | [Share a volume](#share-a-volume-across-sandboxes) |
| Read and write files with no sandbox | The files API, `pt vol cp` | [Volume files](volumes-files.md) |
| Undo a change | Versions, tags and `restore` | [Volume history](volumes-history.md) |
| Try a change on a copy | `fork` | [Branches](volumes-branches.md) |
| Use the AWS CLI, boto3 or another S3 client | The S3 API | [S3 API](volumes-s3.md) |
| Copy an S3, R2 or GCS bucket in and out | A connected bucket | [Bring your own bucket](volumes-buckets.md) |
| Edit files on your laptop | `pt vol mount` | [Mount on your machine](volumes-mount.md) |

A volume holds files that outlive sandboxes. To save a sandbox's own disk, take a [snapshot](snapshots.md).

## Pick a type

A volume is a **Drive** or a **Disk**. A create without `type` makes a Drive, or a Disk where Drives are unavailable. The type is fixed at create; [convert](#convert-between-a-disk-and-a-drive) to change it.

- **Drive**: one live file system that many sandboxes read and write at once.
- **Disk**: a private copy in each sandbox, with changes shared as commits.

| | **Drive** (default) | **Disk** |
| --- | --- | --- |
| `type` in the API | `sharedfs` | `block` |
| What a mount sees | One live file system. Every mount sees each write. | Its own copy. Changes move between mounts as commits. |
| Many writers | Yes | Yes. Commits merge file by file. |
| Locks across sandboxes | `flock`, POSIX `fcntl` and OFD locks | No. Locks hold inside one sandbox. |
| [History, tags, restore](volumes-history.md), [branches](volumes-branches.md) | Yes | Yes |
| Create it from | dashboard, SDK, CLI, MCP, API | SDK, CLI, MCP or API, with `type: "block"` |

Pick a **Drive** when sandboxes work on the same files at the same time. Pick a **Disk** when each sandbox works on its own copy and publishes changes when it is ready.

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
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data", "if_exists": "open"}'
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
const team = await client.volumes.open("team");
const sbx = await client.sandboxes.create({ volumes: { "/team": team.optional() } }, { waitForRunning: true });
```
```python
team = client.volumes.open("team")
sbx = client.sandboxes.create(volumes={"/team": team.optional()}, wait_for_running=True)
```
```bash
# The CLI has no flag for an optional mount. Use the SDK or the API (cURL tab).
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"volumes": {"/team": {"volume": "team", "required": false}}}'
```

The `sandbox.volume_mount_updated` webhook fires each time the mount's state changes.

### Attach to a running sandbox

Attach a volume at a mount path, and detach it by the same path.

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
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/volumes/%2Fscratch" -H "Authorization: Bearer $PT_TOKEN"
```

Name a mount by its path (URL-encoded in the API) or its `vm_` id. On a Disk, `detach` commits first. Pass `commit: false` (`--no-commit`, `?commit=false`) to drop the uncommitted changes.

If a write to the folder fails with `EPERM` after a detach, run `chattr -i /scratch` as root in the sandbox (package `e2fsprogs`). The folder can stay closed when the volume was [converted](#convert-between-a-disk-and-a-drive) while mounted, or when you detached a Drive from a stopped sandbox. The answer to the detach then names the command in `note`.

## Share a volume across sandboxes

Share a volume by mounting the same Drive in each sandbox. Every mount reads and writes the same files.

```ts
const team = await client.volumes.create("team");
const [a, b] = await Promise.all([1, 2].map(() =>
  client.sandboxes.create({ volumes: { "/team": team } }, { waitForRunning: true })));

await a.exec("echo ready > /team/status");
console.log((await b.exec("cat /team/status")).stdout); // ready
```
```python
team = client.volumes.create("team")
a, b = [client.sandboxes.create(volumes={"/team": team}, wait_for_running=True) for _ in range(2)]

a.exec("echo ready > /team/status")
print(b.exec("cat /team/status").stdout)  # ready
```
```bash
pt vol create team
A=$(pt sandbox create -v team:/team -q)
B=$(pt sandbox create -v team:/team -q)
pt sandbox exec "$A" 'echo ready > /team/status'
pt sandbox exec "$B" 'cat /team/status'   # ready
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "team"}'
new_sandbox() {
  curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
    -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
    -d '{"volumes": {"/team": {"volume": "team"}}}' | jq -r .id
}
A=$(new_sandbox); B=$(new_sandbox)
curl -X POST "$PT_API_URL/v1/sandboxes/$A/exec" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": "echo ready > /team/status"}'
curl -X POST "$PT_API_URL/v1/sandboxes/$B/exec" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": "cat /team/status"}'
# {"result":{"ok":true,"stdout":"ready\n","exit_code":0}}
```

What every mount of a Drive can count on:

| Guarantee | What it means |
| --- | --- |
| Close-to-open | After a writer closes a file, every later `open` on any sandbox sees the new contents. |
| Locks | `flock`, POSIX `fcntl` and OFD locks hold across every mount. The locks of a sandbox that stops answering expire with its lease. |
| Writer limit | A Drive takes 10,000 live read/write mounts by default. Read-only mounts and stopped sandboxes do not count. |

## Commit and pull a Disk

Each mount of a Disk is a private copy. A commit publishes the mount's changes, and a pull brings in other mounts' commits.

A Disk mount commits in the background, and takes in other mounts' commits file by file. Force a commit when the next step needs your changes in the volume now.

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
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/%2Fdata/commit" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/%2Fdata/pull" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

When two mounts change the same file, the newer write wins the whole file. The other version stays beside it as a conflict copy, such as `notes (conflict …).txt`.

> **Note:** `sync_mode` is deprecated. The API accepts and ignores it, but a create that names it without `type` makes a Disk. A Disk answers `"sync_mode": "drive"`, which names how a Disk syncs, not the Drive type. An older Disk may answer `"git"`: it syncs only on commit and pull until Platinum converts it.

## Convert between a Disk and a Drive

A Disk can become a Drive in place. It keeps its id, name, size and mount paths, and running sandboxes switch to the Drive without a restart. Its history stays: you can still read and restore earlier commits. To [branch](volumes-branches.md) from one, restore it first.

The target names the result: `shared` makes a Drive, `block` makes a Disk. The move runs in the background. Check first with a dry run, then start it and read its state:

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
curl "$PT_API_URL/v1/volumes/data?include=conversion" -H "Authorization: Bearer $PT_TOKEN"
```

When `state` is `done`, `result` says how it ended:

| `result` | Meaning |
| --- | --- |
| `converted` | The volume is a Drive now. `live_mounts` sandboxes switched; `pause_ms` is how long writes under the mount path were refused (`EPERM`) during the switch. No write is lost. |
| `busy` | A running sandbox held the mount, such as a process with a file or its working directory there, or a sandbox with the mount was starting. The volume is still a Disk. Start the move again once that sandbox is stopped, or has started. |
| `already` | The volume already had the target type. Nothing changed. |
| `rolled_back` | A move to a Drive could not attach the Drive mounts. The volume is a Disk again. |
| `blocked`, `failed` | The volume is still a Disk. `detail` says why. |

`interrupted` means the control plane running the move stopped. The volume is unchanged. Start the move again, and it continues from what it already copied.

Convert a Drive to a Disk the same way, with `block` as the target (`vol.convert("block")`, `pt vol convert data block`). Running sandboxes get a Disk mount back at the same path.

- A Drive that was a Disk before goes back to its Disk history, with the Drive's changes written onto it. A Drive created as a Drive gets a new history that holds its files.
- The Disk keeps each file's bytes, permission bits and modification time, and copies symbolic links. Extended attributes and ownership are not guaranteed.
- Hard-linked files and unsupported entries block the move. A Drive larger than the organization's largest Disk is refused (`too_large`).

After a move to a Drive:

- The volume follows the Drive rules above, such as the writer limit.
- It bills at the same rate on what the Drive stores. The history kept from its Disk days is not billed.
- A volume with its own `retention` cannot move: Drives keep history on the default policy.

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
| Disk mounts per sandbox | 8 |
| `stat` in a sandbox that shares a Disk | From coreutils, or from BusyBox 1.32 or newer. With an older one, changes from other sandboxes do not arrive, and the `error` of the mount says so |
| Mounts per sandbox, any type | 64 |
| Live read/write mounts of one Drive | 10,000 by default |
| File names on a Disk | UTF-8. The volume keeps other names as written, but a sandbox that already has the Disk mounted gets the file with the replacement character U+FFFD in place of each byte that is not UTF-8 |

A full volume behaves like a full disk inside the sandbox. The other limits are on [Volume files](volumes-files.md#limits), [S3 API](volumes-s3.md#limits), [Bring your own bucket](volumes-buckets.md#limits) and [Branches](volumes-branches.md#limits).

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `volume_not_found` | 404 | No volume has that name in this organization. |
| `volume_exists` | 409 | The name is taken. |
| `volume_busy` | 409 | The volume is mounted. Detach it first. |
| `retention_mismatch` | 409 | An open named a `retention` other than the existing volume's. Change it with `PATCH`, or open without it. |
| `sandbox_not_running` | 409 | Attach, commit and pull need a running sandbox. |
| `detach_in_progress` | 409 | A detach of this mount is running with the other choice of `commit`. It goes on as it was asked. |
| `sharedfs_writers_full` | 409 | The Drive is at its limit of live read/write mounts. Mount it read-only, or retry when a mount ends. |
| `template_lacks_shared_volume_support` | 409 | The template is too old to mount a Drive. Build a new template from any image (see [Templates](templates.md)). |
| `template_lacks_volume_support` | 409 | The template is too old to mount volumes. Build a new template. |
| `quota_exceeded` | 403 | A limit was hit. `limit` names it, with `max` and `used`. |
| `sharedfs_unsupported` | 422 | The call works on Disks only. |
| `sharedfs_unavailable` | 503 | Drives are unavailable now. Retry, or create a Disk. |
| `already_shared` | 409 | Move to a Drive: the volume is already a Drive. |
| `not_drive_mode` | 409 | Move to a Drive: an older Disk whose sync has not been updated yet. Detach it from every sandbox, wait for Platinum to update it, then retry. |
| `own_retention` | 409 | Move to a Drive: the volume has its own `retention`. Set it to `null` with `PATCH` first. |
| `temporary_volume` | 409 | Move to a Drive: a temporary volume cannot move. |
| `root_disk` | 409 | Move to a Drive: a sandbox's root disk cannot move. |
| `exclusive_mount` | 409 | Move to a Drive: an exclusive mount holds the volume. Detach it first. |
| `guest_cannot_share`, `host_cannot_share` | 409 | Move to a Drive: a sandbox mounting the volume runs a template or host that cannot mount a Drive. `error` names it. |
| `already_block` | 409 | Convert to a Disk: the volume is already a Disk. |
| `too_large` | 409 | Convert to a Disk: the Drive holds more than the organization's largest Disk takes. |
| `block_head_gone` | 409 | Convert to a Disk: the Disk version the volume was converted from is gone. |
| `convert_in_progress` | 409 | A conversion of this volume is running, either way. Read it with `GET …/convert`. |
| `volume_not_ready` | 503 | Move to a Drive: the volume is still being created. Retry. |

The SDKs raise a matching error class, such as `VolumeBusyError` and `QuotaExceededError`.

## Billing

A volume bills $0.0599 per GiB-month for the compressed unique data it stores, its history included, until you delete it. Data a [branch](volumes-branches.md#billing) shares with its original is billed once. See [Billing](billing.md) for how Platinum measures it.

## See also

- [Snapshots](snapshots.md): point-in-time copies of a sandbox's own disk
- [Shared volume sandboxes](/blog/shared-volume-agent-sandboxes): when one agent sees another agent's files, compared by provider
- [CLI](cli.md): every `pt vol` command
- [TypeScript SDK](sdk/typescript.md) and [Python SDK](sdk/python.md): every volume method

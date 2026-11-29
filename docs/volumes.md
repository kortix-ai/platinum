---
icon: HardDrive
title: Volumes
description: Persistent, versioned disks you mount into sandboxes, or read and write without one.
---

A volume is a named, persistent disk that outlives any sandbox. Mount it into one or many sandboxes, read and write its files straight from the API, and roll it back to any earlier version.

A volume is stored durably, apart from any one sandbox, so any sandbox in your organization can mount it. Manage them in the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes) or with the calls below.

## Create or open a volume

A volume has one of two types, fixed when it is created:

- **`sharedfs`** (the default): one live file system. Every mount reads and writes it at once and sees the others' changes within moments, with no commits. History, tags, restore, fork and exclusive mounts do not apply.
- **`block`**: each mount works on its own copy, shared through commits. Everything under [Commit and pull](#commit-and-pull) and [Browse history, tag, restore, and fork](#browse-history-tag-restore-and-fork) applies to block volumes. Ask for one with `type: "block"`.

`create` makes a `sharedfs` volume unless you pass a type, and fails with `volume_exists` when the name is taken. `open` returns the volume with that name and creates a `block` volume when it does not exist.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const shared = await client.volumes.create("models");                     // sharedfs
const disk = await client.volumes.create("builds", { type: "block" });    // block
const vol = await client.volumes.open("data");                            // get, or create a block volume
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
shared = client.volumes.create("models")                  # sharedfs
disk = client.volumes.create("builds", type="block")      # block
vol = client.volumes.open("data")                         # get, or create a block volume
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
curl -X PUT "$PT_API_URL/v1/volumes/data" -H "Authorization: Bearer $PT_TOKEN"
```

When no host can serve shared volumes, a create that names no type makes a `block` volume, and one that asks for `type: "sharedfs"` answers `503 sharedfs_unavailable`; a volume that asks for `sharedfs` is never made `block` in its place. A create that sets `sync_mode` without a type makes a `block` volume, since `sync_mode` applies only to block volumes.

### Use a temporary volume

A temporary volume is deleted when your code is done with it. If your process dies first, it is deleted about 10 minutes after the SDK's last heartbeat.

```ts
await using scratch = await client.volumes.temp();
```
```python
with client.volumes.temp() as scratch:
    ...
```

Temporary volumes are hidden from `list` unless you pass `includeTemporary: true` (`include_temporary=True` in Python, `--all` in the CLI).

## List, rename, and delete volumes

```ts
for await (const v of client.volumes.list()) console.log(v.name, v.logicalBytes);
const v = await client.volumes.get("data");
await client.volumes.rename("data", "data-v2");
await client.volumes.delete("data-v2");
```
```python
for v in client.volumes.list():
    print(v.name, v.logical_bytes)
v = client.volumes.get("data")
client.volumes.rename("data", "data-v2")
client.volumes.delete("data-v2")
```
```bash
pt vol list
pt vol info data
pt vol rename data data-v2
pt vol delete data-v2
```
```curl
curl "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN"
curl -X PATCH "$PT_API_URL/v1/volumes/data" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-v2"}'
curl -X DELETE "$PT_API_URL/v1/volumes/data-v2" -H "Authorization: Bearer $PT_TOKEN"
```

Delete fails with `volume_busy` while any sandbox has the volume mounted. Pass `missingOk: true` (`missing_ok=True`, `--missing-ok`) to succeed when the volume is already gone. Deleting a volume deletes its files and its history.

## Mount volumes when you create a sandbox

Mounting needs a template built since volumes launched. Build one once from any image, then create sandboxes from it:

```ts
import { Template } from "@platinum-dev/sdk";

await Template.fromImage("ubuntu:24.04").build(client, { name: "my-template" });
```
```python
from platinum import Template

Template.from_image("ubuntu:24.04").build(client, "my-template")
```
```bash
pt template build my-template --image ubuntu:24.04 --wait
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "my-template", "image": "ubuntu:24.04"}'
```

See [Templates](templates.md) for packages, files, and sizes. An older template fails the mount with `template_lacks_volume_support`.

Pass `volumes`, keyed by the path to mount at. A value is a volume, its name, or a spec narrowed with `subdir()` and `readOnly()`. The mounts are ready before your code starts.

```ts
const users = await client.volumes.open("users");
const sbx = await client.sandboxes.create(
  {
    template: "my-template",
    volumes: {
      "/data": vol,                                    // read/write
      "/home/app": users.subdir("/users/42"),          // one directory of a volume
      "/models": (await client.volumes.get("models")).readOnly(),
    },
  },
  { waitForRunning: true },
);
```
```python
users = client.volumes.open("users")
sbx = client.sandboxes.create(
    template="my-template",
    volumes={
        "/data": vol,                                  # read/write
        "/home/app": users.subdir("/users/42"),        # one directory of a volume
        "/models": client.volumes.get("models").read_only(),
    },
    wait_for_running=True,
)
```
```bash
pt sandbox create -t my-template -v data:/data -v users:/home/app:subdir=/users/42 -v models:/models:ro
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "my-template", "volumes": {
        "/data": {"volume": "data"},
        "/home/app": {"volume": "users", "subdir": "/users/42"},
        "/models": {"volume": "models", "read_only": true}}}'
```

- **`subdir`** mounts one directory of the volume as the mount's root. It is created if missing.
- **`read_only`** mounts the volume read-only. Writes inside the sandbox fail, and a pull still brings in new commits.
- **`required`** (default `true`): `false` makes the mount optional. An optional mount never fails the create. See [Optional mounts](#optional-mounts).
- **`exclusive`** (default `false`): `true` makes the sandbox the volume's only writer. See [Exclusive mounts](#exclusive-mounts).
- A mount path is absolute, is not `/`, and does not sit under a system directory (`/bin`, `/boot`, `/dev`, `/etc`, `/lib`, `/lib64`, `/proc`, `/root`, `/run`, `/sbin`, `/sys`, `/usr`, `/var`). Mount paths on one sandbox must not overlap.
- The same volume can be mounted by many sandboxes at once, and more than once in one sandbox.

The created sandbox lists its mounts in `volume_mounts`.

### Optional mounts

By default every mount is required: if one cannot be mounted, the create fails and nothing is created. Mark a mount `required: false` when the sandbox is useful without it, for example a shared drive folder next to the sandbox's own work. An optional mount never fails the create. When it cannot be mounted, the sandbox starts without it and the platform holds the mount:

- `state: "pending"`: the cause can clear on its own. The platform retries the mount after 2 s, then doubles the wait up to 5 minutes, for as long as the sandbox runs. `retry_at` says when, `attempts` how many times so far.
- `state: "failed"`: the cause is in the data or the request, such as a `subdir` that is a file. The platform tries again when the volume gets a new commit.

`code` names the cause and `error` explains it. A `subdir` mount never fails for the size of its folder: a folder past the limit mounts, and when its image is still being built past a create's (20 s) or a start's (50 s) wait the mount is held `pending` with `code: "sub_path_deriving"`, even a required one, the sandbox starts, and the mount attaches when the image is built. Until it attaches, `mounts` shows it pending and the mount path is an empty directory. When a retry works, the platform attaches the mount to the running sandbox: its `state` becomes `mounted` and `code` becomes `null`. Until then nothing is at the mount path: a program that opens it gets "no such file or directory", never an empty folder. An optional mount does not make the create wait for a `subdir` image that is still being built. A required mount waits up to 20 s.

```ts
const sbx = await client.sandboxes.create({
  template: "my-template",
  volumes: { "/drives/company": drive.subdir("/Company").optional(), "/work": work },
}, { waitForRunning: true });
const company = (await sbx.volumes.list()).find((m) => m.mount_path === "/drives/company");
// { state: "mounted", required: false, code: null, ... }, or state "pending" with a code while held
```
```python
sbx = client.sandboxes.create(
    template="my-template",
    volumes={"/drives/company": drive.subdir("/Company").optional(), "/work": work},
    wait_for_running=True,
)
company = next(m for m in sbx.volumes.list() if m["mount_path"] == "/drives/company")
```
```bash
pt sandbox create -t my-template -v drive:/drives/company:subdir=/Company:optional -v work:/work
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "my-template", "volumes": {
        "/drives/company": {"volume": "drive", "subdir": "/Company", "required": false},
        "/work": {"volume": "work"}}}'
```

The create answers `201`. Each optional mount is in `volume_mounts` with its state, and `GET /v1/sandboxes/{id}` and `GET /v1/sandboxes/{id}/volumes` show it change. A webhook subscribed to `sandbox.volume_mount_updated` receives `{"sandbox_id", "mount"}` on every change of an optional mount. An optional mount whose volume does not exist, or lives in another region, has no mount: the create lists it in `volume_mount_failures` (`mount_path`, `volume`, `state: "failed"`, `code`, `error`), and the sandbox starts without it.

| `code` | `state` | Why |
|---|---|---|
| `sub_path_deriving` | pending | The `subdir` image of the current version is still being built. |
| `sub_path_derive_failed` | pending | Building the `subdir` image failed. |
| `volume_head_missing` | pending | The volume has no version yet. |
| `gateway_unavailable`, `unavailable` | pending | The volume service did not answer. |
| `volume_flushing`, `volume_busy`, `volume_in_use`, `root_volume_in_use` | pending | Another sandbox is still saving to the volume, or holds it. |
| `quota_exceeded` | pending | The sandbox has its most private mounts. |
| `host_cannot_mount`, `device_open_failed`, `guest_mount_failed`, `volume_daemon_unavailable`, `attach_failed` | pending | The sandbox's host or guest could not attach the mount. |
| `sub_path_not_found`, `not_a_directory` | failed | The folder does not exist, or is a file. |
| `ref_not_found`, `ref_expired`, `conflict` | failed | The `ref` does not resolve, or cannot be mounted. |
| `template_lacks_volume_support` | failed | The template predates volumes. |
| `mount_path_in_use`, `mount_path_not_directory`, `mount_path_invalid` | failed | The guest refused the mount path. |
| `volume_not_found`, `volume_in_other_region` | failed | No mount: listed in `volume_mount_failures`. |

A request that is wrong on its face still fails with `400` or `403` whatever `required` says: a bad path, overlapping mounts, too many mounts. An exclusive mount is always required. `attach` takes `required: false` too: a mount it cannot prepare answers `202` with the mount held, and a detach of a held mount ends it.

### Exclusive mounts

`exclusive: true` gives a volume one writer: this sandbox. It is available when exclusive mounts are enabled for your organization, on a sandbox that boots from its template and on one with a `root_volume`. The mount is read/write and takes the whole volume (no `subdir`, `ref` or `share: "node"`), in the map form: `{"/workspace": {"volume": "work", "exclusive": true}}`.

- **One writer.** While the sandbox exists, running or stopped, no other mount of the volume is allowed. A create or an attach answers `409 volume_in_use` with the holder's `sandbox_id`. Deleting the sandbox releases the volume: once its host has closed the mount and saved its last writes (seconds), or 10 minutes after the delete when that host is gone. Until then the refusal carries `holder_deleted: true` and `retry_after`. While the old host is still saving, a create waits up to 15 s, then answers `409 volume_flushing` with `retry_after`.
- **Saves never merge.** Every save moves the volume's head forward from the head it was based on. A save from a session that is no longer the writer never changes the head. One from a deleted sandbox that its host sends late is kept as a separate commit for 30 days: restore, fork or tag it by its id to get it back. One from an old session of a sandbox that started again elsewhere is refused.
- **A start waits for the last session.** A start or resume waits up to 15 s while the last session is still saving, then answers `409` with `retry_after`: `exclusive_volume_busy` or `exclusive_volume_flushing` (5 s), or `exclusive_volume_unsaved` (60 s) when the last writes are too large to save yet.
- **A memory resume matches the volume.** A sandbox that boots from its template resumes its memory, which holds the volume as its stop saved it. So the volume cannot be restored while the sandbox exists (`409 volume_in_use`), and a start whose volume moved anyway answers `409 exclusive_volume_moved`: delete the sandbox and create a new one on the volume.
- **No copies of the session.** A memory snapshot, a restore from a snapshot or a backup, a clone, a fork, a migrate and a move answer `409 exclusive_volume`. A sandbox with a `root_volume` forks instead with a copy of the volume.

## Attach and detach on a running sandbox

`attach` mounts a volume into a running sandbox. It waits up to 30 seconds and returns the mount; a slower mount comes back with `state: "pending"`.

```ts
const scratch = await client.volumes.open("scratch");
const mount = await sbx.volumes.attach("/scratch", scratch);
const mounts = await sbx.volumes.list();
await sbx.volumes.detach("/scratch");                  // commits first
```
```python
mount = sbx.volumes.attach("/scratch", client.volumes.open("scratch"))
mounts = sbx.volumes.list()
sbx.volumes.detach("/scratch")                         # commits first
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/_" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"volume": "scratch", "mount_path": "/scratch", "read_only": false}'
curl "$PT_API_URL/v1/sandboxes/$SBX/volumes" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Detach commits first. Pass `commit: false` to discard uncommitted changes. It fails with `volume_busy` while files are open on the mount.

## Commit and pull

Each mount is a private working copy. Your writes stay inside that sandbox until they are **committed**. Other sandboxes' commits reach a mount of a `drive` volume (the default) on their own, and a mount of a `git` volume when you **pull**.

Commits happen on their own:

- about every 5 seconds while a mount has uncommitted changes,
- when you run `sync` or a program calls `fsync` on the mount,
- when the sandbox stops, pauses, or is deleted, and when you detach.

### Commit now

`commit()` returns once the changes are durable. Inside the sandbox, run `pt-vol commit` on the mount path.

```ts
const r = await sbx.volumes.get("/data").commit();
console.log(r.commit_id, r.overwritten);
```
```python
r = sbx.volumes.get("/data").commit()
print(r["commit_id"], r["overwritten"])
```
```bash
pt vol commit $SBX:/data
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/commit" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

From a shell or script inside the sandbox:

```bash
pt-vol commit /data     # returns once the commit is durable
pt-vol status /data     # mount state and uncommitted bytes
sync                    # starts a commit within moments, without waiting for it
```

`pt vol commit /data` works too when the full CLI is installed in the sandbox. `pt-vol` exits `0` on success, `2` when the mount is busy, `3` when the operation failed, and `4` when the path is not on a volume. Add `--json` for machine-readable output.

### Pull the latest commits

A pull commits your pending changes, then switches the mount to the volume's latest version. A mount of a `git` volume never changes under a running program on its own. A mount of a `drive` volume gets each new commit written into it file by file, within seconds.

```ts
const p = await sbx.volumes.get("/data").pull();
console.log(p.mounted_commit_id);
```
```python
p = sbx.volumes.get("/data").pull()
print(p["mounted_commit_id"])
```
```bash
pt vol pull $SBX:/data
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/pull" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Inside the sandbox, run `pt-vol pull /data`. A sandbox that stops and starts again pulls each mount to the latest version once it is running. A mount with files open at that moment stays on the version it had; pull it once they are closed.

A mount of a volume in `drive` sync mode is never swapped at a start. A sandbox that resumes from memory comes back on the version it stopped at, and the latest version's changes are then written into the mount file by file. That catch-up waits while the volume still has other commits to merge, so the mount can stay behind for as long as the volume's merges are behind.

Every mount read carries `stale`. It is `true` when the volume has a commit the mount did not write and does not show yet. Pull to bring it in. A mount's own commits never make it stale.

Every mount read also carries `durability`, the level that mount runs at:

- `commit`: a write survives the loss of its host once a commit holds it, not when `fsync` returns.
- `peer`: an acknowledged `fsync` is already off the host.

A volume's own `durability` is a setting that asks for `peer`:

- `async` (the default): a host loss loses at most the last 60 seconds of writes.
- `fsync`: an acknowledged `fsync` survives losing the host. Each `fsync` waits for a copy off the host first, so it is slower: about 40 ms per fsync while it goes to object storage. Use it for databases and ledgers, not for package installs.

`fsync` applies only to the volume's single writer: a sandbox's root disk, or an exclusive mount (`"exclusive": true` at create), on a host that supports it. Any other mount of the volume runs `commit`, because its commits are merged with other writers' and its flushes cannot be replayed onto the volume after a host loss. Such a mount reports `durability: "commit"` and a `durability_fallback_reason`:

| Reason | Meaning |
|---|---|
| `shared_mount` | An ordinary mount, private or node-shared: one of possibly many writers. |
| `sub_path` | A folder mount. |
| `read_only` | The mount writes nothing. |
| `host_too_old` | The sandbox's host does not support it yet. |
| `no_host` | The mount has no host now. |
| `restart_pending` | The mount was opened before the volume asked for `fsync`; its next start runs `peer`. |

```bash
curl -X PATCH "$PT_API_URL/v1/volumes/$VOL" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"durability":"fsync"}'
```

The change applies from each mount's next start. Until then a running mount keeps the level it was opened with, and its `durability` says so: after a switch to `fsync` an exclusive mount reads `commit` with `restart_pending` until it restarts. The answer, and `GET /v1/volumes/{v}`, also carry `durability_effective`, what the live writable mounts run now: `fsync` when every one runs `peer`, `async` when any runs `commit` (with that mount's `durability_fallback_reason`), and `null` with `not_mounted` while nothing writes to an `fsync` volume. A setting of `fsync` on a volume you only mount as an ordinary mount reads back as `durability_effective: "async"`, `durability_fallback_reason: "shared_mount"`.

### When two sandboxes change the same files

Commits from different mounts merge file by file. The last commit to land wins each file it changed, as a whole file. Nothing is mixed inside a file.

- Files you did not touch are kept, whoever changed them.
- If you change a file another commit also changed, your version wins. The commit result lists that path in `overwritten` with the reason `newer_remote_replaced`. A `drive` volume keeps the version yours replaced beside it as a conflict copy (`f (conflict 2026-11-16 1834).txt`) and lists that copy with the reason `conflict_copy` instead.
- If you change a file another commit deleted, your file comes back (`resurrected`).
- If you delete a file another commit changed, their version stays. The result lists it in `skipped`.
- Deleting a directory keeps any files another commit added inside it (`skipped` with `dir_kept_unseen_children`).

Every replaced version stays in history, so an overwritten file can be read back or restored.

## Work with files without a sandbox

`vol.files` reads and writes a volume directly. Each write, copy, move, or remove is one commit. Running mounts of a `drive` volume see it within seconds, and mounts of a `git` volume after their next pull.

```ts
await vol.files.write("/config.json", JSON.stringify({ debug: true }));
const text = await vol.files.readText("/config.json");
const head = await vol.files.readBytes("/config.json", { range: { offset: 0, length: 4096 } });
const entries = await vol.files.list("/", { recursive: true });
const st = await vol.files.stat("/config.json");

await vol.files.copy("/config.json", "/backup/config.json");
await vol.files.move("/backup", "/archive/backup");
await vol.files.remove("/archive", { recursive: true });
```
```python
vol.files.write("/config.json", '{"debug": true}')
text = vol.files.read_text("/config.json")
head = vol.files.read("/config.json", offset=0, length=4096)
entries = vol.files.list("/", recursive=True)
st = vol.files.stat("/config.json")

vol.files.copy("/config.json", "/backup/config.json")
vol.files.move("/backup", "/archive/backup")
vol.files.remove("/archive", recursive=True)
```
```bash
pt vol cp ./config.json data:/config.json
pt vol cat data:/config.json
pt vol ls data:/ -r
pt vol cp data:/config.json data:/backup/config.json
pt vol mv data:/backup data:/archive/backup
pt vol rm -r data:/archive
```
```curl
curl -X PUT "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @config.json
curl "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/volumes/data/files?path=/&recursive=true" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/volumes/data/files?path=/archive&recursive=true" -H "Authorization: Bearer $PT_TOKEN"
```

`write` replaces an existing file unless you pass `overwrite: false`. `copy` and `move` refuse an existing destination unless you pass `overwrite: true`. Reads never follow symlinks. Add `at` (a commit id or tag) to `list`, `stat`, or a read to see an earlier version.

### Upload a directory

`upload` sends many files and directories in one call. Data the volume already holds is not sent again, so re-uploading a tree after small changes is fast.

```ts
const r = await vol.files.upload((up) => {
  up.dir("./dataset", "/dataset");
  up.file("./model.bin", "/models/model.bin");
}, { overwrite: true });
console.log(r.files, r.uploaded_bytes);
```
```python
with vol.files.upload(overwrite=True) as up:
    up.dir("./dataset", "/dataset")
    up.file("./model.bin", "/models/model.bin")
print(up.result["files"], up.result["uploaded_bytes"])
```
```bash
pt vol cp -r --overwrite ./dataset data:/dataset
pt vol cp ./model.bin data:/models/model.bin
pt vol cp -r data:/dataset ./dataset-copy
```

Without `overwrite`, an upload that would replace an existing file fails with `path_exists` and changes nothing. Empty directories are kept, and symlinks are skipped. `write` switches to an upload on its own for bodies over 64 MiB.

`pt vol cp` copies in every direction: a `NAME:/path` operand is a volume, anything else is local, and `-` is stdin or stdout. It creates the destination volume when it does not exist, and `-r` copies directories.

## Browse history, tag, restore, and fork

Every commit is a version of the whole volume. List them newest first, pin one with a tag, make an old one current again, or start a new volume from it.

```ts
const { commits } = await vol.history({ limit: 20 });
await vol.tag("before-migration");                    // tags head
await vol.restore("before-migration");                // new commit, nothing is lost
const copy = await vol.fork("data-experiment", { at: "before-migration" });
```
```python
commits = vol.history(limit=20)["commits"]
vol.tag("before-migration")                           # tags head
vol.restore("before-migration")                       # new commit, nothing is lost
copy = vol.fork("data-experiment", at="before-migration")
```
```bash
pt vol log data
pt vol tag data before-migration
pt vol restore data before-migration
pt vol fork data data-experiment --at before-migration
```
```curl
curl "$PT_API_URL/v1/volumes/data/commits?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl -X PUT "$PT_API_URL/v1/volumes/data/tags/before-migration" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'
curl -X POST "$PT_API_URL/v1/volumes/data/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"to": "before-migration"}'
curl -X POST "$PT_API_URL/v1/volumes/data/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-experiment", "at": "before-migration"}'
```

- **`restore`** adds a new commit whose contents match the one you name. The replaced version stays in history. Running mounts of a `drive` volume see it within seconds, and mounts of a `git` volume after their next pull.
- **`fork`** creates a new, independent volume from any commit. It is instant, whatever the volume's size. A fork keeps its source's size (at least the size a new volume gets) and grows on demand like any volume; its filesystem takes any extra space the next time it is mounted writable.
- A **`fork` at `head`** of a sandbox's root disk (or work volume) right after the sandbox stopped waits up to 15 seconds for the stop's last save to land, so the copy has every write. While those writes are still being saved it answers `409 root_volume_flushing` (or `root_volume_busy` while the stop is still closing the disk) with `retry_after`; a fork at a named commit or tag never waits.
- **`tag`** points a name at a commit (head by default) and moves an existing tag. `untag` removes one. A tagged commit is kept until you remove the tag.

History keeps the newest 50 commits and the last 7 days of commits, thinned as they age: every commit for an hour, then one per 10 minutes up to a day, one per hour up to 3 days, and one per day after. A mount's side commits are kept for a day, then one per day. Tag any version you want to keep longer.

### Compare two commits

`diff` lists the files that changed between two commits: added, modified, deleted and renamed paths, sorted by path.

```ts
const changes = await vol.diff({ from: "before-migration", to: "head" });
// [{ status: "modified", path: "/db/schema.sql", old_path: null, type: "file", before: {...}, after: {...} }, ...]
```
```python
changes = vol.diff(from_="before-migration", to="head")
```
```bash
pt vol diff data before-migration head
```
```curl
curl "$PT_API_URL/v1/volumes/data/diff?from=before-migration&to=head" -H "Authorization: Bearer $PT_TOKEN"
```

`from` and `to` take a commit id, a tag or `head`. `to` defaults to `head` and `from` to the parent of `to`. Pass `path` to see only changes under one directory. `before` and `after` give each side's `type`, `size`, `mode` and `mtime`, and `old_path` is set for a rename. A page holds 1,000 changes, or up to 10,000 with `limit`. The SDKs follow `next_cursor` for you, and every page compares the same two commits even while new commits land.

### Follow conflict copies

When a merge keeps both versions of a file in a `drive` volume, the copy it writes is listed by `GET /v1/volumes/:v/conflicts`, oldest first. Each entry has the copy's `path`, the `commit_id` that wrote it, and the `sandbox_id` and `mount_id` of the mount whose commit wrote it.

```curl
curl "$PT_API_URL/v1/volumes/data/conflicts?limit=100" -H "Authorization: Bearer $PT_TOKEN"
# {"conflicts":[{"path":"/notes (conflict 2026-11-16 1834).txt","commit_id":"…","sandbox_id":"sbx_…","mount_id":"…","created_at":"…"}],"next_cursor":"…","more":false}
```

Pass `after=<next_cursor>` to read only copies made since your last call.

## Connect your own bucket

A connected bucket fills a volume from your objects and takes your changes back. Its objects under a prefix become the volume's files (import). Files you change in the volume are copied back to the bucket (export). Supported providers are Amazon S3, Cloudflare R2, Google Cloud Storage (HMAC keys), Tigris, and any https S3 endpoint. Access keys are the only credential.

```ts
const vol = await client.volumes.create("datasets", {
  source: { provider: "aws", bucket: "my-bucket", prefix: "train/", region: "eu-west-1", accessKeyId, secretAccessKey },
});
await vol.syncSource("export");                       // or "import"
const s = await vol.source();                         // state, last_run, conflicts
await vol.disconnectSource();
```
```python
# The Python SDK does not connect buckets yet. Use the TypeScript SDK, the CLI or the REST API.
```
```bash
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
pt vol create datasets --bucket my-bucket --prefix train/ --region eu-west-1
pt vol source sync datasets --export
pt vol source show datasets
pt vol source disconnect datasets
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "datasets", "source": {"provider": "aws", "bucket": "my-bucket", "prefix": "train/", "region": "eu-west-1",
       "access_key_id": "'"$AWS_ACCESS_KEY_ID"'", "secret_access_key": "'"$AWS_SECRET_ACCESS_KEY"'"}}'
curl -X POST "$PT_API_URL/v1/volumes/datasets/source/sync" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"direction": "export"}'
curl "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/volumes/datasets/source" -H "Authorization: Bearer $PT_TOKEN"
```

- **Keys** are tested before they are stored. They are stored encrypted and never returned. To rotate them, disconnect and connect again. Give them the least access: `s3:ListBucket` and `s3:GetObject` on the prefix to import, plus `s3:PutObject` to export.
- **A sync is a copy, not a mirror.** Each run copies what changed since the last run. A file changed on both sides is a conflict: neither side is written, and the run lists the path. Deletes are never copied in either direction.
- **One run at a time** per volume (`409 source_busy`). A run copies at most 10,000 objects and 10 GiB; a larger one is refused before any byte moves (`413 source_too_large`). Use a narrower prefix.
- **Keys that cannot be files** are skipped and listed: keys ending in `/`, and keys with empty, `.` or `..` segments, control characters, or more than the volume's path limits.
- **Endpoints** must be https and resolve to public addresses. A private, loopback or link-local address is refused (`source_endpoint_not_allowed`). Redirects are not followed.
- **Errors** name the cause: `source_access_denied`, `source_bucket_not_found`, `source_unreachable`, `source_endpoint_not_allowed`, `source_too_large`, `source_busy`.

## Find out why a volume is stuck

`health()` says whether writes, commits, or detaches on a volume are waiting on something, and on what. It changes nothing.

```ts
const h = await vol.health();
console.log(h.status, h.reason);        // "stuck" "gateway_lock_held"
for (const r of h.reasons) console.log(r.code, r.message);
```
```python
h = vol.health()
print(h["status"], h["reason"])
for r in h["reasons"]:
    print(r["code"], r["message"])
```
```curl
curl "$PT_API_URL/v1/volumes/data/health" -H "Authorization: Bearer $PT_TOKEN"
```

`status` is `ok`, `degraded` (something needs attention, writes still land), or `stuck` (something will not end by itself). `reasons` lists every finding, worst first. The answer also shows the volume's open uploads, its merge queue, and each mount's state, with `stale: true` on a mount that is behind commits it did not make.

| `reason` | Severity | What it means |
|---|---|---|
| `gateway_lock_held` | stuck | One write, upload commit, or merge has held the volume for over 2 minutes; every other write waits behind it. |
| `upload_intent_stale` | stuck | An upload never ended after it lapsed. |
| `merge_queue_stalled` | stuck | Commits wait to merge and nothing is merging them. |
| `mount_stuck_pending` / `mount_stuck_pulling` / `mount_stuck_unmounting` | stuck | A mount, pull, or detach has not finished. |
| `mount_unflushed` / `merge_job_parked` | degraded | Committed changes are not on the head yet. |
| `ext4_files_api_refused` | degraded | A sandbox turned on an ext4 feature the host cannot handle (`inline_data`, `encrypt` or `casefold`, with `tune2fs` or `mke2fs`). Its blocks are still saved, but drive merges and files-API writes answer `ext4_feature_unsupported`; with `inline_data`, small files from that sandbox are not shared and other sandboxes may keep an older copy; with `encrypt` or `casefold`, names and case-only renames inside such folders are not handled and files there can be wrong or missing on other sandboxes. Copy the data to a new volume (or turn `casefold` off with `tune2fs -O ^casefold` once no folder uses it). |
| `mount_stale` | notice | A writable mount is behind the head. Pull it. |
| `ext4_fast_commit_on` | notice | A sandbox turned on ext4 `fast_commit`. Turn it off: unmount the filesystem in the sandbox and run `tune2fs -O ^fast_commit` on it. |

The key needs `volumes:read`.

## Use the dashboard

The **Volumes** tab lists your volumes with their size, live mounts, and last commit. Open one to:

- browse its files, download them, and upload files or whole folders,
- create folders, rename, move, and delete files,
- read the commit history, browse files as of any commit, and tag, restore, or fork from it,
- see which sandboxes mount it, mount it to a sandbox, or unmount it.

The sandbox create form has a **Volumes** section for mounting at create.

## Pick the right workload

Volumes fit data that should outlive a sandbox and be shared by several:

- a persistent home or drive per user (one volume, a `subdir` per user),
- agent memory and working state that survives across sessions,
- model weights, datasets, and other large read-mostly files (mount them read-only),
- build caches, checkpoints, and outputs you want to keep or roll back.

They are not a live shared folder:

- Two running sandboxes do not see each other's writes until one commits and, for a `git` volume, the other pulls.
- There are no locks across sandboxes. Coordinate writers yourself, or give each writer its own files or `subdir`.

## Limits

| Limit | `free` | `t1` | `t2` and up |
|---|---|---|---|
| Volumes per organization | 3 | unlimited | unlimited |
| Size of one volume | 10 GiB | grows to 1 TiB | grows to 1 TiB |
| Stored data per organization, all volumes, history included | 120 GiB | 2,000 GiB | 10,000 GiB |
| Commits per minute, per mount | 30 | 120 | 600 |
| Private volume mounts per sandbox (each is a disk in the VM; shared volumes and share `node` mounts do not count) | 8 | 8 | 8 |
| Volume mounts per sandbox, any share | 64 | 64 | 64 |

On `t1` and up you never pick a volume's size. A new volume starts at 100 GiB and grows automatically up to your plan's ceiling, 1 TiB (`max_bytes_per_volume` in `client.volumes.limits()`), through 250 GiB and 500 GiB. It grows when a sandbox mounts it writable and its filesystem is at least half full (in bytes or in files); the sandbox then sees the bigger disk at once. A running mount keeps the size it opened with: one session can fill what was free when it mounted, and the next writable mount gets the next size. A volume grows only while no other sandbox has it mounted writable, so a volume that is always in use grows at the first writable mount after its writers have stopped. Growing stores no extra data, and a volume never shrinks. A volume's current size is `size_limit_bytes` in `client.volumes.get()`.

| Other limits | Value |
|---|---|
| A folder a `subdir` mount serves: what the file API may put into it (`sub_path_max_bytes`, read it from `client.volumes.limits()`). A folder past this still mounts: only further file-API writes into it are refused | set per organization |
| One `write` request over the REST API | 64 MiB (the SDKs switch to an upload above this) |
| Tags per volume | 100 |
| Stored data per volume, counting history and tags | 4 times its size |
| Uploads in progress per organization | 4 |

A volume that is full behaves like a full disk inside the sandbox. Commits that arrive faster than the per-minute rate wait for their turn rather than fail. Read your organization's current limits and usage with `client.volumes.limits()` or `pt vol limits`. `node_share` in that answer says whether a mount with share `node` runs node-shared for your organization now; when it is false such a mount runs private and counts toward the private limit. `share_fallback` on the mount decides what a `node` mount does when it cannot be node-shared: `private` mounts a private copy and `share_fallback_reason` says why, `refuse` fails with `share_unavailable` and mounts nothing. Without it, a volume that is node-shared somewhere now refuses, and any other volume falls back to private. While node share is switched off or draining, a mount without `share_fallback` always falls back to private. A sandbox create never fails because a `node` mount fell back to private: one past the private limit is created parked (state `parked`, `error` says why) and mounts at a later start that has room.

## Errors

Volume errors carry one of these `code` values. The SDKs raise a matching class (`VolumeBusyError`, `QuotaExceededError`, and so on).

| Code | Status | Meaning | What to do |
|---|---|---|---|
| `volume_not_found` | 404 | No volume has that name or id in this organization. | Check the name, or use `open` to create it. |
| `volume_exists` | 409 | The name is taken (names ignore case). | Pick another name, or use `open`. |
| `sharedfs_unsupported` | 422 | A commit, pull, tag, restore, fork, copy or upload on a `sharedfs` volume: it has no commits, and every write is live. | Write files with the files API or in a mount; use a `block` volume for history and fork. |
| `sharedfs_unavailable` | 503 | No host serves shared volumes right now, so a `sharedfs` volume was not created. | Retry, or create it with `type: "block"`. |
| `volume_busy` | 409 | A pull or detach found processes using the mount (`holders`), a delete found live mounts (`mounts`), or a clone or fork found mounted volumes. | Close the files and `cd /` for a pull or detach. Detach every mount before deleting, cloning, or forking. |
| `quota_exceeded` | 403 | A limit was hit. `limit` names it: `volumes`, `bytes`, `stored_bytes`, `tags`, `mounts` (private mounts), or `total_mounts`. | Delete volumes, files, or tags, or raise your tier. |
| `read_only_mount` | 409 | You asked a read-only mount to commit. | Mount it read/write, or write through `vol.files`. |
| `path_exists` | 409 | The destination exists and `overwrite` is off, or a mount path is already used on that sandbox. | Pass `overwrite: true`, or pick another path. |
| `path_not_found` | 404 | The file or directory does not exist at that version. | Check the path and `at`. |
| `not_a_file` | 409 | You read a directory or a symlink as a file. | Read a regular file. |
| `not_a_directory` | 409 | A parent in the path, or a `subdir`, is a file. | Fix the path. |
| `directory_not_empty` | 409 | You removed a non-empty directory without `recursive`. | Pass `recursive: true`. |
| `ext4_feature_unsupported` | 409 | The volume's filesystem has an ext4 feature a sandbox turned on that the host cannot handle: a read of a file kept inside its inode (`inline_data`) or encrypted (`encrypt`), a files-API write or upload, or a drive merge, on a volume with `inline_data`, `encrypt` or `casefold`. The message names the feature and the path. Commits of the volume are still saved. | Read and write those files inside a sandbox, or copy the data to a new volume. |
| `sub_path_too_large` | 422 | A file-API write would take a folder that sandboxes mount past `sub_path_max_bytes` (`path`, `max`, `used`, `requested`). The mount itself is never refused for its folder's size. | Write elsewhere, or remove files from that folder first. |
| `commit_failed` | 503 | The commit or pull did not finish. Your changes are kept, and a retry is always safe. | Retry. The SDKs already retry a few times. |
| `template_lacks_volume_support` | 409 | The sandbox's template was built before volumes existed. | Build a new template from any image (see [Mount volumes](#mount-volumes-when-you-create-a-sandbox)) and create the sandbox from it. |
| `sandbox_not_running` | 409 | Attach, commit, and pull need a running sandbox. | Start the sandbox. |
| `share_unavailable` | 409 | A share `node` mount could not be node-shared and its `share_fallback` is `refuse` (the default on a volume that is node-shared elsewhere). `reason` says why. Nothing was mounted. | Pass `share_fallback: "private"` to accept a private copy, or mount without share `node`. |
| `insufficient_scope` | 403 | The API key lacks `volumes:read` or `volumes:write`. | Use a key with that scope. |
| `payload_too_large` | 413 | A single REST `write` was over 64 MiB. | Use the SDK or `pt vol cp`, which upload large files. |
| `rate_limited` | 429 | Four uploads are already in progress for your organization. | Wait for one to finish, then retry. |
| `conflict` | 409 | The running sandbox is placed where it cannot mount this volume. | Stop and start the sandbox, then attach again. |

> **Check out [KDRIVE](https://kdrive.platinum.dev)**, a versioned drive built on volumes. Each drive is one volume, and every upload, rename or delete is a commit, so history, restore and share links pinned to a version come straight from volume versions. Source: [kortix-ai/kdrive](https://github.com/kortix-ai/kdrive).

## See also

- **[Sandboxes](sandboxes.md)**: create options and lifecycle
- **[Snapshots](snapshots.md)**: point-in-time copies of a sandbox's own disk
- **[CLI](cli.md#manage-volumes)**: every `pt vol` command
- **[API reference](/docs/api)**: full request and response shapes

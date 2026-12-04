---
icon: HardDrive
title: Volumes
description: Persistent storage that outlives sandboxes. Mount it into one sandbox or ten thousand.
---

A volume is a named disk that lives on after your sandboxes are gone. Mount it into any sandbox in your organization, read and write it from the API or any S3 client, and roll it back to an earlier version.

Use one for anything a sandbox should not lose: a user's home directory, agent memory, datasets and model weights, build caches.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const vol = await client.volumes.create("data");

const sbx = await client.sandboxes.create(
  { template: "my-template", volumes: { "/data": vol } },
  { waitForRunning: true },
);
await sbx.exec("echo hello > /data/hello.txt");
console.log(await vol.files.readText("/hello.txt")); // hello
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
vol = client.volumes.create("data")

sbx = client.sandboxes.create(template="my-template", volumes={"/data": vol}, wait_for_running=True)
sbx.exec("echo hello > /data/hello.txt")
print(vol.files.read_text("/hello.txt"))  # hello
```

The file is still there after the sandbox is deleted. Mount `data` into the next one and pick up where you left off.

Mounting needs a recent template. Build one from any image with `pt template build my-template --image ubuntu:24.04 --wait` (see [Templates](templates.md)). An older template fails the mount with `template_lacks_volume_support`.

## Pick a type

Every volume is one of two types, fixed when you create it.

| | **Shared** (default) | **Block** |
|---|---|---|
| What a mount sees | One live file system. A write is visible to every mount. | Its own copy. Changes travel as commits. |
| Many writers | Yes, thousands of read/write mounts at once | Yes, merged file by file |
| Locks across sandboxes | `flock` and `fcntl`, held across every mount | Within one sandbox only |
| History, tags, restore, fork | Yes | Yes |
| Ask for it with | nothing, or `type: "sharedfs"` | `type: "block"` |

Pick **shared** when sandboxes work on the same files at the same time. Pick **block** when each sandbox should work on its own copy and publish when it is ready.

## Create a volume

```ts
const shared = await client.volumes.create("models");
const disk = await client.volumes.create("builds", { type: "block" });
const vol = await client.volumes.open("data"); // get it, or create it
```
```python
shared = client.volumes.create("models")
disk = client.volumes.create("builds", type="block")
vol = client.volumes.open("data")  # get it, or create it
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
```

`create` fails with `volume_exists` when the name is taken. If shared volumes are unavailable, a create that names no type makes a block volume, and one that asks for `"sharedfs"` fails with `503 sharedfs_unavailable`.

List, rename and delete work as you would expect:

```ts
for await (const v of client.volumes.list()) console.log(v.name);
await client.volumes.rename("data", "data-v2");
await client.volumes.delete("data-v2");
```
```python
for v in client.volumes.list():
    print(v.name)
client.volumes.rename("data", "data-v2")
client.volumes.delete("data-v2")
```
```bash
pt vol list
pt vol rename data data-v2
pt vol delete data-v2
```

Delete fails with `409 volume_busy` while the volume is mounted. Deleting a volume deletes its history too.

## Mount when you create a sandbox

Pass `volumes`, keyed by mount path. Narrow a mount to one folder with `subdir`, or make it read-only.

```ts
const users = await client.volumes.open("users");
const models = await client.volumes.get("models");
const sbx = await client.sandboxes.create({
  template: "my-template",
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
    template="my-template",
    volumes={
        "/home/app": users.subdir("/users/42"),
        "/models": models.read_only(),
    },
    wait_for_running=True,
)
```
```bash
pt sandbox create -t my-template -v users:/home/app:subdir=/users/42 -v models:/models:ro
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "my-template", "volumes": {
        "/home/app": {"volume": "users", "subdir": "/users/42"},
        "/models": {"volume": "models", "read_only": true}}}'
```

The mounts are ready before your code starts. A sandbox can have up to 64 mounts.

### Optional mounts

By default, a mount that fails fails the create. Mark it optional and the sandbox starts without it. The platform keeps retrying and attaches it once it can.

```ts
volumes: { "/drives/team": drive.subdir("/team").optional() }
```
```python
volumes={"/drives/team": drive.subdir("/team").optional()}
```
```curl
"volumes": {"/drives/team": {"volume": "drive", "subdir": "/team", "required": false}}
```

`sbx.volumes.list()` shows each mount's `state` (`pending`, `mounted`, `failed`) with a `code` saying why. The `sandbox.volume_mount_updated` webhook fires on every change.

## Attach to a running sandbox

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

`attach` waits up to 30 seconds. A slower mount comes back with `state: "pending"` and finishes on its own. On a block volume, `detach` commits first; pass `commit: false` to throw the changes away.

## Share one volume across many sandboxes

Mount a shared volume everywhere it is needed. Every mount reads and writes the same files.

```ts
const team = await client.volumes.create("team");
const workers = await Promise.all(
  [1, 2, 3].map(() => client.sandboxes.create(
    { template: "my-template", volumes: { "/team": team } },
    { waitForRunning: true },
  )),
);
await workers[0].exec("echo ready > /team/status");
console.log((await workers[1].exec("cat /team/status")).stdout); // ready
```
```python
team = client.volumes.create("team")
workers = [
    client.sandboxes.create(template="my-template", volumes={"/team": team}, wait_for_running=True)
    for _ in range(3)
]
workers[0].exec("echo ready > /team/status")
print(workers[1].exec("cat /team/status").stdout)  # ready
```

What you can count on:

- **Close-to-open.** Once a writer closes a file, every `open` after that, on any sandbox, sees the new contents.
- **Real locks.** `flock`, POSIX `fcntl` and OFD locks hold across every mount, on any host. A lock held by a sandbox that dies is released when its lease runs out.
- **Thousands of writers.** A shared volume takes thousands of read/write mounts at once. Past its limit, the next one fails with `409 sharedfs_writers_full`. Read-only mounts never count, and neither do stopped sandboxes.

## Commit and pull

This section is for **block** volumes. Each mount is a private copy, and a commit publishes it.

Commits happen on their own in the background as you write. Force one when the next step needs your changes durable:

```ts
const r = await sbx.volumes.get("/data").commit();
const p = await sbx.volumes.get("/data").pull(); // bring in other mounts' commits now
```
```python
r = sbx.volumes.get("/data").commit()
p = sbx.volumes.get("/data").pull()
```
```bash
pt-vol commit /data     # inside the sandbox
pt-vol pull /data
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/volumes/$MOUNT_ID/commit" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Other mounts pick up new commits on their own. When two mounts change the same file, the newer write wins the whole file and the older version is kept beside it as a conflict copy, `notes (conflict ...).txt`. Nothing is mixed inside a file.

## Browse history, tag, restore, and fork

Every volume keeps versions. A commit pins one, a tag names one, `restore` brings one back and `fork` starts a new volume from one.

```ts
const { commits } = await vol.history({ limit: 20 });
await vol.tag("before-migration");
await vol.restore("before-migration");
const copy = await vol.fork("data-experiment", { at: "before-migration" });
```
```python
commits = vol.history(limit=20)["commits"]
vol.tag("before-migration")
vol.restore("before-migration")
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

- **Restore** adds a new version that matches the one you name. Nothing is lost. On a shared volume, every mount sees it live, and you can restore one path with `"path": "/config"`.
- **Fork** shares the source's data instead of copying it, so a big volume forks as easily as a small one.
- **Shared volumes** take a commit on their own every 10 minutes when something changed. Call `vol.commit()` to take one now.
- **Retention.** By default, history keeps the newest 50 commits and every commit from the last 7 days, thinned to one per 10 minutes once older than an hour. A write through the API, a restore, a fork and any commit that names `on_behalf_of` or `message` are never thinned. Tags are kept until you remove them, so tag anything you want to keep longer. A block volume can keep every commit, or keep a window of its own: see [Keep every version](#keep-every-version).

### Keep every version

A block volume takes its own `retention`, at create or by `PATCH`:

| `retention` | What history keeps |
|---|---|
| absent or `null` | The default: the newest 50 commits and every commit of the last 7 days, thinned after an hour. |
| `{"mode": "never_expire"}` | Every commit, for the life of the volume. Nothing expires and nothing is thinned. |
| `{"mode": "window", "days": D, "keep_last": K}` | The default rule with your numbers: the newest `K` commits and every commit of the last `D` days. `D` is 1 to 3,650, `K` is 1 to 100,000. |

```ts
const cfg = await client.volumes.create("config", { retention: { mode: "never_expire" } });
await client.volumes.setRetention("config", { mode: "window", days: 90, keep_last: 1000 });
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "config", "type": "block", "retention": {"mode": "never_expire"}}'
curl -X PATCH "$PT_API_URL/v1/volumes/config" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"retention": {"mode": "window", "days": 90, "keep_last": 1000}}'
```

- **Reads.** Every volume read returns `retention`: the create, `GET`, the list, an open and `PATCH`. `null` is the default.
- **Open by name.** `PUT /v1/volumes/{name}` with `retention` creates a missing volume with it. An open never changes an existing volume's setting. It compares the mode and, for a window, `days` and `keep_last`; it compares `max_stored_bytes` only when the open names it. So `{"mode": "never_expire"}` opens a `never_expire` volume whatever its budget. A different setting is a `409 retention_mismatch`, as a different `sync_mode` is. Leave it out, or send `null`, to open whatever exists. An open of an existing shared volume that names a `retention` is a `400 bad_request`.
- **A bad value** (another mode, a number out of bounds, a key the mode does not take) is a `400 bad_request` that names the rule, and nothing is created or changed.
- **Stored-bytes budget.** A volume that keeps history stores more than its size. A default or window volume may store 4 times its size, history included. A `never_expire` volume may store the larger of the platform limit (400 GiB unless your operator changed it) and 4 times its size. With `{"mode": "never_expire", "max_stored_bytes": N}` (N from 1 GiB up to the platform limit), its budget is the smaller of N and that amount: your value only lowers your own volume's budget. When the operator lowers the platform limit, every `never_expire` volume whose budget comes from it drops at once, never below 4 times its size. `GET /v1/volumes/{v}` returns the budget in `limits.stored_bytes`. Every save is a new version, a save of identical bytes too, so the budget is what bounds a never-ending history:
  - Past it, a file API change (a file write, a copy, a move, a removal, a new folder) and an upload plan are a `403 quota_exceeded` with `limit: "stored_bytes"`, `max` (the budget) and `retention: "never_expire"`. The commit of an upload already planned is not checked again.
  - The refusal names the way out. When `max_stored_bytes` holds the budget below what it is without it, and the budget without it takes the refused write, the message says to remove `max_stored_bytes` with `PATCH`, or to raise it while it is below the platform limit, and `max_without_max_stored_bytes` is the budget without it. Otherwise the message says to set a window retention (the next retention run expires the commits outside it) or to ask the operator (`limits.vol_never_expire_stored_bytes`), and the refusal has no `max_without_max_stored_bytes`. That is also the answer when a sandbox mount's commits took what the volume stores past the budget without `max_stored_bytes`: no `PATCH` of the value lets the write pass then.
  - A sandbox mount's commits count toward the budget but are never refused: the host already made those writes. They make the next file API write of the volume refuse.
  - Your organization's stored-bytes budget applies on top, unchanged.
- **Billing.** A `never_expire` volume is billed for everything it stores, all of its history included.
- **Changing it.** A `PATCH` takes effect at the next retention run, which runs hourly. The `PATCH` clears the volume's visit schedule, so that run reads the volume. A visit applies the setting the volume has when the visit reads it. A visit that read the old setting before your `PATCH` committed makes no further change and leaves the volume due, so the run after it applies the new one.
  - When the new setting keeps less (from `never_expire` to a window or `null`, or a shorter window), the run expires the commits outside it, and their data is deleted 48 hours later. The `PATCH` is never refused for that, so tag every commit you want to keep first.
  - Back to `never_expire`, the run brings back every commit whose data is still stored, which includes a commit expired in the last 48 hours.
  - Each change writes a `volume.update` audit event with the old and the new setting before the `PATCH` answers. If that write fails, the change stands and the failure is logged.
- **Unchanged by it.** Tags, the 48-hour wait before an expired commit's data is deleted, the folder images that keep a mounted `sub_path`'s commit for 7 days after its last use, and the daily storage sweep work the same on every volume. A fork starts with the default `retention`.
- **Shared volumes** keep their history on the default policy: their metadata service keeps it, not the retention run above. A create with `"type": "sharedfs"` and a `retention`, an open of a shared volume that names one, or a `PATCH` that sets one on a shared volume, is a `400 bad_request`. A create that names `retention` and no type makes a block volume. `PATCH` with `"retention": null` is accepted on a shared volume. A block volume with its own `retention` is never moved to a shared volume.

### Record who a change is for, and why

On a block volume, every API write can name who the change is for (`on_behalf_of`) and why (`message`): a file write, an upload, a copy, a move, a removal, a new folder and a restore.

```curl
curl -X PUT "$PT_API_URL/v1/volumes/data/files/content?path=/config.json&on_behalf_of_kind=user&on_behalf_of_id=u_123&on_behalf_of_label=Example%20User&message=Turn%20on%20debug" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @config.json
curl -X POST "$PT_API_URL/v1/volumes/data/restore" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"to": "before-migration", "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration"}'
curl "$PT_API_URL/v1/volumes/data/commits?limit=1" -H "Authorization: Bearer $PT_TOKEN"
# {"commits": [{"id": "vc_...", "kind": "restore", "author": {"kind": "api_key", "id": "key_...", "mount_id": null},
#   "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration", ...}]}
```

- **Stored on the commit.** Both are optional. `history` and the single commit read return them. The commit's `author` is still the API key or user that called: `on_behalf_of` is added next to it and never replaces it.
- **Fields.** `on_behalf_of` is `{kind, id, label}`, all three required: `kind` up to 32 characters, `id` up to 128, `label` up to 200. `message` is up to 2,000 characters. Characters are Unicode code points. None of the four may be blank: a value needs at least one visible character. A value is blank when nothing is left after every separator, control, format, unassigned and private-use code point (Unicode general categories Z and C) and the filler characters U+115F, U+1160, U+3164, U+FFA0 and U+2800 are taken out. So a value of only spaces, zero-width spaces (U+200B), word joiners (U+2060) or soft hyphens (U+00AD) is refused, and so is a message of only newlines. Platinum stores the values as you send them and does not interpret them. A bad value is a `400 bad_request` and nothing is written.
- **Characters.** Control characters are refused everywhere, a carriage return (`\r`) included. Only `message` may hold a newline or a tab. `kind`, `id` and `label` must not hold a bidirectional control (U+202A to U+202E, U+2066 to U+2069) or a line or paragraph separator (U+2028, U+2029): each one is shown as a name on one line. Beside a visible character, all four accept the direction marks (U+200E, U+200F, U+061C) and the joiners (U+200C, U+200D): names and emoji use them.
- **Where they go.** A JSON body takes `on_behalf_of` and `message`: an upload plan, an upload commit, `files/copy`, `files/move`, `files/folder` and `restore`. `PUT files/content` and `DELETE files` take them as query parameters: `on_behalf_of_kind`, `on_behalf_of_id` and `on_behalf_of_label` together, and `message`. `null` is the same as leaving a field out.
- **Long messages.** The URL of a request, encoded, must stay under 16 KiB, or the request is refused with `431`. A 2,000-character message of 3-byte characters (CJK, for example) encodes to 18,000 bytes. Send a long message in the JSON body of an upload instead. The JSON bodies of an upload commit, copy, move, a new folder and a restore are read up to 64 KiB (`413 payload_too_large` past it).
- **Uploads.** `on_behalf_of` and `message` are one pair, never mixed. Name it in the plan or in the commit. When the commit call names either field, its pair replaces the plan's whole, and a field it leaves out is `null`. When it names neither, the plan's pair is recorded. The commit's answer carries the pair of the commit it names in `commit_id`, read from that commit and never taken from the call. The commit body is optional: an empty body is `{}`, and any other body must be a JSON object (`400` otherwise).
- **A repeated upload commit.** Send the commit call of one upload one at a time: wait for its answer, or for the call to fail, before you send it again. Two commit calls of one upload that run at the same time are not supported. A commit call of an upload that already committed (a retry whose answer was lost) makes no new commit. It answers `200` with the same `commit_id` and the pair that commit was recorded with, not the pair the repeated call sent: compare the answer with the pair you sent to see whether yours was used. Its `outcome` is `fast` when the first answer was `fast`, and `queued` when the first answer was `queued` or `merged`. Its `head_commit_id` is the head when the repeated call runs, `overwritten` and `skipped` are empty, and `files` is left out. A commit call after an answer `noop` answers `404 not_found`: that upload made no commit and has ended.
- **`outcome: "noop"`** means the call made no commit, so it recorded no pair. A file write, an upload, a copy, a move, a removal or a new folder answers it only when its result is byte for byte the commit it started from. `commit_id` then names that commit: the head, or, when another write moved the head after an upload was planned, the commit the upload was planned on. An upload commit's answer then carries that commit's `on_behalf_of` and `message`, not the ones the call sent. Writing what the volume already holds is not a no-op. With overwrite on (the default of `PUT files/content`, `overwrite: true` in an upload plan), bytes equal to the stored file replace it: the write makes a commit, records the pair it was given and lists the file in `overwritten`. A new folder that already exists makes a commit too. A sandbox mount's commit does answer `noop` when the mount has nothing new to save, and it takes neither field.
- **A write that waits for a merge.** When another write moves the head while yours is built, yours lands as a side commit and a merge commit brings it onto the head (`outcome: "queued"`, or the merge's outcome). The merge commit carries the pair of the side commits it merged when every one of them carries the same pair (one side commit always does), and none (`null`, `null`) when they differ. Each side commit keeps its own pair: list it with `GET /commits?include_side=true`, or read it by its id. A merge commit that carries a pair is not thinned, as a write that landed straight on the head is not: it stays in `GET /commits` with its pair for the volume's whole history window, 7 days by default (for ever on a `never_expire` volume). A merge commit without a pair is thinned like a sandbox's commits: once older than 1 hour and not among the newest 50 commits on the head, it stays only when it is the newest of the thinned commits in its 10-minute window or something holds it, such as a tag. A side commit is not thinned: `include_side=true` lists it with its pair for the history window.
- **Writes that record none.** A fork, a sandbox mount's commit, a bucket source's sync, a write through the S3 API, and the internal rewinds and drive-to-shared moves record `null` for both: none of them takes the fields.
- **Without them** a commit has `"on_behalf_of": null` and `"message": null`.
- **Shared volumes** keep no commit record for them: a write, move, removal, new folder or restore that names either one is refused with `422 sharedfs_unsupported`. A shared volume's own commits return both as `null`. A volume that was moved from block to shared keeps its earlier block commits in its history, after the shared ones, and each of those returns the pair it was recorded with.

### Redact versions

A redaction removes the content that one or more versions of a block volume added or changed, for good. Use it when a version holds data that must not stay, such as a credential written by mistake. Every other version reads as before.

```curl
# 1. See the plan. Nothing changes.
curl -X POST "$PT_API_URL/v1/volumes/data/redactions" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"commits": ["vc_..."], "reason": "A credential was written by mistake", "dry_run": true}'
# 2. Redact.
curl -X POST "$PT_API_URL/v1/volumes/data/redactions" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"commits": ["vc_..."], "reason": "A credential was written by mistake", "confirm_data_loss": true}'
# {"id": "vrd_...", "state": "done", "commits": ["vc_..."], "removed_paths": [{"commit_id": "vc_...", "paths": ["secret.env"]}],
#  "plan": {"versions": [...], "holders": [...], "scrub": ["vc_..."], ...}, ...}
```
```ts
const plan = await vol.redact(["vc_..."], { reason: "A credential was written by mistake", dryRun: true });
const done = await vol.redact(["vc_..."], { reason: "A credential was written by mistake", confirmDataLoss: true });
```
```python
plan = vol.redact(["vc_..."], reason="A credential was written by mistake", dry_run=True)
done = vol.redact(["vc_..."], reason="A credential was written by mistake", confirm_data_loss=True)
```

- **Who can.** A key with `volumes:write`, the same as a volume delete. The body must carry `"confirm_data_loss": true` (not for a dry run) and a `reason` of 1 to 1,000 characters. The request writes a `volume.redact` audit event before it runs, and the outcome writes another.
- **What it redacts.** `commits` names 1 to 100 versions of the volume. Each one is measured against the version before it on the head (a side version: its base). Its content is a set of 4 KiB units, aligned to 4 KiB, none all zeros:
  - each unit of a file it added or changed, unless the base has the same bytes at the same place in one of its own files (an append keeps the old part, a rename keeps every unit). Bytes that the base holds there only as free space or in its journal count: writing a removed file's bytes again is writing them.
  - each unit that its journal logged, in a complete transaction, for a block of one of its files, or for a block that a base file used and it freed (a removed file), and that differs from the base at the same place. A guest that mounts with `data=journal` logs file data there, a write it overwrote before the version was saved included. Logged filesystem metadata (inodes, bitmaps, folders) is not content, with one exception: the journal does not record what a logged block held, so a folder or extent block logged at a place that one of the version's files uses when it is saved, or that a removed base file used, counts as content too. Such a unit can keep a version from the `nothing_to_redact` refusal below.

  Then every unit whose bytes the base serves in a file, at any place, is left out: a copy of a file the base has is not new. When the version before it was already deleted by retention, an older one is used, so more units count. A version that changed file data, all of which its base already serves in a file, has nothing of its own to remove: the request is refused with `422 nothing_to_redact`, and `versions` names each such version, its base and `added_by`, the oldest kept version that serves the content in a file (the one that added it, or `null`). Add `added_by` to `commits`. A version that changed no file data (a rename, a new folder, only its message) is redacted: its message is replaced. The head is never redactable (`422 not_redactable`): restore an earlier version, or write over the content, then redact. A version with no earlier one (the first version, a fork's or an import's first version) is not redactable either. A folder (`sub_path`) version is redacted only together with the volume version(s) its merge made: a request that names it alone is `422 not_redactable` with `why: "sub_path_merged"`, and `merged_into` names the versions to add.
- **A redacted version** stays in the history as a tombstone: `redacted_at` is set, `message` is `This version was redacted.`, and `author` and `on_behalf_of` stay. `GET /commits/{id}` returns the tombstone. Its files are deleted, and so are its tags. Every other call that names it answers `410 version_redacted`: a file read, list, stat or usage at it, a diff from or to it, a tag, a restore, a fork and a mount. A diff of the version after it needs an explicit `from`, because the default `from` is the redacted parent.
- **What it checks.** The content is matched by its bytes, not by its place: every 4 KiB unit, aligned to 4 KiB, of every kept version of the volume (older and newer than the redacted ones, side versions included, folder versions excepted) is hashed and compared with the content's units. A copy at another place in the image (a file copied or moved, a merge of a mount's side version) is found. A unit is found only when its 4 KiB match exactly at a 4 KiB boundary: content shifted inside a unit, compressed, encrypted or otherwise changed is not found. A run reads each distinct stored 1 MiB block of the kept versions once, however many versions share it, up to 64 GiB of distinct data. One redaction checks up to 50,000 kept versions, and the host's answer, which carries a new image for every kept version it may scrub, must fit in 112 MiB: about 2 KB for each 64 GiB version and 23 KB for each 1 TiB version, so about 5,000 kept versions of 1 TiB. Past any of these the request is refused with `422 redaction_too_large` (`retryable: false`) and nothing is skipped: the count and the answer size are checked before the host reads anything.
- **Kept versions never change what they serve.** A kept version that still serves the content, as a file, as a journal that still needs recovery or as filesystem metadata, refuses the whole request with `409 content_still_live`, which names each version and path. Add those versions to `commits` (a restore of a redacted version is such a version), or write over the content and redact again. Where a kept version holds the content only in free space (a deleted file leaves its bytes behind) or in a clean journal, those units are zeroed: the version gets a new image, and every file in it reads byte for byte as before.
- **Forks.** A fork made from a redacted version, or from a version that holds the content, is another volume with its own copy of the content. The request is refused with `409 content_in_fork`, which names the forks. A redaction never crosses volumes: delete the fork first.
- **Blockers.** A mount, a node replica, an upload, a merge or an unflushed save on a version the redaction reads or changes refuses it with `409 redaction_blocked` (`retryable: true`): the body lists them in `blockers`. Detach the mounts, let the rest finish, then retry. Folder (`sub_path`) versions made since the oldest redacted version hold a re-rooted image that the redaction cannot check: they are listed in `blockers.sub_path_versions`, and you add them to `commits` (`retryable: false`).
- **Work that runs during a redaction.** The final step locks the volume, so that no new version lands, and every version it changes, then checks the mounts, uploads, merges and forks again. A restore, a fork, a tag, a write, an upload or a mount (any way a mount is made, a held optional mount's retry included) that started before that step and ends after it is refused: a restore, fork or tag of a redacted version with `410 version_redacted`, a restore or fork of a kept version whose image was scrubbed with `409 version_changed`, and a write, an upload or a mount built on a scrubbed version's old image with `409 base_changed`. The two `409`s are `retryable: true`: retry, and the call uses the new image. A held optional mount that gets `base_changed` stays held and is retried.
- **One at a time.** A volume runs one redaction at a time (`409 redaction_in_progress`, retryable). A new version of the volume during the run refuses it with `409 volume_changed` and changes nothing: retry.
- **The answer.** `200` with the redaction once it is done, or the refusal's own status, with the redaction in `redaction`. After 10 minutes it is `202`: read `GET /v1/volumes/{v}/redactions/{id}` until `state` is `done` or `failed`. `cleaning` means the versions are redacted and the last bucket writes are being retried. Until a scrubbed version's new `image.json` is in the bucket, Platinum keeps it in its database and every reader, the storage sweep included, uses that copy. A redaction record never holds file content: `removed_paths` lists the paths each version added or changed.
- **A dry run** (`"dry_run": true`) computes the plan and changes nothing: the versions and their bases, the versions that hold the content (`live`, `residue_units`, `journal_units`), the ones it would scrub, the forks, the blockers, and in `refusal` the error a real run would get.
- **Filesystems it reads.** A version whose filesystem keeps small files inside their inodes (the ext4 `inline_data` feature) is refused with `422 ext4_feature_unsupported`: those bytes are not in units the redaction can find. Volumes that Platinum formats do not use that feature. File data in the journal (a guest that mounts with `data=journal`) is counted as content and found in kept versions as above. A journal transaction that is not complete, or that a later one overwrote in part, is not read for the redacted version's content.
- **Bytes at rest.** After a redaction, no image of the volume refers to the redacted units, and no mount may open a redacted version. The stored copies go on this schedule:
  - Format 1 volumes: each unreferenced 1 MiB block is moved to trash by the daily storage sweep once it is 48 hours old, and deleted 48 hours later: within 4 days.
  - Format 2 volumes: blocks are stored in packs that other blocks share. A pack is deleted when none of its blocks is referenced. A redacted block in a pack that still holds referenced blocks stays until the pack is rewritten, which Platinum does not do yet.
  - Host block caches keep a copy until it is evicted. No API reads a block that no image refers to.
  - A copy of the content made elsewhere is not part of the redaction: written to another volume, downloaded, or copied out by a source-bucket sync or a drive sync. A running sync pass is not a blocker: a pass that read the content before the redaction can copy it to its bucket or drive. Pause the sync, or delete the content there too.

## Read and write files without a sandbox

`vol.files` works straight on the volume. No sandbox needs to be running.

```ts
await vol.files.write("/config.json", JSON.stringify({ debug: true }));
const text = await vol.files.readText("/config.json");
const entries = await vol.files.list("/", { recursive: true });
await vol.files.move("/config.json", "/etc/config.json");
await vol.files.remove("/etc", { recursive: true });
```
```python
vol.files.write("/config.json", '{"debug": true}')
text = vol.files.read_text("/config.json")
entries = vol.files.list("/", recursive=True)
vol.files.move("/config.json", "/etc/config.json")
vol.files.remove("/etc", recursive=True)
```
```bash
pt vol cp ./config.json data:/config.json
pt vol cat data:/config.json
pt vol ls data:/ -r
pt vol rm -r data:/etc
```
```curl
curl -X PUT "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @config.json
curl "$PT_API_URL/v1/volumes/data/files/content?path=/config.json" -H "Authorization: Bearer $PT_TOKEN"
```

Pass `at` (a commit id or a tag) to any read to see an older version. On a block volume, `vol.files.upload()` sends a whole directory and skips data the volume already holds, and `copy` copies within the volume. Both are block-only; on a shared volume, use a mount or S3.

## Use any S3 client

Every volume is also an S3 bucket, and a file's path is its key. Get credentials for your API key once:

```curl
curl -X POST "$PT_API_URL/v1/volumes/s3-credentials" -H "Authorization: Bearer $PT_TOKEN"
# {"access_key_id": "...", "secret_access_key": "...", "endpoint": "https://.../v1/s3", "region": "auto"}
```

Then point any S3 tool at the `endpoint`:

```bash
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_REGION=auto
aws s3 cp model.bin s3://models/weights/model.bin --endpoint-url "$S3_ENDPOINT"
aws s3 ls s3://models/ --recursive --endpoint-url "$S3_ENDPOINT"
```

The credentials act as the API key that asked for them, with its scopes. Revoke the key and they stop working. Get, put, list, delete, copy and multipart uploads all work. Creating a bucket creates a volume.

## Connect your own bucket

Start a volume from objects in your own bucket and sync changes back. Amazon S3, Cloudflare R2, Google Cloud Storage, Tigris and any https S3 endpoint work.

```ts
const vol = await client.volumes.create("datasets", {
  source: { provider: "aws", bucket: "my-bucket", prefix: "train/", region: "eu-west-1", accessKeyId, secretAccessKey },
});
await vol.syncSource("export"); // or "import"
```
```bash
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
pt vol create datasets --bucket my-bucket --prefix train/ --region eu-west-1
pt vol source sync datasets --export
```

A sync is a copy, not a mirror, and moves at most 10,000 objects and 10 GiB per run. The Python SDK does not connect buckets yet.

## Limits

| | `free` | Paid tiers |
|---|---|---|
| Volumes per organization | 3 | Unlimited |
| Size of one volume | 10 GiB | 1 TiB |
| Stored data per organization, history included | 120 GiB | 2,000 GiB and up |
| Stored data of one volume, history included | 4 x its size; a `never_expire` volume: the larger of 400 GiB and 4 x its size, or its `max_stored_bytes` when that is smaller | the same |
| Read/write mounts of one shared volume | Thousands | Thousands |
| Block volume mounts per sandbox | 8 | 8 |
| Mounts per sandbox, any type | 64 | 64 |
| Tags per volume | 100 | 100 |
| One file write over the REST API | 64 MiB | 64 MiB |

A full volume behaves like a full disk inside the sandbox. Read your organization's live limits and usage with `client.volumes.limits()` or `pt vol limits`.

## Errors

| Code | Status | Meaning |
|---|---|---|
| `volume_not_found` | 404 | No volume has that name in this organization. |
| `volume_exists` | 409 | The name is taken. Use `open` to get it. |
| `volume_busy` | 409 | The volume is mounted. Detach it first. |
| `sharedfs_writers_full` | 409 | The shared volume is at its writer limit. Mount read-only or retry later. |
| `sharedfs_unavailable` | 503 | Shared volumes are unavailable right now. Retry, or create a block volume. |
| `sharedfs_unsupported` | 422 | The call is block-only (pull, `upload`, `copy`, `on_behalf_of` and `message`). |
| `retention_mismatch` | 409 | An open named a `retention` other than the existing volume's. Change it with `PATCH`, or open without it. |
| `version_redacted` | 410 | The version was redacted. Its files are deleted; only `GET /commits/{id}` reads its tombstone. |
| `content_still_live` | 409 | A redaction found the content in a kept version as live data. `holders` names each version and path. |
| `content_in_fork` | 409 | A fork in another volume holds the content a redaction removes. `forks` names them. |
| `redaction_blocked` | 409 | Mounts, uploads, merges or unflushed saves hold versions a redaction changes. `blockers` lists them. |
| `not_redactable` | 422 | The version is the head, has no earlier version to compare with, or is a folder version named without the version its merge made (`merged_into`). |
| `nothing_to_redact` | 422 | A named version changed only content its base already serves in a file. `versions` names it, its base and `added_by`, the kept version to redact instead. |
| `redaction_too_large` | 422 | The kept versions are more than one redaction checks: 50,000 versions, 64 GiB of distinct data, or new images over the 112 MiB host answer. |
| `ext4_feature_unsupported` | 422 | A version's filesystem keeps file data inside inodes (`inline_data`), which a redaction cannot find. |
| `redaction_failed` | 502 | The host could not finish the redaction. Nothing changed. `redaction` holds the record. |
| `redaction_in_progress` | 409 | Another redaction of the volume is running. Retry when it is done. |
| `volume_changed` | 409 | The volume got a new version, or a kept version changed, while a redaction ran. Nothing changed. Retry. |
| `version_changed` | 409 | A restore or fork copied a version whose image a redaction replaced meanwhile. Retry. |
| `base_changed` | 409 | A write or a mount was built on a version's image that a redaction replaced. Retry. |
| `quota_exceeded` | 403 | A limit was hit. `limit` names which one. |
| `template_lacks_volume_support` | 409 | The template is too old. Build a new one. |
| `sandbox_not_running` | 409 | Attach, commit and pull need a running sandbox. |
| `payload_too_large` | 413 | A single REST write was over 64 MiB. Use the SDK or `pt vol cp`. |

The SDKs raise a matching error class, such as `VolumeBusyError`.

## See also

- **[Sandboxes](sandboxes.md)**: create options and lifecycle
- **[Snapshots](snapshots.md)**: point-in-time copies of a sandbox's own disk
- **[CLI](cli.md#manage-volumes)**: every `pt vol` command
- **[API reference](/docs/api)**: full request and response shapes

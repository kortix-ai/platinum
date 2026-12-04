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
- **Retention.** History keeps the newest 50 commits and every commit from the last 7 days, thinned to one per 10 minutes once older than an hour. Tags are kept until you remove them, so tag anything you want to keep longer.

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
- **Fields.** `on_behalf_of` is `{kind, id, label}`, all three required: `kind` up to 32 characters, `id` up to 128, `label` up to 200. `message` is up to 2,000 characters. Characters are Unicode code points. None of the four may be blank. A value is blank when nothing is left after every separator, control, format, surrogate and private-use code point (Unicode general categories Z, Cc, Cf, Cs and Co) and the filler characters U+115F, U+1160, U+3164, U+FFA0 and U+2800 are taken out. So a value of only spaces, zero-width spaces (U+200B), word joiners (U+2060) or soft hyphens (U+00AD) is refused, and so is a message of only newlines. Any other code point counts, also one that shows nothing on its own: a value of only a variation selector (U+FE0F), a combining grapheme joiner (U+034F) or a code point Unicode has not assigned is accepted. These categories do not change between Unicode versions, so the rule is the same on every server. Platinum stores the values as you send them and does not interpret them. A bad value is a `400 bad_request` and nothing is written.
- **Characters.** Control characters are refused everywhere, a carriage return (`\r`) included. Only `message` may hold a newline or a tab. `kind`, `id` and `label` must not hold a bidirectional control (U+202A to U+202E, U+2066 to U+2069) or a line or paragraph separator (U+2028, U+2029): each one is shown as a name on one line. Beside a visible character, all four accept the direction marks (U+200E, U+200F, U+061C) and the joiners (U+200C, U+200D): names and emoji use them.
- **Where they go.** A JSON body takes `on_behalf_of` and `message`: an upload plan, an upload commit, `files/copy`, `files/move`, `files/folder` and `restore`. `PUT files/content` and `DELETE files` take them as query parameters: `on_behalf_of_kind`, `on_behalf_of_id` and `on_behalf_of_label` together, and `message`. `null` is the same as leaving a field out.
- **Long messages.** The URL of a request, encoded, must stay under 16 KiB, or the request is refused with `431`. A 2,000-character message of 3-byte characters (CJK, for example) encodes to 18,000 bytes. Send a long message in the JSON body of an upload instead. The JSON bodies of an upload commit, copy, move, a new folder and a restore are read up to 64 KiB (`413 payload_too_large` past it).
- **Uploads.** `on_behalf_of` and `message` are one pair, never mixed. Name it in the plan or in the commit. When the commit call names either field, its pair replaces the plan's whole, and a field it leaves out is `null`. When it names neither, the plan's pair is recorded. The commit's answer carries the pair of the commit it names in `commit_id`, read from that commit and never taken from the call. The commit body is optional: an empty body is `{}`, and any other body must be a JSON object (`400` otherwise).
- **A repeated upload commit.** Retrying the commit call of an upload is safe, also while the first call still runs (a retry after a timeout). One upload makes at most one commit. A call that finds the upload committed by another call makes no new commit. It answers `200` with the same `commit_id` and the pair that commit was recorded with, not the pair the repeated call sent: compare the answer with the pair you sent to see whether yours was used. Its `outcome` is what the first call answered, as the commit stands now: `fast` after `fast`, `merged` after `merged` (`head_commit_id` is then the merge's commit), `queued` until the merge lands (a merge that failed stays `queued`; its side commit is listed with `include_side=true`), and `noop` after `noop` (`commit_id` is then the commit the upload left alone). Otherwise its `head_commit_id` is the head when the repeated call runs. `overwritten` and `skipped` are empty, and `files` is left out. A call that runs while the first one is still being built waits for it and then answers the same way. An upload that was cancelled, lapsed or refused answers `404 not_found`, except that an upload released on `head_moved` answers `409 head_moved` on every later call (see below).
- **`outcome: "noop"`** means the call made no commit, so it recorded no pair. A file write, an upload, a copy, a move, a removal or a new folder answers it only when its result is byte for byte the commit it started from. `commit_id` then names that commit: the head, or, when another write moved the head after an upload was planned, the commit the upload was planned on. An upload commit's answer then carries that commit's `on_behalf_of` and `message`, not the ones the call sent. Writing what the volume already holds is not a no-op. With overwrite on (the default of `PUT files/content`, `overwrite: true` in an upload plan), bytes equal to the stored file replace it: the write makes a commit, records the pair it was given and lists the file in `overwritten`. A new folder that already exists makes a commit too. A sandbox mount's commit does answer `noop` when the mount has nothing new to save, and it takes neither field.
- **A write that waits for a merge.** When another write moves the head while yours is built, yours lands as a side commit and a merge commit brings it onto the head (`outcome: "queued"`, or the merge's outcome). The merge commit carries the pair of the side commits it merged when every one of them carries the same pair (one side commit always does), and none (`null`, `null`) when they differ. Each side commit keeps its own pair: list it with `GET /commits?include_side=true`, or read it by its id. Retention thins a merge commit as it thins a sandbox's commits (a write that landed straight on the head, a restore and a fork are not thinned): once the merge commit is older than 1 hour and is not among the newest 50 commits on the head, `GET /commits` keeps it, and the pair on it, only when it is the newest of the thinned commits in its 10-minute window or something holds it, such as a tag. A side commit is not thinned: `include_side=true` lists it with its pair for the history window, 7 days by default.
- **Writes that record none.** A fork, a sandbox mount's commit, a bucket source's sync, a write through the S3 API, and the internal rewinds and drive-to-shared moves record `null` for both: none of them takes the fields.
- **Without them** a commit has `"on_behalf_of": null` and `"message": null`.
- **Shared volumes** keep no commit record for them: a write, move, removal, new folder or restore that names either one is refused with `422 sharedfs_unsupported`. A shared volume's own commits return both as `null`. A volume that was moved from block to shared keeps its earlier block commits in its history, after the shared ones, and each of those returns the pair it was recorded with.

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

### Save several changes as one version

On a block volume, one upload can remove paths and write files in the same commit. A rename plus an edit is one version in the history, not two.

```ts
await vol.files.upload((up) => {
  up.remove("/a.txt");                       // removed first
  up.file(new TextEncoder().encode("b"), "/b.txt");
  up.file(new TextEncoder().encode("c2"), "/c.txt");
}, { overwrite: true });
```
```python
vol.files.upload(lambda up: up.remove("/a.txt").file(b"b", "/b.txt").file(b"c2", "/c.txt"), overwrite=True)
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overwrite": true, "removes": ["/a.txt"],
    "files": [{"path": "/b.txt", "size": 1, "blocks": ["3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d"]}]}'
# {"upload_id": "vu_...", "missing": ["3e23..."], "removes": 1, ...}: send the missing blocks, then commit the upload.
```

- **Order.** The commit removes the paths in `removes` first, then makes the folders in `dirs`, then writes the files in `files`. So removing `/a.txt` and writing `/b.txt` is a rename, and removing `/cfg` and writing `/cfg/new.yaml` replaces the folder.
- **Folders.** A folder in `removes` is removed with everything in it. A path inside it may be named too: `["/cfg", "/cfg.bak", "/cfg/x.yaml"]` removes all three in one commit.
- **Paths.** A path in `removes` is checked like a file path: it is absolute, it is not the root and not `/lost+found`, and it is named once. It must not also be in `files` or `dirs` (`400 bad_request`). A plan may hold only removes. A plan holds at most 10,000 removes.
- **All or nothing.** Every path in `removes`, also one inside a folder the upload removes, must exist in the commit the upload was planned on. One that does not refuses the whole commit with `409 path_not_found`, whose `path` names it. Nothing changes, and the upload is released (`upload_released: true`): plan it again.
- **Size.** A plan without `overwrite` is refused with `403 quota_exceeded` when what the volume holds, less what its removes free, plus what it writes is more than the volume's size. What the volume holds and what a remove frees are counted in the filesystem's blocks. A removed file counts the blocks it holds, at most its size: a sparse file's holes free nothing. A hardlinked file counts nothing (it keeps its data through its other links), and space reserved but never written (`fallocate`) is not counted. The count reads at most 100,000 paths of the removes and 262,144 of their extents; past that, the refusal says the upload frees "at least" the bytes counted.
- **Cancel.** Cancelling an upload whose commit changed nothing (`noop`) answers `200` and changes nothing. Cancelling one that made a commit answers `409 conflict`.
- **The plan answer counts them.** The plan's answer carries `removes`, the number of removes the plan holds. A server whose volume gateway cannot apply removes refuses the plan with `409 removes_unsupported` and plans nothing. A client that sends removes to an older API, which answers without `removes`, cancels that plan: the SDKs do this and raise `removes_unsupported`.

### Save only on the version you read

Two writers that read the same head must not both land. Pass `base_id`, the commit you read, and the upload lands only with that commit as its parent, on the head. It is never merged with another write.

```ts
const vol = await client.volumes.get("data");
const base = vol.headCommitId;                // the version you read
await vol.files.upload((up) => { up.file(new TextEncoder().encode("v2"), "/config.yaml"); },
  { overwrite: true, base_id: base });   // ConflictError head_moved when another write landed first
```
```python
vol = client.volumes.get("data")
base = vol.head_commit_id                      # the version you read
vol.files.upload(lambda up: up.file(b"v2", "/config.yaml"), overwrite=True, base_id=base)
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overwrite": true, "base_id": "vc_...", "files": [...]}'
# {"upload_id": "vu_...", "missing": [...], "base_id": "vc_...", ...}: send the missing blocks, then
curl -X POST "$PT_API_URL/v1/volumes/data/files/upload/vu_.../commit" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"base_id": "vc_..."}'
```

- **The plan checks it.** A plan whose `base_id` is not the head answers `409 head_moved` (`head_commit_id` names the head). Nothing is planned: no upload slot is taken and no bytes are reserved. A `base_id` that names no commit of the volume answers `404 commit_not_found`, as `GET /commits/{ref}` does. Only a commit id is a base: a tag or `head` is refused the same way. While a merge is queued or running on the volume, a plan with `base_id` answers `409 head_moved` with `merge_pending: true` and plans nothing: the merge moves the head when it lands, so wait for it, read the head, and plan again.
- **The plan answer echoes it.** The answer carries the `base_id` the request named. An API that does not check `base_id` answers without it: cancel that plan. The SDKs do this and raise `base_id_unsupported`.
- **The commit checks it again.** Send the same `base_id` on the commit. When another write moved the head after the plan, or a merge is pending (`merge_pending: true`), the commit answers `409 head_moved`. Nothing changes, and the upload is released (`upload_released: true`): read the head and plan again. Every later commit call of that upload answers `409 head_moved`, whatever it names, also one that waited for another call's build of it. A repeated call after a commit that landed answers what the first call answered, also one sent while the first call was still building. The outcome is `fast` (or `noop` when nothing changed), never `merged` or `queued`.
- **The plan binds it.** An upload planned with `base_id` lands only on that commit, on the head, also when its commit call leaves `base_id` out. A commit's `base_id` must be the commit the upload was planned on. Another one answers `400 base_mismatch` (`base_id` and `plan_base_id` name both). Nothing changes and the upload is kept.
- **Without `base_id`** nothing is checked: a commit after another write moved the head is merged with it, as before.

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
| `quota_exceeded` | 403 | A limit was hit. `limit` names which one. |
| `template_lacks_volume_support` | 409 | The template is too old. Build a new one. |
| `sandbox_not_running` | 409 | Attach, commit and pull need a running sandbox. |
| `payload_too_large` | 413 | A single REST write was over 64 MiB. Use the SDK or `pt vol cp`. |
| `path_not_found` | 404, 409 | 404: a read names a path the commit does not hold. 409: an upload's commit removes a path its base does not hold, and nothing changed. |
| `removes_unsupported` | 409 | The volume's gateway cannot apply an upload's removes yet. Nothing was planned. |
| `head_moved` | 409 | An upload's `base_id` is not the volume's head. Nothing changed; a released upload says `upload_released`. Read the head and plan again. |
| `base_mismatch` | 400 | An upload's commit names another `base_id` than the commit the upload was planned on. Nothing changed. |
| `base_id_unsupported` | 409 | SDK only: the API answered a plan without echoing `base_id`, so it did not check it. The plan was cancelled. |

The SDKs raise a matching error class, such as `VolumeBusyError`.

## See also

- **[Sandboxes](sandboxes.md)**: create options and lifecycle
- **[Snapshots](snapshots.md)**: point-in-time copies of a sandbox's own disk
- **[CLI](cli.md#manage-volumes)**: every `pt vol` command
- **[API reference](/docs/api)**: full request and response shapes

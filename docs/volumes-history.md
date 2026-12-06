---
icon: RefreshCw
title: Volume history
description: Browse a volume's versions, tag one, restore it, or fork a new volume from it.
---

Every volume keeps versions of its files. A commit is one version, a tag names one, `restore` brings one back and `fork` starts a new volume from one.

Open a volume in the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes) to browse its versions, tag one, restore it or fork it.

## List versions

List versions, newest first.

```ts
const { commits } = await vol.history({ limit: 20 });
// [{ id: "vc_…", kind: "api", tags: [], created_at: "…" }, …]
```
```python
commits = vol.history(limit=20)["commits"]
```
```bash
pt vol log data
```
```curl
curl "$PT_API_URL/v1/volumes/data/commits?limit=20" -H "Authorization: Bearer $PT_TOKEN"
```

A block volume commits each file API write and each mount commit. A shared volume takes a version on its own once its writes settle. Call `vol.commit()` to take one now.

## Tag a version

Tag a version by name. With no commit, the tag names the newest version.

```ts
await vol.tag("before-migration");
```
```python
vol.tag("before-migration")
```
```bash
pt vol tag data before-migration
```
```curl
curl -X PUT "$PT_API_URL/v1/volumes/data/tags/before-migration" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{}'
```

Older versions expire. A tagged version is kept until you remove the tag.

## Restore a version

Restore a version by its commit id or tag. Restore adds a new version that matches the one you name, so nothing is lost.

```ts
await vol.restore("before-migration");
```
```python
vol.restore("before-migration")
```
```bash
pt vol restore data before-migration
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"to": "before-migration"}'
```

On a shared volume, every mount sees the restore at once, and `"path": "/config"` restores one path.

## Fork a volume

Fork a volume by naming the new volume and the version to start from. The fork shares the source's data instead of copying it.

```ts
const copy = await vol.fork("data-experiment", { at: "before-migration" });
```
```python
copy = vol.fork("data-experiment", at="before-migration")
```
```bash
pt vol fork data data-experiment --at before-migration
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-experiment", "at": "before-migration"}'
```

Without `at`, the fork starts from the newest version. A fork counts as a new volume toward your limits.

## Read an older version

Read an older version by passing `at` to a files API read. No restore is needed.

```ts
const old = await vol.files.readText("/config.json", { at: "before-migration" });
```
```python
old = vol.files.read_text("/config.json", at="before-migration")
```
```bash
pt vol cat data:/config.json --at before-migration
```
```curl
curl "$PT_API_URL/v1/volumes/data/files/content?path=/config.json&at=before-migration" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## How long versions are kept

By default, history keeps the newest 50 commits and every commit from the last 7 days, thinned to one per 10 minutes once older than an hour. A write through the API, a restore, a fork and any commit that names `on_behalf_of` or `message` are never thinned. A merge commit that carries a pair is not thinned either; one without a pair is thinned like a sandbox's commits. Tags are kept until you remove them, so tag anything you want to keep longer. A block volume can keep every commit, or keep a window of its own: see [Keep every version](#keep-every-version).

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

## Record who a change is for, and why

On a block volume, an API write can name who the change is for (`on_behalf_of`) and why (`message`). That covers a file write, an upload, a copy, a move, a removal, a new folder and a restore. Both are optional and are stored on the commit.

```curl
curl -X POST "$PT_API_URL/v1/volumes/data/restore" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"to": "before-migration", "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration"}'
curl "$PT_API_URL/v1/volumes/data/commits?limit=1" -H "Authorization: Bearer $PT_TOKEN"
# {"commits": [{"id": "vc_...", "kind": "restore", "author": {"kind": "api_key", ...},
#   "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration", ...}]}
```

- `on_behalf_of` is `{kind, id, label}`, all three required: `kind` up to 32 characters, `id` up to 128, `label` up to 200. `message` is up to 2,000. None may be blank, and only `message` may hold a newline or a tab. A bad value is a `400 bad_request` and nothing is written.
- `author` is still the API key or user that called. `on_behalf_of` sits next to it and never replaces it.
- A JSON body takes both fields: an upload plan or commit, `files/copy`, `files/move`, `files/folder` and `restore`. `PUT files/content` and `DELETE files` take them as query parameters: `on_behalf_of_kind`, `on_behalf_of_id`, `on_behalf_of_label` and `message`. A URL over 16 KiB is refused with `431`, so send a long message in a JSON body.
- A write that changes nothing (`outcome: "noop"`) records no pair. A merge commit carries its side commits' pair only when they all agree.
- A fork, a sandbox mount's commit, a bucket sync and a write through the S3 API record `null` for both.
- Shared volumes refuse both fields with `422 sharedfs_unsupported`.

## Redact versions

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

## Limits

| Limit | Value |
| --- | --- |
| Versions per `history` page | 200 |

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `commit_not_found` | 404 | No commit or tag of that name on a block volume. |
| `tag_not_found` | 404 | `untag` named a tag the volume does not have. |
| `quota_exceeded` | 403 | The volume is at its tag limit (`limit: "tags"`), or the organization at its volume limit (`limit: "volumes"`). |
| `block_unsupported` | 422 | A block volume restores whole. Leave out `path`. |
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

---
icon: RefreshCw
title: Volume history
description: Browse a volume's versions, tag one, restore it, or branch a new volume from it.
---

Every volume keeps earlier versions of its files. A commit is one version. A tag names a version, `restore` brings one back, and a [branch](volumes-branches.md) starts a new volume from one.

Open a volume in the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes) to browse its versions, tag one, restore it or branch from it.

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

A Disk commits each file API write and each mount commit. A Drive takes a version on its own once its writes settle. Call `vol.commit()` to take one now.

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

On a Drive, every mount sees the restore at once, and `"path": "/config"` restores one path.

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

## Compare two versions

List the files that changed between two versions of a Disk. Without `from` and `to`, it shows what the newest version changed.

```ts
const changes = await vol.diff({ from: "before-migration", to: "head" });
// [{ status: "modified", path: "/config.json", old_path: null, type: "file", before: {…}, after: {…} }, …]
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

`status` is `added`, `modified`, `deleted` or `renamed`. Pass `path` to list only the changes under one folder.

## How long versions are kept

By default, history keeps the newest 50 commits and every commit from the last 7 days, thinned to one per 10 minutes once older than an hour. A write through the API, a restore, a fork and any commit that names `on_behalf_of` or `message` are never thinned. A merge commit that carries a pair is not thinned either; one without a pair is thinned like a sandbox's commits. Tags are kept until you remove them, so tag anything you want to keep longer. A Disk can keep every commit, or keep a window of its own: see [Keep every version](#keep-every-version).

### Keep every version

A Disk takes its own `retention`, at create or by `PATCH`:

| `retention` | What history keeps |
|---|---|
| absent or `null` | The default: the newest 50 commits and every commit of the last 7 days, thinned after an hour. |
| `{"mode": "never_expire"}` | Every commit, for the life of the volume. Nothing expires and nothing is thinned. |
| `{"mode": "window", "days": D, "keep_last": K}` | The default rule with your numbers: the newest `K` commits and every commit of the last `D` days. `D` is 1 to 3,650, `K` is 1 to 100,000. |

```ts
const cfg = await client.volumes.create("config", { type: "block", retention: { mode: "never_expire" } });
await client.volumes.setRetention("config", { mode: "window", days: 90, keep_last: 1000 });
```
```python
cfg = client.volumes.create("config", type="block", retention={"mode": "never_expire"})
client.volumes.set_retention("config", {"mode": "window", "days": 90, "keep_last": 1000})
```
```bash
pt api POST /v1/volumes -d '{"name": "config", "type": "block", "retention": {"mode": "never_expire"}}'
pt api PATCH /v1/volumes/config -d '{"retention": {"mode": "window", "days": 90, "keep_last": 1000}}'
```
```curl
curl -X POST "$PT_API_URL/v1/volumes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "config", "type": "block", "retention": {"mode": "never_expire"}}'
curl -X PATCH "$PT_API_URL/v1/volumes/config" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"retention": {"mode": "window", "days": 90, "keep_last": 1000}}'
```

- A change takes effect at the next hourly retention run. When the new setting keeps less, the commits outside it expire, and their data is deleted 48 hours later. Tag anything you want to keep first.
- A `never_expire` volume may store up to 4 times its size (at least 400 GiB) of history. Past that, file API writes fail with `403 quota_exceeded`. Set `max_stored_bytes` to lower the budget, or switch to a window.
- A `never_expire` volume is billed for everything it stores, history included.
- Drives always use the default policy.

## Record who a change is for, and why

On a Disk, an API write can name who the change is for (`on_behalf_of`) and why (`message`). That covers a file write, an upload, a copy, a move, a removal, a new folder and a restore. Both are optional and are stored on the commit.

```ts
// The SDK does not send on_behalf_of or message. Use the API (cURL tab).
```
```python
# The SDK does not send on_behalf_of or message. Use the API (cURL tab).
```
```bash
pt api POST /v1/volumes/data/restore -d '{"to": "before-migration", "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration"}'
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/restore" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"to": "before-migration", "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration"}'
curl "$PT_API_URL/v1/volumes/data/commits?limit=1" -H "Authorization: Bearer $PT_TOKEN"
# {"commits": [{"id": "vc_...", "kind": "restore", "author": {"kind": "api_key", ...},
#   "on_behalf_of": {"kind": "agent", "id": "agt_7", "label": "Release agent"}, "message": "Undo the migration", ...}]}
```

- `on_behalf_of` is `{kind, id, label}`, all three required. `message` is up to 2,000 characters.
- `author` is still the API key or user that called. `on_behalf_of` sits next to it.
- `PUT files/content` and `DELETE files` take both as query parameters: `on_behalf_of_kind`, `on_behalf_of_id`, `on_behalf_of_label` and `message`.

## Redact versions

A redaction removes the content that one or more versions of a Disk added or changed, for good. Use it when a version holds data that must not stay, such as a credential written by mistake. Every other version reads as before.

> **Warning:** You cannot undo a redaction. Run it with `dry_run` first and read the plan.

```ts
const plan = await vol.redact(["vc_..."], { reason: "A credential was written by mistake", dryRun: true });
const done = await vol.redact(["vc_..."], { reason: "A credential was written by mistake", confirmDataLoss: true });
```
```python
plan = vol.redact(["vc_..."], reason="A credential was written by mistake", dry_run=True)
done = vol.redact(["vc_..."], reason="A credential was written by mistake", confirm_data_loss=True)
```
```bash
pt api POST /v1/volumes/data/redactions -d '{"commits": ["vc_..."], "reason": "A credential was written by mistake", "dry_run": true}'
pt api POST /v1/volumes/data/redactions -d '{"commits": ["vc_..."], "reason": "A credential was written by mistake", "confirm_data_loss": true}'
```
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

- **Dry run first.** `"dry_run": true` shows what would change and changes nothing. A real run needs `"confirm_data_loss": true` and a `reason`.
- **What it removes.** The content each named version added or changed. A redacted version stays in the history as a tombstone; its files and tags are deleted, and any call that names it answers `410 version_redacted`.
- **What it checks.** Every other version reads as before. If a kept version still serves the content as a file, the request fails with `409 content_still_live` and names the versions: add them to `commits`. A fork that holds the content fails it with `409 content_in_fork`.
- **What blocks it.** Mounts, uploads and merges on the affected versions (`409 redaction_blocked`, listed in `blockers`). Detach or wait, then retry. The head is never redactable: restore an earlier version or overwrite the content first.
- **Stored copies.** No image refers to the redacted data afterwards. Copies you made elsewhere (another volume, a download, a bucket sync) are not touched.

## Limits

| Limit | Value |
| --- | --- |
| Versions per `history` page | 200 (default 50) |
| Tags per volume | 100 |

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `commit_not_found` | 404 | No commit or tag of that name on a Disk. |
| `tag_not_found` | 404 | `untag` named a tag the volume does not have. |
| `quota_exceeded` | 403 | The volume is at its tag limit (`limit: "tags"`), or the organization at its volume limit (`limit: "volumes"`). |
| `block_unsupported` | 422 | A Disk restores whole. Leave out `path`. |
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

## See also

- [Branches](volumes-branches.md): start a new volume from a version
- [Volumes](volumes.md): create, mount and share volumes

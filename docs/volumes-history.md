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

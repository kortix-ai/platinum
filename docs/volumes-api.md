---
icon: Braces
title: Volumes API
description: The 16 volume operations, what each view and action does, and the earlier paths they replace.
---

Every volume call is one of 16 operations. A `GET` takes `view` to choose what to read. A `POST` takes `action` to choose what to do.

```bash
curl "$PT_API_URL/v1/volumes/data?view=usage" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/volumes/data?action=tag&tag=before-migration" -H "Authorization: Bearer $PT_TOKEN"
```

`{v}` is a volume's id or name. The [TypeScript](sdk/typescript.md) and [Python](sdk/python.md) SDKs and the [CLI](cli.md) make these calls for you.

## Operations

| Operation | What it does |
| --- | --- |
| `GET /v1/volumes` | Lists your volumes, or reads your limits |
| `POST /v1/volumes` | Creates a [Drive or a Disk](volumes.md#pick-a-type) |
| `GET /v1/volumes/{v}` | Reads one volume: its details, usage, mounts, versions or bucket |
| `PATCH /v1/volumes/{v}` | Changes its name, durability or retention |
| `DELETE /v1/volumes/{v}` | Deletes it |
| `POST /v1/volumes/{v}` | Acts on it: saves, restores, forks, converts or tags |
| `GET /v1/volumes/{v}/files` | Lists a folder, or reads one entry or a folder's size |
| `POST /v1/volumes/{v}/files` | Copies or moves files, or creates a folder or a link |
| `DELETE /v1/volumes/{v}/files` | Deletes a file or folder |
| `GET /v1/volumes/{v}/files/content` | Downloads a file |
| `PUT /v1/volumes/{v}/files/content` | Uploads a file |
| `POST /v1/volumes/{v}/source` | Connects, tests, syncs or disconnects a bucket |
| `POST /v1/volumes/s3-credentials` | Makes [S3 credentials](volumes-files.md#use-any-s3-client) |
| `GET /v1/sandboxes/{id}/volumes` | Lists the volumes a sandbox mounts |
| `POST /v1/sandboxes/{id}/volumes/{mount}` | Attaches a volume, or saves or refreshes a mount |
| `DELETE /v1/sandboxes/{id}/volumes/{mount}` | Detaches a volume |

## Views and actions

### `GET /v1/volumes`

| `view` | What it does | Also needs |
| --- | --- | --- |
| `volumes` (default) | The volumes of the organization |  |
| `limits` | The organization's volume quotas and what it uses of them |  |

### `POST /v1/volumes`

| `action` | What it does | Also needs |
| --- | --- | --- |
| `create` (default) | Create a Drive or a Disk |  |
| `test_source` | Test a bucket before a volume is made from it |  |

### `GET /v1/volumes/{v}`

| `view` | What it does | Also needs |
| --- | --- | --- |
| `details` (default) | The volume: type, size, limits, usage, connected bucket |  |
| `usage` | What the volume holds now |  |
| `mounts` | The sandboxes that mount it |  |
| `commits` | Saved versions, newest first |  |
| `commit` | One saved version (ref: a commit id, a tag or head) | `ref` |
| `tags` | Named versions |  |
| `diff` | What changed between two versions |  |
| `conflicts` | Conflict copies merges made, oldest first |  |
| `health` | Why a volume is stuck or behind |  |
| `conversion` | The latest conversion between a Disk and a Drive |  |
| `redaction` | One redaction (id) | `id` |
| `source` | The connected bucket |  |
| `source_runs` | Its sync runs |  |
| `s3_config` | CORS, lifecycle and upload rules of the volume as an S3 bucket |  |
| `wait` | Wait until every mount shows a version (commit) |  |
| `wait_mount` | Wait until one mount (mount) shows a version (commit) | `mount` |

### `POST /v1/volumes/{v}`

| `action` | What it does | Also needs |
| --- | --- | --- |
| `open` | Open the volume of this name, creating it when there is none |  |
| `commit` | Save a version now |  |
| `restore` | Go back to a saved version |  |
| `fork` | Make a new volume from this one or a version of it |  |
| `convert` | Convert between a Disk and a Drive |  |
| `tag` | Name a version (tag) | `tag` |
| `untag` | Remove a name (tag) | `tag` |
| `redact` | Remove versions' content for good |  |
| `keep_alive` | Keep a temporary volume |  |
| `s3_config` | Set CORS, lifecycle or upload rules (null removes one) |  |

### `GET /v1/volumes/{v}/files`

| `view` | What it does | Also needs |
| --- | --- | --- |
| `list` (default) | List a folder |  |
| `stat` | One file or folder |  |
| `usage` | File count and bytes under a path |  |

### `POST /v1/volumes/{v}/files`

| `action` | What it does | Also needs |
| --- | --- | --- |
| `copy` | Copy a file or folder (Disks) |  |
| `move` | Move or rename a file or folder |  |
| `folder` | Create a folder |  |
| `symlink` | Create a symbolic link (Drives) |  |
| `attributes` | Set permissions or modification time (Drives) |  |

### `POST /v1/volumes/{v}/source`

| `action` | What it does | Also needs |
| --- | --- | --- |
| `connect` (default) | Connect a bucket |  |
| `test` | Test the connected bucket |  |
| `sync` | Start an import, export or verify run |  |
| `cancel` | Cancel the running sync |  |
| `disconnect` | Disconnect the bucket |  |

### `POST /v1/sandboxes/{id}/volumes/{mount}`

| `action` | What it does | Also needs |
| --- | --- | --- |
| `attach` (default) | Attach a volume to a running sandbox |  |
| `commit` | Save this mount's changes |  |
| `pull` | Bring the latest version into this mount |  |

An unknown `view` or `action`, or one that lacks a value it needs, is refused with 400 `bad_request`.

## Earlier paths

These paths still work, with the same fields and answers. Published SDKs use them. New code should use the operation beside each one.

| Earlier path | Now |
| --- | --- |
| `GET /v1/volumes/limits` | `GET /v1/volumes?view=limits` |
| `POST /v1/volumes/sources/test` | `POST /v1/volumes?action=test_source` |
| `GET /v1/volumes/{v}/usage` | `GET /v1/volumes/{v}?view=usage` |
| `GET /v1/volumes/{v}/mounts` | `GET /v1/volumes/{v}?view=mounts` |
| `GET /v1/volumes/{v}/commits` | `GET /v1/volumes/{v}?view=commits` |
| `GET /v1/volumes/{v}/commits/{ref}` | `GET /v1/volumes/{v}?view=commit&ref=…` |
| `GET /v1/volumes/{v}/tags` | `GET /v1/volumes/{v}?view=tags` |
| `GET /v1/volumes/{v}/diff` | `GET /v1/volumes/{v}?view=diff` |
| `GET /v1/volumes/{v}/conflicts` | `GET /v1/volumes/{v}?view=conflicts` |
| `GET /v1/volumes/{v}/health` | `GET /v1/volumes/{v}?view=health` |
| `GET /v1/volumes/{v}/convert` | `GET /v1/volumes/{v}?view=conversion` |
| `GET /v1/volumes/{v}/redactions/{id}` | `GET /v1/volumes/{v}?view=redaction&id=…` |
| `GET /v1/volumes/{v}/source` | `GET /v1/volumes/{v}?view=source` |
| `GET /v1/volumes/{v}/source/runs` | `GET /v1/volumes/{v}?view=source_runs` |
| `GET /v1/volumes/{v}/s3-config` | `GET /v1/volumes/{v}?view=s3_config` |
| `GET /v1/volumes/{v}/wait` | `GET /v1/volumes/{v}?view=wait` |
| `GET /v1/volumes/{v}/mounts/{mount}/wait` | `GET /v1/volumes/{v}?view=wait_mount&mount=…` |
| `PUT /v1/volumes/{v}` | `POST /v1/volumes/{v}?action=open` |
| `POST /v1/volumes/{v}/commit` | `POST /v1/volumes/{v}?action=commit` |
| `POST /v1/volumes/{v}/restore` | `POST /v1/volumes/{v}?action=restore` |
| `POST /v1/volumes/{v}/fork` | `POST /v1/volumes/{v}?action=fork` |
| `POST /v1/volumes/{v}/convert` | `POST /v1/volumes/{v}?action=convert` |
| `PUT /v1/volumes/{v}/tags/{tag}` | `POST /v1/volumes/{v}?action=tag&tag=…` |
| `DELETE /v1/volumes/{v}/tags/{tag}` | `POST /v1/volumes/{v}?action=untag&tag=…` |
| `POST /v1/volumes/{v}/redactions` | `POST /v1/volumes/{v}?action=redact` |
| `POST /v1/volumes/{v}/heartbeat` | `POST /v1/volumes/{v}?action=keep_alive` |
| `PATCH /v1/volumes/{v}/s3-config` | `POST /v1/volumes/{v}?action=s3_config` |
| `GET /v1/volumes/{v}/files/stat` | `GET /v1/volumes/{v}/files?view=stat` |
| `GET /v1/volumes/{v}/files/usage` | `GET /v1/volumes/{v}/files?view=usage` |
| `POST /v1/volumes/{v}/files/copy` | `POST /v1/volumes/{v}/files?action=copy` |
| `POST /v1/volumes/{v}/files/move` | `POST /v1/volumes/{v}/files?action=move` |
| `POST /v1/volumes/{v}/files/folder` | `POST /v1/volumes/{v}/files?action=folder` |
| `POST /v1/volumes/{v}/files/symlink` | `POST /v1/volumes/{v}/files?action=symlink` |
| `PATCH /v1/volumes/{v}/files` | `POST /v1/volumes/{v}/files?action=attributes` |
| `POST /v1/volumes/{v}/source/test` | `POST /v1/volumes/{v}/source?action=test` |
| `POST /v1/volumes/{v}/source/sync` | `POST /v1/volumes/{v}/source?action=sync` |
| `POST /v1/volumes/{v}/source/cancel` | `POST /v1/volumes/{v}/source?action=cancel` |
| `DELETE /v1/volumes/{v}/source` | `POST /v1/volumes/{v}/source?action=disconnect` |
| `POST /v1/sandboxes/{id}/volumes/{mount}/commit` | `POST /v1/sandboxes/{id}/volumes/{mount}?action=commit` |
| `POST /v1/sandboxes/{id}/volumes/{mount}/pull` | `POST /v1/sandboxes/{id}/volumes/{mount}?action=pull` |
| `PUT /v1/volumes/{v}/s3-config` | `POST /v1/volumes/{v}?action=s3_config`. It changes only the rules you send, and `null` removes one |
| `GET /v1/sandboxes/{id}/volumes/{mount}` | `GET /v1/sandboxes/{id}/volumes`, and pick the mount |
| `…/files/upload` and the paths below it | An SDK, the CLI or an [S3 client](volumes-files.md#use-any-s3-client). See [Save several changes as one version](volumes-files.md#save-several-changes-as-one-version) |

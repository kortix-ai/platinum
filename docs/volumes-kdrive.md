---
icon: Folders
title: "Example: a versioned drive"
description: How KDRIVE builds a cloud drive with full version history on Platinum volumes.
---

[KDRIVE](https://kdrive.platinum.dev) is a cloud drive where every change is a version. It runs on Platinum volumes: each drive is one volume, and the drive's history is the volume's history.

This page maps each drive feature to the volume calls behind it. Use it as a blueprint for any app that stores user files and needs undo, history, or restore.

## Give each drive its own volume

A drive is one volume, named from the drive's id. `open` creates it on first use, so there is no separate provisioning step.

```ts
const vol = await client.volumes.open(`vx-${driveId}`);
```

One volume per drive keeps history, tags, limits, and restores scoped to that drive. A per-user `subdir` on one shared volume would put every user on one history.

## Map drive features to volume calls

| Drive feature | Volume call |
|---|---|
| Upload files and folders | upload, committed as one version |
| Rename, move, copy, delete | `files.move`, `files.copy`, `files.remove`, one commit each |
| Browse the drive as it was | `files.list`, `files.stat`, and reads with `at` |
| Version list for the drive | `history` |
| Name a version ("before launch") | `tag` |
| Restore the whole drive | `restore` |
| Restore one file | the file's blocks at an old commit, re-committed through upload |
| Duplicate a drive | `fork` at a commit |
| Share a link to a fixed version | `tag` on that commit |

The browser never calls Platinum. The KDRIVE API holds the token and makes every call server-side.

## Make every action one version

Each user action is a single commit, so the drive's history reads as a list of actions.

```ts
await vol.files.move("/Reports/q3.pdf", "/Archive/q3.pdf");   // one version
await vol.files.remove("/drafts", { recursive: true });       // one version
```

Uploads use the volume's upload API. The browser hashes the files in 1 MiB blocks and sends a plan first. KDRIVE checks names, conflicts, and quota before any bytes move, then sends only the blocks the volume does not already hold. The whole upload lands as one version.

## Record who changed what

A commit records counts, not paths or authors. KDRIVE keeps its own change ledger in Postgres: one row per action, with the paths it touched, who made it (a person or an agent), and its commit id.

- The ledger row is written before the volume call and finished with the commit id after it.
- A file's version list comes from the ledger, and each version is read back with `stat` at its commit.
- With no ledger rows, KDRIVE walks the commit chain instead.

## Keep named versions with tags

History keeps recent commits and thins older ones. A tag keeps its commit for as long as the tag exists, so anything a user names or shares is tagged.

```ts
await vol.tag(`cp-${checkpointId}`);       // a checkpoint on head
await vol.restore(`cp-${checkpointId}`);   // new commit; nothing is lost
```

| Tag | Used for |
|---|---|
| `cp-<id>` | Checkpoints: versions a user names and returns to by name |
| `ln-<id>` | Share links pinned to one version |

Both kinds share the volume's 100-tag limit. KDRIVE checks the remaining budget before it creates a checkpoint or a pinned link.

## Restore without losing anything

- **A whole drive:** `restore` adds a new commit that matches the old one. The version it replaced stays in history, so a restore can itself be reverted.
- **One file:** KDRIVE takes the file's block list at the old commit and commits it through the upload API at the file's path. The volume already holds those blocks, so they are not sent again. The rest of the drive is untouched.
- **A copy to explore:** `fork` creates a separate drive from any commit, instantly, at any size.

```ts
const copy = await vol.fork(`vx-${newDriveId}`, { at: commitId });
```

## Run the same code without Platinum

KDRIVE talks to storage through one interface with two drivers: Platinum, and an on-disk emulator for local development and tests. Both return the same error codes, so features are written once.

| Setting | Driver |
|---|---|
| `PT_API_URL` and `PT_TOKEN` set | Platinum |
| `VOLUMES_STORAGE=emulated` | On-disk emulator |

## Plan around the limits

| Limit | How KDRIVE handles it |
|---|---|
| 100 tags per volume | Counts checkpoints and pinned links against one budget. |
| 4 uploads in progress per organization | Queues uploads for a free slot instead of failing them. |
| History thinning | Tags anything a user names or shares, so it is kept. |
| Size of one volume | Checks the drive's quota before an upload or fork starts. |

See [Volumes](volumes.md#limits) for every limit by tier.

## See also

- **[Volumes](volumes.md)**: every volume call used on this page
- **[API keys](api-keys.md)**: the `volumes:read` and `volumes:write` scopes a server needs
- **[KDRIVE](https://kdrive.platinum.dev)**: the drive itself

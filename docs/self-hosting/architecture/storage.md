---
icon: Circuitry
title: Storage
description: Where sandbox disks, snapshots, templates and volumes live, on the host and in object storage.
---

A sandbox's disk lives on the host that runs it, as a copy-on-write clone of its template. With object storage, templates and stopped sandboxes are also stored as chunks in the bucket. Another host can then rebuild them.

## Know the data root

The host agent keeps its data under `DATA_ROOT`, default `/var/platinum/data`. It must be XFS with reflinks on: see [Hardware](../hardware.md#plan-the-disk-layout).

| Path | Contents |
|---|---|
| `templates/` | Template root filesystems, and the guest kernel in `templates/_kernel/` |
| `vms/<sandbox id>/` | The sandbox's disk, sockets and logs, and `stop-snap/` when it is stopped |
| `snapshots/<sandbox id>/` | The sandbox's user snapshots |
| `cas-chunks/` | The local chunk cache |

## Clone a disk per sandbox

On create, the host clones the template's root filesystem with a reflink. The clone shares blocks with the template until the sandbox writes, so a create copies no disk bytes.

## Know the two kinds of snapshot

| Kind | Made by | Contains | Where it lives |
|---|---|---|---|
| Stop snapshot | A stop | Memory, device state and the disk | `vms/<id>/stop-snap/`, and object storage when connected |
| User snapshot | `POST /v1/sandboxes/:id/snapshot` | The disk | `snapshots/<id>/` on the sandbox's host |

A user snapshot pauses the sandbox, clones its disk and resumes it. Restore, clone and fork boot from it.

## Store chunks by content

The host agent sends templates and stop snapshots to object storage as content-addressed chunks. Identical bytes are stored once, across templates, disks and memory images.

| Property | Value |
|---|---|
| Chunk size | 1 MiB |
| Address | SHA-256 of the chunk |
| Parallel transfers | `PT_CAS_PARALLELISM`, default `64`, at most `256` |
| Compression | Off by default. `PT_CAS_COMPRESS=zstd` compresses new chunks. |
| Local cache | `DATA_ROOT/cas-chunks/` |

Set the `PT_CAS_*` values in a host's `/etc/platinum/host.env`. A host reads a chunk from its local cache first, then from the bucket.

The control plane removes chunks that nothing references. It never deletes a chunk younger than 48 hours.

## Mount volumes

A volume is storage that outlives any sandbox. Its data lives in object storage, and the host mounts it into the sandbox. Volumes need object storage. See [Volumes](../../volumes.md) for how to use them.

## Archive, back up and restore

| Call | What the host does |
|---|---|
| `POST /v1/sandboxes/:id/archive` | Uploads a stopped sandbox to object storage and frees its local disk. |
| `POST /v1/sandboxes/:id/backup` | Copies the disk and uploads it. |
| `POST /v1/sandboxes/:id/restore-from-backup` | Downloads the backup and boots the disk. Memory is not restored. |

All three need object storage.

## Know the guarantees

- A create does not copy the template's disk bytes.
- Without object storage, nothing leaves the host: no cross-host templates, archives, backups or volumes.

See also: [Sandbox lifecycle](sandbox-lifecycle.md) · [Architecture overview](index.md)

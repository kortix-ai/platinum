---
icon: RefreshCw
title: Sandbox lifecycle
description: The states a sandbox moves through, and what the control plane and host do at each step.
---

A sandbox changes state as the control plane queues commands and host agents report results. A stop keeps the disk and, when it can, the memory. A delete removes both.

## Read the states

The control plane writes these states.

| State | Meaning |
|---|---|
| `provisioning` | The sandbox is placed and its create command is queued. The host has not reported yet. |
| `starting` | A start of a stopped sandbox is in progress. |
| `running` | The in-VM agent answered. |
| `stopping` | A stop or delete is in progress. |
| `stopped` | No micro-VM runs. The disk, and usually the memory, are saved. |
| `resuming` | A clone, fork or snapshot restore is booting. |
| `restoring` | The sandbox is being rebuilt from a backup. |
| `migrating` | The sandbox is moving to another host. |
| `archiving` | A stopped sandbox is uploading to object storage. |
| `archived` | The sandbox is stored only in object storage. |
| `unarchiving` | An archived sandbox is coming back to a host. |
| `failed-start` | A boot or restore failed. Start it again to retry. |
| `deleted` | The sandbox is deleted. |

The API's state list also has `pending`, `failed-provision` and `lost`. The control plane never writes them.

There is no `paused` state. `POST /v1/sandboxes/:id/pause` is an alias for stop.

## Create a sandbox

1. `POST /v1/sandboxes` checks the request, the template and the organization's quotas.
2. The control plane picks a `ready` host with enough free capacity. It reserves the capacity and queues the create command in one transaction.
3. The host's open poll returns at once with the command.
4. The host clones the template disk and starts `cloud-hypervisor`.
5. The in-VM agent answers, and the host reports `running`.

If the host never reports, the reconciler fails the create. The sandbox becomes `failed-start` and its capacity is released.

## Stop and start a sandbox

`POST /v1/sandboxes/:id/stop` saves the guest memory and keeps the disk. `POST /v1/sandboxes/:id/start` (or `/resume`) restores the memory, so processes continue where they stopped.

When the memory cannot be restored, the start boots the saved disk. Files are kept and processes are lost.

With object storage, a stopped sandbox can start on another host when its first host is gone or full. An `archived` sandbox is unarchived first. A preview URL request resumes a stopped sandbox, unless it was created with `auto_resume: false`.

## Snapshot, clone and fork

| Call | Result |
|---|---|
| `POST /v1/sandboxes/:id/snapshot` | A disk snapshot on the same host. The sandbox pauses briefly. |
| `POST /v1/sandboxes/:id/restore` | The sandbox boots from one of its snapshots. |
| `POST /v1/sandboxes/:id/clone` | A new sandbox boots from a snapshot. |
| `POST /v1/sandboxes/:id/fork` | A snapshot and a clone in one call. |

## Archive, back up and recover from host loss

These need [object storage](../object-storage.md).

- **Archive.** `POST /v1/sandboxes/:id/archive` uploads a stopped sandbox and frees its local disk. `auto_archive_days` does this on a schedule.
- **Backup.** `POST /v1/sandboxes/:id/backup` takes a backup now. `backup_interval_min` takes them on a schedule.
- **Restore from a backup.** `POST /v1/sandboxes/:id/restore-from-backup` boots the backed-up disk on a new placement. Memory is not restored.
- **Host loss.** A host with no heartbeat for 5 minutes becomes `lost`. After 10 minutes with no heartbeat, its running sandboxes with a recent backup are restored on another host. The rest become `failed-start`.

## Let the reconciler converge

The reconciler runs every 10 seconds on one control-plane process. Each pass marks silent hosts `lost`, and fails commands a host never answered. It fails over sandboxes on lost hosts, and applies auto-stop, auto-archive and auto-delete.

After a control-plane restart, the reconciler waits a full 5 minutes before it marks any host `lost`. A host is never judged silent while no control plane was there to hear it.

## Know the guarantees

- The placement, the sandbox and its create command commit together or not at all.
- A memory restore keeps processes and open files. A disk-only start or a backup restore does not.

See also: [Storage](storage.md) · [Architecture overview](index.md)

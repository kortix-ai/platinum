---
icon: Camera
title: Snapshots & persistence
description: Save a sandbox's disk at a point in time, roll back to it, or boot copies from it.
---

A snapshot saves a running sandbox's disk at one moment. Roll the sandbox back to it, or boot new sandboxes from it: one per attempt, rollout or branch of an agent's work.

A snapshot holds the disk only. Anything that should carry over must be in a file, not just in memory.

## Take and restore snapshots

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.connect("sbx_01K…");

const snap = await sbx.snapshot();
const snaps = await sbx.listSnapshots();
await sbx.restore({ snapshotId: snap.id });
await sbx.waitRunning();
await sbx.deleteSnapshot(snap.id);
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.connect("sbx_01K…")

snap = sbx.snapshot()
snaps = sbx.list_snapshots()
sbx.restore(snapshot_id=snap["id"])
sbx.wait_running()
sbx.delete_snapshot(snap["id"])
```
```bash
pt sandbox snapshot $SBX
pt sandbox snapshots $SBX
pt sandbox restore $SBX --snapshot snap_…
pt sandbox snapshot-rm $SBX snap_…
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/snapshot" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$SBX/snapshots" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"snapshot_id": "snap_…"}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/snapshots/snap_…" -H "Authorization: Bearer $PT_TOKEN"
```

- Snapshot and restore need a running sandbox.
- `restore` rolls the disk back and reboots the sandbox. Files made since the snapshot are gone, and files deleted since come back. With no id, it uses the latest snapshot.
- A sandbox keeps up to 32 snapshots, an organization 256. Delete old ones to make room.

### Strip secrets first

Wipe secrets from the disk before you share a snapshot. This changes the running sandbox too.

```ts
await sbx.snapshot({ scrub_env: ["OPENAI_API_KEY"], clear_ssh_keys: true, clear_tmp: true });
```
```python
sbx.snapshot(scrub_env=["OPENAI_API_KEY"], clear_ssh_keys=True, clear_tmp=True)
```

`scrub_env` removes those variables from `/etc/pt-env` and `/etc/environment`. `clear_ssh_keys` removes every user's `authorized_keys` and private keys. `clear_tmp` empties `/tmp` and `/var/tmp`. If a secret can't be removed, the snapshot fails.

## Clone or fork a sandbox

`clone` boots a new sandbox from one of this sandbox's snapshots, the latest if you don't pass one. `fork` takes a snapshot and clones it in one call.

```ts
const c = await sbx.clone({ snapshotId: snap.id });
const f = await sbx.fork();
const child = await client.sandboxes.connect(f.id);
await child.waitRunning();
```
```python
c = sbx.clone(snapshot_id=snap["id"])
f = sbx.fork()
child = client.sandboxes.connect(f["id"])
child.wait_running()
```
```bash
pt sandbox clone $SBX --snapshot snap_…
pt sandbox fork $SBX
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/clone" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"snapshot_id": "snap_…"}'
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/fork" -H "Authorization: Bearer $PT_TOKEN"
```

- The parent keeps running. The copy boots fresh from the disk, without its memory or processes.
- Each copy gets the parent's full CPU, RAM and disk, and its auto-stop, archive, delete and resume settings.
- [Volumes](volumes.md) aren't copied. Detach them first, or you get `volume_busy`.

## Back up and restore from backup

A backup copies a running sandbox's disk off its host, so the sandbox survives losing the host.

```ts
await sbx.backup();
await sbx.restoreFromBackup();
```
```python
sbx.backup()
sbx.restore_from_backup()
```
```bash
pt sandbox backup $SBX
pt sandbox restore-from-backup $SBX
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

`backup` runs in the background. `restore-from-backup` boots the latest backup on a fresh host, files only. It answers `409` until a backup exists.

### Know what a backup protects

- A running sandbox is backed up about 3 minutes after create, then every `backup_interval_min` minutes (default `60`, `0` for off).
- Each backup replaces the last. For points in time, use snapshots.
- If a host is unreachable for about 15 minutes, its sandboxes restart elsewhere from backups up to 1.5 × `backup_interval_min` old. Later writes and all memory are lost.
- With an older backup, or none, the sandbox goes to `failed-start`. Call `restore-from-backup` to accept the older copy.

## Compare what survives what

| Operation | You get | Memory and processes |
|---|---|---|
| [`stop` → `start`](sandboxes.md#stop-and-start) | The same sandbox, paused | Kept, when `memory_saved` is `true` |
| [`archive` → `start`](sandboxes.md#archive-and-delete) | The same sandbox, from cold storage | |
| `snapshot` → `restore` | The same sandbox, rolled back | Lost |
| `clone` · `fork` | A new sandbox | Lost |
| `backup` → `restore-from-backup` | The same sandbox, on a new host | Lost |

Anything that boots from disk starts your processes from scratch.

## Errors

| Code | Status | Meaning |
|---|---|---|
| `sandbox_not_running` | 409 | Snapshot, restore and fork need a running sandbox. |
| `snapshot_limit` | 409 | At the cap. `scope` says sandbox or org. Delete some. |
| `volume_busy` | 409 | Detach the volumes, then clone or fork. |
| `scrub_unsupported_agent` | 409 | The template is too old to scrub. Rebuild it. |
| `relocation_snapshot_unavailable` | 503 | The host was lost before a stop finished saving. Call `restore-from-backup`. |

## See also

- **[Sandboxes](sandboxes.md)**: stop, start, archive and retention
- **[Templates](templates.md)**: start sandboxes with processes already running
- **[Volumes](volumes.md)**: storage with its own history
- **[RL environments, cloned per rollout](/blog/rl-environments-fork)**: one prepared environment, a clone per rollout

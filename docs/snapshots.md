---
icon: Camera
title: Snapshots & persistence
description: What survives what — stop/start, snapshot/restore, clone, fork, and backup.
---

A sandbox's state can outlive it — pause, roll back, duplicate, branch, or recover after host loss:

| Operation | Captures | You get | Use when |
|---|---|---|---|
| [`stop` / `start`](sandboxes.md) | disk; memory too for cold-boot-origin sandboxes | same sandbox back — memory resume (~1.2 s, processes intact) or cold boot (~2–3 s, processes restart) | pausing work, saving compute |
| [`archive`](sandboxes.md#archive) | the stopped VM's whole directory (disk + stop snapshot) to cold storage | same sandbox, auto-unarchived on `start`/`resume`/inbound HTTP | stopped for days, keep it cheap |
| `backup` → `restore-from-backup` | disk of a **running** sandbox, copied off-host (S3) | same sandbox cold-booted on a fresh host | host loss, disaster recovery |
| `snapshot` → `restore` | disk at a point in time (no memory) | same sandbox rolled back | checkpoints, undo |
| `clone` | an existing snapshot | **new** sandbox from that snapshot | duplicate a prepared box |
| `fork` | snapshot + clone in one call | **new** sandbox beside the still-running parent | branch a live workspace |

Snapshots capture disk only. Restores, clones, and forks cold-boot — daemons, open sockets, and `/tmp` do not survive. Memory survives only the stop path, archives, and stateful template captures.

Each sandbox's **Snapshots** tab in the [dashboard](https://platinum.dev/dashboard#sandboxes) takes, restores, and deletes snapshots; **Fork** is a sandbox-level action.

## Take, list, and restore snapshots

The sandbox must be `running` to snapshot; `restore` rolls it back (latest unless you pass one).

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
from platinum import Platinum
client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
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
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"snapshot_id": "snap_…"}'
```

- After a restore, files created after the snapshot are gone; files deleted after it come back.
- Scrub flags `{ scrub_env: [...], clear_tmp: true, clear_ssh_keys: true }` (Python: bare kwargs) wipe secrets before the copy — use them before sharing.
- Snapshots are full rootfs copies, kept on host disk until deleted.

## Clone or fork a sandbox

`clone` boots a **new** sandbox from one of this sandbox's snapshots (latest when omitted); `fork` does both in one call.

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

The parent keeps running untouched. Children land on the parent's host, each reserving the parent's full cpu/ram/disk fail-closed. Fan-out caps at that host's headroom.

## Back up and restore from backup

`backup` copies a **running** sandbox's disk off-host without disrupting it.

```ts
const b = await sbx.backup();
const r = await sbx.restoreFromBackup();
```
```python
b = sbx.backup()
r = sbx.restore_from_backup()
```
```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

- Requires S3 configured on the host; state stays `running` throughout.
- Backups also run automatically every 60 min per sandbox by default. The interval is not API-settable — call `backup` yourself for a tighter cadence.
- `restore-from-backup` **cold-boots** the latest backup: files as of the backup survive, process state does not.

Host loss recovers itself. A host silent long enough is marked `lost`, and its running sandboxes restore from backup automatically. That needs a backup fresh enough relative to the sandbox's backup interval — a staler one marks the sandbox `failed-start` instead of silently losing data.

## Spawn warm sandboxes from a template

For sandboxes that come up warm — processes already running, memory included — build a [template](templates.md) with stateful capture. The builder snapshots the live VM once your readiness condition passes, and spawns fork that image.

## Handle limits and errors

| Operation | Limits & errors |
|---|---|
| `snapshot` | small rootfs ~0.2 s, 8 GiB 80–90 s. Past 180 s: `202 { state: "in_progress" }` — poll the list. Non-admin keys: burst of 5 per sandbox, then 1/s, then `429` |
| `clone` / `fork` | fork reaches a running child in ~3.5 s. Full host: `503` with `code: "capacity"`. A fork that `503`s has taken its snapshot — `clone` from the `snapshot_id` in the error body once capacity frees |
| `backup` | concurrent call: `409` |
| `restore-from-backup` | never backed up: `409`. Host re-pick pinned to the old host's CPU family: `503` if none has capacity |
| Backup progress | `GET /v1/sandboxes/:id` — `backupState` (`none \| pending \| completed \| error`), `backupS3Key`, `backupSizeBytes`, `lastBackupAt` |

## See also

- **[Sandboxes](sandboxes.md)** — stop/start, archive, `auto_archive_days`, lifecycle states
- **[Templates](templates.md)** — build routes, stateful capture, warm spawns
- **[Volumes](volumes.md)** — data that moves between sandboxes without snapshots
- **[API reference](/docs/api)** — full request/response shapes

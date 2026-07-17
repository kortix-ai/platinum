---
icon: Camera
title: Snapshots & persistence
description: What survives what — stop/start, snapshot/restore, clone, fork, and backup.
---

Snapshot a sandbox to roll it back later, clone it into a new one, fork a live workspace, or back it up off-host. Manage snapshots from each sandbox's **Snapshots** tab in the [dashboard](https://platinum.dev/dashboard#sandboxes) or via the API below.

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
- Each snapshot is a full disk copy, kept until you delete it.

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

The parent keeps running untouched. Each fork reserves the parent's full cpu, ram, and disk, so you can only fan out as far as capacity allows.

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

- Requires off-host backup storage to be configured. The sandbox stays `running` throughout.
- Backups also run automatically every 60 min per sandbox. Call `backup` yourself for a tighter cadence.
- `restore-from-backup` **cold-boots** the latest backup: files as of the backup survive, process state does not.

If a host goes down, its running sandboxes restore from their latest backup automatically. A backup too stale to restore safely marks the sandbox `failed-start` rather than losing data silently.

## Compare what survives what

| Operation | Captures | You get | Use when |
|---|---|---|---|
| [`stop` / `start`](sandboxes.md) | disk; memory too for cold-boot-origin sandboxes | same sandbox back — memory resume (~1.2 s, processes intact) or cold boot (~2–3 s, processes restart) | pausing work, saving compute |
| [`archive`](sandboxes.md#archive) | the stopped VM's whole directory (disk + stop snapshot) to cold storage | same sandbox, auto-unarchived on `start`/`resume`/inbound HTTP | stopped for days, keep it cheap |
| `backup` → `restore-from-backup` | disk of a **running** sandbox, copied off-host (S3) | same sandbox cold-booted on a fresh host | host loss, disaster recovery |
| `snapshot` → `restore` | disk at a point in time (no memory) | same sandbox rolled back | checkpoints, undo |
| `clone` | an existing snapshot | **new** sandbox from that snapshot | duplicate a prepared box |
| `fork` | snapshot + clone in one call | **new** sandbox beside the still-running parent | branch a live workspace |

Snapshots capture disk only. Restores, clones, and forks cold-boot — daemons, open sockets, and `/tmp` do not survive. Memory survives only the stop path, archives, and stateful template captures.

## Spawn warm sandboxes from a template

For sandboxes that come up warm — processes already running, memory included — build a [template](templates.md) with stateful capture. The builder captures the live sandbox once your readiness check passes, and new sandboxes fork that image.

## Handle limits and errors

| Operation | Limits & errors |
|---|---|
| `snapshot` | small rootfs ~0.2 s, 8 GiB 80–90 s. Past 180 s: `202 { state: "in_progress" }` — poll the list. Non-admin keys: burst of 5 per sandbox, then 1/s, then `429` |
| `clone` / `fork` | fork reaches a running child in ~3.5 s. Full host: `503` with `code: "capacity"`. A fork that `503`s has taken its snapshot — `clone` from the `snapshot_id` in the error body once capacity frees |
| `backup` | concurrent call: `409` |
| `restore-from-backup` | never backed up: `409`. No host with capacity: `503` |
| Backup progress | `GET /v1/sandboxes/:id` — `backupState` (`none \| pending \| completed \| error`), `backupSizeBytes`, `lastBackupAt` |

## See also

- **[Sandboxes](sandboxes.md)** — stop/start, archive, `auto_archive_days`, lifecycle states
- **[Templates](templates.md)** — build routes, stateful capture, warm spawns
- **[Volumes](volumes.md)** — data that moves between sandboxes without snapshots
- **[API reference](/docs/api)** — full request/response shapes

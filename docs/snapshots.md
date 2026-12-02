---
icon: Camera
title: Snapshots & persistence
sidebarTitle: "Snapshots & forks"
description: Snapshot, restore, clone and fork a running Platinum sandbox, back it up, and see exactly what each operation keeps.
---

Fork a running Platinum sandbox in one call: the parent keeps running, and the fork boots from a copy of its disk. A snapshot is that copy, a full image of a sandbox's disk at one point in time. Restore rolls a sandbox back to it, and clone boots new sandboxes from it, as many as you need for parallel attempts. Manage snapshots in each sandbox's **Snapshots** tab in the [dashboard](https://www.platinum.dev/dashboard#sandboxes) or with the API below.

## Take, list, restore, and delete snapshots

The sandbox must be `running` before you snapshot it. `restore` rolls the sandbox back. It uses the latest snapshot unless you pass an id.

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
pt sandbox restore $SBX --snapshot snap_…
pt sandbox snapshot-rm $SBX snap_…
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/snapshot" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/sandboxes/$SBX/snapshots" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"snapshot_id": "snap_…"}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/snapshots/snap_…" -H "Authorization: Bearer $PT_TOKEN"
```

- A restore deletes files created after the snapshot. Files deleted after the snapshot come back.
- Scrub flags wipe secrets from the sandbox's disk before the snapshot is taken, so a clone of it never sees them. They change the running sandbox too.
  - `scrub_env: ["KEY", …]` removes those variables from `/etc/pt-env` and `/etc/environment`, and from s6's envdir when it is on disk. A clone boots without them.
  - `clear_ssh_keys: true` empties every user's `authorized_keys` and deletes their private keys (`~/.ssh/id_*` and any other file in `.ssh` holding a private key). Public keys, `known_hosts` and `config` stay.
  - `clear_tmp: true` empties `/tmp` and `/var/tmp`.
  - The snapshot fails instead of capturing a secret it could not remove.
  - A sandbox whose template predates the agent that can scrub gets `409 scrub_unsupported_agent`: rebuild the template and snapshot a sandbox created from it. If the agent does not answer its capability probe, the answer is `503 scrub_unverifiable`; retry.
- Each snapshot is a full disk copy. It stays until you delete it.

## Clone or fork a sandbox

`clone` boots a **new** sandbox from one of this sandbox's snapshots. It uses the latest snapshot when you omit the id. `fork` takes a snapshot and clones it in one call.

Each fork reserves the parent's full cpu, ram, and disk. Capacity limits how far you can fan out.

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
  -d '{"snapshot_id": "snap_…"}'
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{}'
```

The parent keeps running untouched. The fork cold-boots from disk. It does not carry memory or processes.

A clone or fork keeps the parent's `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days` and `auto_resume`.

Snapshots, clones, and forks cover the sandbox's own disk, not its [volumes](volumes.md). A volume keeps its own history. `clone` and `fork` fail with `volume_busy` while the source has volumes mounted: detach them first, then attach them to the new sandbox.

## Back up and restore from backup

`backup` copies a **running** sandbox's root filesystem off-host. It pauses the sandbox for the copy, then resumes it. The tar and upload run in the background.

`restore-from-backup` **cold-boots** the latest completed backup, and answers `409` until one has completed. Files as of the backup survive. Process state does not.

```ts
const b = await sbx.backup();
const r = await sbx.restoreFromBackup();
```
```python
b = sbx.backup()
r = sbx.restore_from_backup()
```
```bash
pt sandbox backup $SBX
pt sandbox restore-from-backup $SBX
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

Call `backup` yourself when you need a fresher copy than the automatic schedule gives.

### Know what a backup protects

| Property | Automatic backups |
|---|---|
| When | Only while the sandbox is `running`. The first one about 3 minutes after the sandbox is created, then whenever the last completed backup is older than `backup_interval_min` (default `60`). `0` turns automatic backups off; a manual `backup` still works. |
| What | The root disk. Memory and running processes are not backed up. |
| How many | One per sandbox. Each backup overwrites the last, so there is no backup history. Use [snapshots](#take-list-restore-and-delete-snapshots) for points in time. |
| Not covered | Sandboxes whose root disk is a [volume](volumes.md) (the volume keeps its own copy), and runtimes without snapshot support. |

When a host is lost:

- After the host has been silent for 10 minutes, each of its running sandboxes is restored on another host from its backup. This happens only when that backup is at most 1.5 × `backup_interval_min` old (90 minutes at the default). With `backup_interval_min: 0`, a manual backup is restored whatever its age.
- Disk writes made after that backup are lost, and so is all memory. At the default interval that can be up to about 90 minutes of disk writes.
- With an older backup, or none, the sandbox goes to `failed-start` instead. Its disk stays on the lost host, and any backup stays in storage. Call `restore-from-backup` to accept the older copy.
- A `stop` answers before its snapshot has finished copying off the host. If the host is lost before that copy completes, `start` answers `503` with `code: "relocation_snapshot_unavailable"`. Call `restore-from-backup` to boot the last backup (disk only) on another host.

## Compare what survives what

| Operation | You get | Use when |
|---|---|---|
| [`stop` / `start`](sandboxes.md) | the same sandbox, its memory and running processes; `restore` says if only the disk came back | pause work, bill only the disk |
| [`archive`](sandboxes.md#archive) | the same sandbox, restored on next `start` | stopped for days, keep it cheap |
| `backup` → `restore-from-backup` | the same sandbox on a fresh host | host loss, disaster recovery |
| `snapshot` → `restore` | the sandbox rolled back to a point in time | checkpoints, undo |
| `clone` | a **new** sandbox from a snapshot | duplicate a prepared sandbox |
| `fork` | a **new** sandbox beside the running parent | branch a live sandbox |

Only `stop`/`start` and `archive` keep memory and running processes. The other operations start from disk alone. Processes restart and `/tmp` does not survive.

## See also

- **[Sandboxes](sandboxes.md)** — stop/start, archive, `auto_archive_days`, lifecycle states
- **[Templates](templates.md)** — build routes, stateful capture, warm spawns
- **[Volumes](volumes.md)** — persistent, versioned disks shared across sandboxes
- **[RL environments, cloned per rollout](/blog/rl-environments-fork)** — snapshot a prepared environment once, clone a sandbox per rollout
- **[API reference](/docs/api)** — full request/response shapes

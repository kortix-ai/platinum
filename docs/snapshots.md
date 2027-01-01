---
icon: Camera
title: Snapshots & forks
description: Snapshot a running sandbox's disk, roll it back, clone or fork it into new sandboxes, and back it up off its host.
---

Platinum (platinum.dev) snapshots and forks a running sandbox: a snapshot copies the sandbox's disk at one moment, and a fork boots a new sandbox from that disk in one call while the source keeps running. Each sandbox is an isolated microVM.

A snapshot holds the disk only: memory and processes are not in it. Use it to roll the sandbox back, or to boot new sandboxes from the same state for parallel attempts. A restored, cloned or forked sandbox starts its processes again with an empty `/tmp`; only [stop and start](sandboxes-lifecycle.md) keep memory and processes ([what a stopped sandbox keeps](/blog/stop-keeps-memory)).

For reinforcement learning (RL) environments for coding agents, prepare one sandbox, take one snapshot, and clone a fresh sandbox per rollout: every clone starts from the same disk, boots its own kernel, and shares no memory with the others ([a worked RL batch](/blog/rl-environments-fork)). Each clone counts against your organization's [sandbox limits](billing.md#sandbox-limits).

| Snapshot and fork | Price or limit |
| --- | --- |
| Snapshot data | $0.000072 per GiB-hour ($0.0526 per GiB-month), billed until you delete the snapshot or its sandbox |
| Clone or fork | a new sandbox billed as one: $0.0324 per vCPU-hour, $0.0108 per GiB-hour RAM, $0.000072 per GB-hour disk ([Billing](billing.md)) |
| Snapshots per sandbox | 32 |
| Snapshots per organization | 256 |
| Snapshot rate per sandbox | a burst of 5, then 1 per second |

Take snapshots in the **Snapshots** tab of a sandbox in the [dashboard](https://www.platinum.dev/dashboard#sandboxes).

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });

const f = await sbx.fork();
// { id: "sbx_…", forked_from: "sbx_…", snapshot_id: "snap_…", state: "resuming", … }
const copy = await client.sandboxes.connect(f.id);
await copy.waitRunning({ timeoutMs: 120_000 });

await copy.delete();
await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)

f = sbx.fork()
copy = client.sandboxes.connect(f["id"])
copy.wait_running(timeout=120)

copy.delete()
sbx.delete()
```

The fork is a new sandbox booted from a copy of the source's disk. The source keeps running.

## Pick an operation

| Operation | You get | Use it to |
|---|---|---|
| `snapshot` → `restore` | the same sandbox, rolled back to the snapshot | undo changes |
| `snapshot` → `clone` | a new sandbox from a snapshot you took | start many copies of a prepared state |
| `fork` | a new sandbox from the disk as it is now | branch a running sandbox in one call |
| `backup` → `restore-from-backup` | the same sandbox from its off-host copy | recover from a lost host |

All four start from the disk alone. Processes start again, and `/tmp` is empty. Only [stop and start](sandboxes-lifecycle.md) keep memory and processes.

## Take a snapshot

In the dashboard, open the sandbox, go to **Snapshots**, and click **Snapshot now**.

Take a snapshot of a `running` sandbox. A snapshot stays until you delete it or its sandbox.

```ts
const snap = await sbx.snapshot();
// { id: "snap_…", sandbox_id: "sbx_…", size_bytes: 2147483685, took_ms: 43, signed: true }
const snaps = await sbx.listSnapshots();
await sbx.deleteSnapshot(snap.id);
```
```python
snap = sbx.snapshot()
snaps = sbx.list_snapshots()
sbx.delete_snapshot(snap["id"])
```
```bash
pt sandbox snapshot $SBX
pt sandbox snapshots $SBX
pt sandbox snapshot-rm $SBX snap_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/snapshot" -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/snapshots" -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/snapshots/snap_…" -H "Authorization: Bearer $PT_TOKEN"
```

The call waits up to 180 seconds for the copy. A slower snapshot returns `202` with `state: "in_progress"` and its `id`. List the snapshots until that `id` appears.

### Remove secrets before the snapshot

Pass scrub flags to remove secrets from the disk before the copy. They change the running sandbox too.

```ts
const snap = await sbx.snapshot({ scrub_env: ["API_TOKEN"], clear_ssh_keys: true, clear_tmp: true });
```
```python
snap = sbx.snapshot(scrub_env=["API_TOKEN"], clear_ssh_keys=True, clear_tmp=True)
```
```bash
# no CLI flag: use the SDK or cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/snapshot" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"scrub_env":["API_TOKEN"],"clear_ssh_keys":true,"clear_tmp":true}'
```

| Flag | What it removes |
|---|---|
| `scrub_env` | Those environment variables, from every file the sandbox wrote them to. |
| `clear_ssh_keys` | Every user's `authorized_keys` and private keys. |
| `clear_tmp` | The contents of `/tmp` and `/var/tmp`. |

## Restore a snapshot

Roll a `running` sandbox back to a snapshot. With no id, it uses the latest snapshot.

```ts
await sbx.restore({ snapshotId: snap.id });
// { id: "sbx_…", snapshot_id: "snap_…", state: "resuming" }
await sbx.waitRunning({ timeoutMs: 120_000 });
```
```python
sbx.restore(snapshot_id=snap["id"])
sbx.wait_running(timeout=120)
```
```bash
pt sandbox restore $SBX --snapshot snap_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"snapshot_id":"snap_…"}'
```

Files created after the snapshot are gone. Files deleted after it come back. The sandbox boots again from the restored disk.

## Clone a snapshot

Boot a new sandbox from one of this sandbox's snapshots. With no id, it uses the latest snapshot.

```sandbox-motion
clone
One snapshot starts many sandboxes with the same prepared state.
```

```ts
const c = await sbx.clone({ snapshotId: snap.id });
const copy = await client.sandboxes.connect(c.id);
await copy.waitRunning({ timeoutMs: 120_000 });
```
```python
c = sbx.clone(snapshot_id=snap["id"])
copy = client.sandboxes.connect(c["id"])
copy.wait_running(timeout=120)
```
```bash
pt sandbox clone $SBX --snapshot snap_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/clone" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"snapshot_id":"snap_…"}'
```

A clone has the size of its source, counts against your organization's total, and keeps the source's [cleanup timers](sandboxes-auto-stop.md).

## Keep snapshots after the sandbox

With durable snapshots on for your organization, a snapshot stays when you delete its sandbox. Boot new sandboxes from it by its id, and delete it when you no longer need it. Ask support to turn on durable snapshots. The setting applies to snapshots taken after that.

```ts
// a new sandbox from the snapshot, also after its sandbox was deleted
const copy = await client.sandboxes.fromSnapshot("snap_…", { waitForRunning: true });

// find it, or delete it, by its id alone
const snap = await client.snapshots.get("snap_…");   // { …, durable: true, sandbox_deleted: true }
await client.snapshots.delete("snap_…");
```
```python
copy = client.sandboxes.from_snapshot("snap_…", wait_for_running=True)

snap = client.snapshots.get("snap_…")
client.snapshots.delete("snap_…")
```
```bash
# no porcelain command: pt api sends the raw request
pt api POST "/v1/sandboxes/from-snapshot" --query "wait_for_state=running" -d '{"snapshot_id":"snap_…"}'
pt api GET /v1/sandboxes/snapshots/snap_…
pt api DELETE /v1/sandboxes/snapshots/snap_…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/from-snapshot?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"snapshot_id":"snap_…"}'
# {"id":"sbx_…","snapshot_id":"snap_…","snapshot_of":"sbx_…","state":"running"}
curl -sS "$PT_API_URL/v1/sandboxes/snapshots/snap_…" -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/snapshots/snap_…" -H "Authorization: Bearer $PT_TOKEN"
```

The new sandbox has the size of the snapshot's sandbox. It boots on the host that holds the snapshot. A kept snapshot bills and counts toward your organization's snapshot limit until you delete it. An API key scoped to one sandbox cannot use these calls.

## Fork a sandbox

In the dashboard, open the menu of a running sandbox and click **Fork**.

Fork a `running` sandbox to snapshot it and boot a copy in one call.

```sandbox-motion
fork
A fork snapshots the source and boots a copy. The source keeps running.
```

```ts
const f = await sbx.fork();
```
```python
f = sbx.fork()
```
```bash
pt sandbox fork $SBX
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/fork" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","forked_from":"sbx_…","snapshot_id":"snap_…","state":"resuming",…}
```

The source keeps running. The copy has the source's size and [cleanup timers](sandboxes-auto-stop.md), and counts against your organization's total.

## Back up a sandbox

A backup copies a running sandbox's disk off its host. Platinum takes backups for you. Call `backup` when you need a fresher copy.

```ts
await sbx.backup();
// { id: "sbx_…", backup_state: "pending" }
await sbx.restoreFromBackup();
// { id: "sbx_…", state: "restoring", … }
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
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup" -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

`restore-from-backup` boots the sandbox from its latest completed backup.

| Property | Automatic backups |
|---|---|
| When | While the sandbox is `running`: about 3 minutes after create, then each time the last backup is older than `backup_interval_min` (60 by default). |
| What | The disk. Memory and processes are not backed up. |
| How many | One per sandbox. Each backup replaces the last. Use snapshots for points in time. |
| Turn off | Create the sandbox with `backup_interval_min: 0`. A `backup` call still works. |

When a sandbox's host stops answering for about 15 minutes, Platinum restores the sandbox on another host from its backup. It does so only when the backup is at most 1.5 × `backup_interval_min` old: 90 minutes by default. Disk writes after the backup are lost. With an older backup, or none, the sandbox goes to `failed-start` and its backup stays. Call `restore-from-backup` to accept the older copy.

## Limits

| Limit | Value |
|---|---|
| Snapshots per sandbox | 32 |
| Snapshots per organization | 256 |
| Snapshot rate per sandbox | a burst of 5, then 1 per second |
| `backup_interval_min` | 0 to 43,200 |

## Errors

| Status | `code` | Cause |
|---|---|---|
| `402` | `insufficient_credits` | Your organization is out of credits. Add credits. |
| `404` | none | The sandbox has no snapshot with that id. |
| `404` | `snapshot_not_found` | No snapshot with that id in your organization. |
| `409` | `volume_busy` | A clone or fork source has [volumes](volumes.md) mounted. Detach them, copy, then mount them on the copy. |
| `409` | `sandbox_not_running` | Snapshot, restore and fork need a `running` sandbox. |
| `409` | `snapshot_limit` | 32 snapshots on the sandbox, or 256 in the organization. Delete one. |
| `409` | `scrub_unsupported_agent` | The template is too old to scrub. Rebuild it. |
| `409` | none | `restore-from-backup` on a sandbox with no backup. |
| `429` | `pool_exceeded` | The copy would pass your organization's total. Stop or delete sandboxes. |
| `429` | `rate_limited` | Over the snapshot rate. |
| `410` | `snapshot_gone` | A create from a snapshot that went with its sandbox, or with its host. Delete it to stop its bill. |
| `503` | `capacity` | A clone or fork boots on its source's host, and that host is full. A failed fork keeps its snapshot: clone its `snapshot_id` later instead of forking again. |
| `503` | `snapshot_host_unavailable` | The host that holds the snapshot is not available. Try again later. |
| `503` | `scrub_unverifiable` | The sandbox did not answer the scrub check. Try again. |

## Billing

A snapshot you take bills the blocks it holds on disk until you delete it or its sandbox; a [kept snapshot](#keep-snapshots-after-the-sandbox) until you delete it. A clone or a fork is a new sandbox and bills as one. See [Billing](billing.md#snapshots-and-volumes) for rates.

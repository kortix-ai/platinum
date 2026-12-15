---
icon: ListBullets
title: Sandbox events
sidebarTitle: Events
description: Read what happened to a sandbox, such as failed starts, memory that did not come back, disk pressure and resizes.
---

A sandbox's events tell you what happened to it that a call did not answer. Read them when a sandbox failed to start, lost its memory on a start, or ran low on disk.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.connect("sbx_01K…");

const { events, next_cursor } = await sbx.events({ limit: 50 });
// { events: [{ id: "evt_…", time: "…", type: "disk_resized", severity: "info",
//   message: "The sandbox's disk resize was applied or scheduled.", detail: { disk_gb: 3 } }],
//   next_cursor: null }
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.connect("sbx_01K…")

page = sbx.events(limit=50)
# {'events': [{'id': 'evt_…', 'type': 'disk_resized', 'severity': 'info', …}], 'next_cursor': None}
```

Events come newest first. Each one has an `id`, a `time`, a `type`, a `severity`, a `message` and a `detail` object of numbers.

## Read the events

Read a page of events, then pass `next_cursor` as `before` for older ones.

```ts
const page = await sbx.events({ limit: 50 });
const older = page.next_cursor ? await sbx.events({ before: page.next_cursor }) : null;
```
```python
page = sbx.events(limit=50)
older = sbx.events(before=page["next_cursor"]) if page["next_cursor"] else None
```
```bash
pt sandbox events $SBX --limit 50
```
```curl
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/events?limit=50" -H "Authorization: Bearer $PT_TOKEN"
```

`next_cursor` is `null` on the last page.

## Look up an event type

| `type` | What happened |
|---|---|
| `start_failed` | The sandbox failed to start. |
| `start_retried` | A start or a restore did not finish and was tried again. |
| `memory_not_restored` | The sandbox started from its disk. Processes and memory from before the stop are gone. |
| `memory_not_saved` | A stop saved only the disk. The next start cold-boots. |
| `stop_not_saved` | A stop could not save the sandbox. Restore it from a [backup](snapshots.md#back-up-a-sandbox). |
| `resume_deferred` | The sandbox stays stopped and gets a new host on its next start. |
| `resume_retried` | A start on another host failed. The sandbox stays stopped with its saved memory. |
| `restore_refused` | A restore was refused because the backup is too old. |
| `vm_exited` | The sandbox's microVM exited when it should not have. |
| `vm_lost` | The sandbox's microVM was lost and the sandbox was marked failed. |
| `agent_unreachable` | The agent inside the sandbox stopped answering. |
| `archived` | The sandbox was archived early because its host was low on disk. See [Archive a sandbox](sandboxes-lifecycle.md#archive-a-sandbox). |
| `disk_pressure` | The disk is nearly full. `detail` has `used_pct` and `avail_bytes`. [Grow the disk](sandboxes-resize.md). |
| `disk_space_freed` | Space was freed on the disk. `detail` has `freed_bytes`. |
| `disk_resized` | A disk resize was applied or scheduled. `detail` has `disk_gb` and `from_gb`. |
| `resized_live` | vCPU or memory changed while the sandbox ran. |
| `unsaved_writes_lost` | The host was lost. Writes to a disk that were not yet saved are gone. `detail` has `lost_bytes` and `unsaved_since_s`. |

`severity` is `info`, `warn` or `error`. A `warn` on `disk_resized` or `resized_live` means the change did not happen. New types can appear: handle a `type` you do not know by its `severity` and `message`.

## Limits

| Limit | Value |
|---|---|
| `limit` | 50 by default, 200 at most |
| Kept for | 7 days |

---
icon: Timer
title: Auto-stop & cleanup
description: Stop idle sandboxes, archive stopped ones, delete archived ones, and give a sandbox a hard lifetime.
---

Three timers put a sandbox away for you: stop it when idle, archive it when stopped, and delete it when archived. A hard lifetime deletes a sandbox at a fixed time, whatever it is doing. Set them at create to keep idle sandboxes from running up a bill.

## Set all three timers

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await client.sandboxes.create({
  template: "pt-base",
  auto_stop_minutes: 15,
  auto_archive_days: 1,
  auto_delete_days: 30,
});
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

sbx = client.sandboxes.create(template="pt-base", auto_stop_minutes=15,
                              auto_archive_days=1, auto_delete_days=30)
```
```bash
# no CLI flags for the timers: use the SDK or cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","auto_stop_minutes":15,"auto_archive_days":1,"auto_delete_days":30}'
```

This sandbox stops after 15 idle minutes and archives 1 day after the stop. It is deleted 30 days after the stop.

## Know the defaults

| Field | Default | What happens |
|---|---|---|
| `auto_stop_minutes` | `0`: never | A `running` sandbox with no activity for this many minutes stops. |
| `auto_archive_days` | `7` | A `stopped` sandbox archives this many days after its stop. |
| `auto_delete_days` | `0`: never | An `archived` sandbox is deleted this many days after its stop. |

`0` turns a timer off. A sandbox you create with no timers runs until you stop it, archives 7 days after a stop, and is never deleted. The timers act only on the states in the table: a stopped sandbox that never archives is never auto-deleted.

## Stop idle sandboxes

Set `auto_stop_minutes` to stop a sandbox that nothing uses. API calls to the sandbox and requests to its [preview URLs](networking.md) count as activity.

```ts
await client.sandboxes.create({ template: "pt-base", auto_stop_minutes: 30 });
```
```python
client.sandboxes.create(template="pt-base", auto_stop_minutes=30)
```
```bash
# no CLI flag: use the SDK or cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","auto_stop_minutes":30}'
```

After each start, the sandbox gets one full window before it can auto-stop again. The stop keeps memory, as a `stop` call does. See [Stop, start & archive](sandboxes-lifecycle.md).

## Archive stopped sandboxes

Set `auto_archive_days` to move the disk of a stopped sandbox to cold storage. Pass `0` to keep a stopped sandbox on its host.

```ts
await client.sandboxes.create({ template: "pt-base", auto_archive_days: 1 });
```
```python
client.sandboxes.create(template="pt-base", auto_archive_days=1)
```
```bash
# no CLI flag: use the SDK or cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","auto_archive_days":1}'
```

A value above your organization's retention limit is lowered to that limit. The limit is 7 days by default and never more than 30. A host that runs low on disk can archive its oldest stopped sandboxes before their time. A sandbox with `auto_archive_days: 0` is never archived by a timer or by low disk.

## Delete archived sandboxes

> **Warning:** An auto-delete removes the sandbox and its disk. You cannot undo it.

Set `auto_delete_days` to delete archived sandboxes you no longer need.

```ts
await client.sandboxes.create({ template: "pt-base", auto_delete_days: 30 });
```
```python
client.sandboxes.create(template="pt-base", auto_delete_days=30)
```
```bash
# no CLI flag: use the SDK or cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","auto_delete_days":30}'
```

The count starts at the stop, not at the archive. A fork or clone keeps all three timers of its source.

## Change the idle timer

Change `auto_stop_minutes` on an existing sandbox. `0` turns it off. The other two timers are set at create only.

```ts
// no SDK method: use the cURL tab
```
```python
# no SDK method: use the cURL tab
```
```bash
# no CLI command: use the cURL tab
```
```curl
curl -sS -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"auto_stop_minutes":60}'
```

## Delete a sandbox after a fixed time

> **Warning:** At the end of its lifetime the sandbox is deleted, not stopped, in any state. You cannot undo it.

Set `ttl_seconds` to give a sandbox a hard lifetime. Use it for jobs that must never outlive a deadline.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", ttl_seconds: 3600 });
await client.sandboxes.update(sbx.id, { ttl_seconds: 7200 });
```
```python
sbx = client.sandboxes.create(template="pt-base", ttl_seconds=3600)
client.sandboxes.update(sbx.id, ttl_seconds=7200)
```
```bash
pt sandbox create -t pt-base --ttl 1h
pt sandbox ttl $SBX 2h
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","ttl_seconds":3600}'
curl -sS -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_seconds":7200}'
```

The lifetime counts from the create. An update sets a new lifetime counted from now, so it extends or shortens what is left. The sandbox shows its deadline in `expires_at`.

## Limits

| Field | Range |
|---|---|
| `auto_stop_minutes` | 0 to 43,200 (30 days) |
| `auto_archive_days` | 0 to 365, lowered to your organization's retention limit (7 by default, at most 30) |
| `auto_delete_days` | 0 to 365 |
| `ttl_seconds` | 60 to 86,400 (24 hours) |

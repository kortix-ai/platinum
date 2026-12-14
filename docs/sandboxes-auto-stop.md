---
icon: Timer
title: Auto-stop & cleanup
description: Stop idle sandboxes, archive stopped ones and delete archived ones on timers you set at create.
---

Three timers put a sandbox away for you: stop it when idle, archive it when stopped, and delete it when archived. Set them at create to keep idle sandboxes from running up a bill.

## Quickstart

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

## Limits

| Field | Range |
|---|---|
| `auto_stop_minutes` | 0 to 43,200 (30 days) |
| `auto_archive_days` | 0 to 365, lowered to your organization's retention limit (7 by default, at most 30) |
| `auto_delete_days` | 0 to 365 |

The timers are set at create. `auto_stop_minutes` can also change on an existing sandbox: send `{"auto_stop_minutes": 0}` (or another value in range) to `PATCH /v1/sandboxes/:id`.

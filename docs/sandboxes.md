---
icon: Box
title: Sandboxes
description: "Create, list, rename, stop/start, resize, archive, and delete sandboxes."
---

A sandbox is one isolated microVM, created from a [template](templates.md). Manage sandboxes in the [dashboard](https://platinum.dev/dashboard#sandboxes) or via the API ([reference](/docs/api)).

## Create

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create(
  { template: "pt-base", cpu: 2, ram_mb: 1024, type: "ephemeral" },
  { waitForRunning: true },
);
```

```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", cpu=2, ram_mb=1024,
                          type="ephemeral", wait_for_running=True)
```

```bash
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","cpu":2,"ram_mb":1024,"type":"ephemeral"}'
```

The example uses the fields you reach for most:

| Field | Default | What it does |
|---|---|---|
| `template` | `pt-base` | Template to boot from — or `image` for an inline [build](declarative-builder.md); the two are mutually exclusive |
| `type` | `persistent` | `persistent` never auto-stops; `ephemeral` applies the auto-lifecycle defaults (see [Lifecycle](#lifecycle)) |
| `cpu` · `ram_mb` · `disk_gb` | template's defaults | Resource shape; template minimums are enforced |
| `env` | `{}` | Environment variables set in the sandbox at boot |
| `expose` | — | Ports to publish in the same round-trip as create — [networking](networking.md) |
| `region` | template's, else any | Where to place the sandbox — [regions](regions.md) |
| `metadata` | `{}` | Arbitrary JSON (≤ 16 KiB) echoed back on reads |

Every option — type, default, validation rule — lives in the reference for the surface you call:

- TypeScript: [`sandboxes.create` options](sdk/typescript.md#sandboxescreate)
- Python: [`sandboxes.create` kwargs](sdk/python.md#sandboxescreate)
- Raw HTTP: [`POST /v1/sandboxes`](/docs/api)

The create errors worth handling in code — the [API reference](/docs/api) has the full set per endpoint:

| Status | When |
|---|---|
| 402 | `insufficient_credits` — org prepaid balance at zero ([billing](billing.md)) |
| 404 | template not found (includes another org's private template) |
| 409 | template not `ready` · `name_taken` · volume not `available` |
| 429 | org sandbox cap · too many creates in flight · per-IP spawn rate limit |

## Lifecycle

| State | Meaning |
|---|---|
| `provisioning` | first boot in progress |
| `starting` · `resuming` · `unarchiving` · `restoring` | coming up |
| `running` | reachable, exec works |
| `stopping` · `stopped` | frozen to disk |
| `archiving` · `archived` | in cold storage, local disk freed |
| `failed-start` | didn't come up; `start` retries if it ran before |
| `deleted` | gone — 404 on GET, hidden from every list |

Only `running` bills compute. `stopped` bills local storage; `archived` bills nothing. See [billing](billing.md).

### Auto-lifecycle

`type` picks the defaults. Explicit `auto_*` values in the create body always win, including `0`:

| `type` | `auto_stop_minutes` | `auto_archive_days` | `auto_delete_days` |
|---|---|---|---|
| `persistent` (default) | 0 (never) | 7 | 0 (never) |
| `ephemeral` | 15 | 7 | 30 |

- `auto_stop_minutes` — stop a `running` sandbox after it sits idle this long.
- `auto_archive_days` — archive it after this many days `stopped`.
- `auto_delete_days` — delete it this many days after it was stopped.

The delete clock runs from the stop, not the archive: with `auto_archive_days: 7, auto_delete_days: 30`, deletion happens 30 days after the stop. Every start resets the idle window.

Activity is any request that reaches the sandbox: exec, run-code, every file operation, `GET /:id/metrics`, the terminal, and HTTP through an exposed port. A dashboard polling metrics keeps a sandbox alive indefinitely. Plain `GET /:id` does not count.

## List

```ts
const { rows } = await client.sandboxes.list({ state: "running", limit: 100 });
for await (const s of client.sandboxes.iterate({ state: "running" })) { /* auto-paginate */ }
```

```python
rows = client.sandboxes.list(state="running", limit=100)["rows"]
for s in client.sandboxes.iter(state="running"):
    ...
```

```bash
curl "$PT_API_URL/v1/sandboxes?state=running&limit=100" -H "Authorization: Bearer $PT_TOKEN"
```

Query params: `state` (filter), `limit` (default 50, max 200), `offset`, and `paginated=true` for a `{ rows, total, offset, limit, has_more }` wrapper — the SDKs always use it. Results are org-scoped. Deleted sandboxes never appear.

## Get

```ts
const s = await client.sandboxes.get("sbx_01K…");
const sbx = await client.sandboxes.connect("sbx_01K…");
```

```python
s = client.sandboxes.get("sbx_01K…")
sbx = client.sandboxes.connect("sbx_01K…")
```

```bash
curl "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

The row carries the spec and state, plus `region`, `internalIp`, `exposedPorts`, `metadata`, `backupState` / `lastBackupAt`, `errorMessage`, and timestamps. `agent_ready` reports whether the sandbox is reachable: `true`, `false`, or `null` (unknown). Live gauges and billing counters live at `GET /:id/metrics` and `GET /:id/usage` (`sbx.metrics()`, `sbx.usage()`; `pt sandbox metrics $SBX`).

## Rename

`PATCH /v1/sandboxes/:id` updates `name`:

```ts
await sbx.rename("ci-runner-2");
```

```python
sbx.rename("ci-runner-2")
```

```bash
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name":"ci-runner-2"}'
```

`null` or `""` clears the name. Collisions return `409 name_taken`.

## Stop and start

```ts
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
```

```python
sbx.stop(wait_for_stopped=True)
sbx.start(wait_for_running=True)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

`stop` writes a memory snapshot where possible, and `start` resumes it with processes intact. `start` on an `archived` sandbox unarchives it first. It retries a `failed-start` sandbox that has run before, and returns `402 insufficient_credits` on an empty org balance. `/pause` and `/resume` are near-aliases of stop/start — but point retry logic at `/start`, since `/resume` rejects `failed-start` with `409`.

## Resize

```ts
await sbx.resize({ cpu: 4, ram_mb: 8192, disk_gb: 8 });
```

```python
sbx.resize(cpu=4, ram_mb=8192, disk_gb=8)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cpu":4,"ram_mb":8192,"disk_gb":8}'
```

Only `stopped` and `failed-start` sandboxes resize — anything else returns `409 sandbox_not_resizable`. Ranges match create, and template minimums are re-enforced. A same-size request on a stopped box returns `400 no_change`. `disk_gb` can only grow (`400 disk_shrink_unsupported`). Resize discards the stop snapshot and cold-boots at the new size: the disk survives, in-memory state does not.

## Delete

```ts
await sbx.delete();
```

```python
sbx.delete()
```

```bash
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

Delete is asynchronous: the call returns immediately, and the sandbox and its disk are torn down in the background. The row is soft-deleted, so [audit](audit.md) history is preserved. `POST /v1/sandboxes/sweep-failed` bulk-deletes all `failed-start` sandboxes in your org.

## Archive

`POST /:id/archive` moves a `stopped` sandbox to cold storage; `start` restores it:

```ts
await sbx.archive();
await sbx.start({ waitForRunning: true });
```

```python
sbx.archive()
sbx.start(wait_for_running=True)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/archive" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

Archiving frees the local disk. Any state other than `stopped` returns `409`. `auto_archive_days` runs the same path automatically. While `archived`, nothing bills — no compute, no storage ([billing](billing.md)).

There is no separate unarchive endpoint: `start` (or `resume`) is the restore. How long it takes depends on the archive size.

## Snapshot and fork

Beyond stop/start, a running sandbox can be snapshotted (disk + memory, point-in-time), restored, cloned into a new sandbox, or forked live. Running sandboxes also take continuous filesystem backups you can restore later. See [snapshots](snapshots.md).

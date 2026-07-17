---
icon: Box
title: Sandboxes
description: "Create, list, rename, stop/start, resize, archive, and delete sandboxes."
---

A sandbox is one microVM booted from a copy-on-write clone of its [template](templates.md) — the isolation boundary is the hypervisor, not a container. Manage them in the [dashboard](https://platinum.dev/dashboard#sandboxes) or via the API ([reference](/docs/api)).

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

The example above uses the fields you reach for most. Every option — with its type, default, and validation rule — lives in the reference for whichever surface you call:

- TypeScript: [`sandboxes.create` options](sdk/typescript.md#sandboxescreate)
- Python: [`sandboxes.create` kwargs](sdk/python.md#sandboxescreate)
- Raw HTTP: [`POST /v1/sandboxes`](/docs/api)

Common fields:

| Field | Default | What it does |
|---|---|---|
| `template` | `pt-base` | Template to boot from — or `image` for an inline [build](declarative-builder.md); the two are mutually exclusive |
| `type` | `persistent` | `persistent` never auto-stops; `ephemeral` applies the auto-lifecycle defaults (see [Lifecycle](#lifecycle)) |
| `cpu` · `ram_mb` · `disk_gb` | template's defaults | Resource shape; template minimums are enforced |
| `env` | `{}` | Environment variables exported into the guest at boot |
| `expose` | — | Ports to publish in the same round-trip as create — [networking](networking.md) |
| `region` | template's, else any | Where to place the sandbox — [regions](regions.md) |
| `metadata` | `{}` | Arbitrary JSON (≤ 16 KiB) echoed back on reads |

> **Warning:** Unknown fields are stripped silently — `timeoutMs`, `timeout`, and `autoPause` are not accepted. A create that relies on `timeoutMs` for auto-shutdown gets a sandbox that never auto-stops and keeps billing. Use `auto_stop_minutes` or `type: "ephemeral"`.

Response — `201` with `state: "provisioning"` unless you waited:

```jsonc
{
  "id": "sbx_01K…", "name": null, "state": "running",
  "host_id": "host_01K…", "via": "cold-boot",          // or "restore" (snapshot fast-path)
  "exposed": [{ "port": 8000, "url": "https://…", "token": "…", "public": false }]
}
```

To block server-side, pass `waitForRunning` (TS) / `wait_for_running=True` (Python), or `?wait_for_state=running&wait_timeout_ms=60000` on raw HTTP — `wait_timeout_ms` defaults to 30000, capped at 60000; a slower boot returns whatever state was reached. The same query works on `/stop`, `/start`, and `/resume`.

Create errors:

| Status | When |
|---|---|
| 400 | spec below the template minimum · unknown `region` · `template` + `image` together |
| 402 | `insufficient_credits` — org prepaid balance at zero ([billing](billing.md)) |
| 403 | `gpu_not_enabled` |
| 404 | template not found (includes another org's private template) |
| 409 | template not `ready` · `name_taken` · volume not `available` |
| 413 | body over 256 KiB |
| 429 | org sandbox cap (live states only) · too many creates in flight · per-IP spawn rate limit |
| 501 | `runtime_not_implemented` — registered but unimplemented `runtime` |
| 502 | inline `image` build failed |
| 503 | no host capacity for the shape · operator kill-switch |

## Lifecycle

| State | Meaning |
|---|---|
| `provisioning` | cold spawn in progress |
| `starting` · `resuming` · `unarchiving` | transient — coming up |
| `running` | reachable, exec works |
| `stopping` · `stopped` | frozen to disk |
| `archiving` · `archived` | tar+zstd in object storage, local disk freed |
| `restoring` | re-spawn from backup in progress |
| `migrating` | mid cross-host move — operator-initiated, or automatic when `start`/`resume` can't run on the original host |
| `failed-start` | VM failed to come up; `start` retries it if it has previously run |
| `deleted` | tombstoned — 404 on GET, hidden from every list |

Only `running` bills compute (cpu + ram, sampled every 60 s). `stopped` bills local storage only when the operator enables storage billing; `archived` bills nothing. See [billing](billing.md).

### Auto-lifecycle

`type` picks the defaults; explicit `auto_*` values in the create body always win, including explicit `0`:

| `type` | `auto_stop_minutes` | `auto_archive_days` | `auto_delete_days` |
|---|---|---|---|
| `persistent` (default) | 0 (never) | 7 | 0 (never) |
| `ephemeral` | 15 | 7 | 30 |

The reconciler checks every 10 s:

| Field | Trigger | Action |
|---|---|---|
| `auto_stop_minutes` | `running`, idle for N min | freeze to disk, same as `stop` |
| `auto_archive_days` | `stopped` for ≥ N days | archive to object storage |
| `auto_delete_days` | `archived`, stopped ≥ N days ago | soft-delete |

The delete clock runs from the stop, not the archive: with `auto_archive_days: 7, auto_delete_days: 30`, deletion happens 30 days after the stop. Every start resets the idle window. An operator-set `PT_MAX_AUTO_STOP_MINUTES` caps the idle window even over an explicit `0`.

Activity is any request that reaches the guest: exec, run-code, every file operation, `GET /:id/metrics`, the terminal, and HTTP through an exposed port. A dashboard polling metrics keeps a sandbox alive indefinitely; plain `GET /:id` does not count.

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

Query params: `state` (filter), `limit` (default 50, max 200), `offset`, and `paginated=true` for a `{ rows, total, offset, limit, has_more }` wrapper (the SDKs always use it). Results are org-scoped; deleted sandboxes never appear.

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

The row carries the spec and state plus `region`, `internalIp`, `exposedPorts`, `metadata`, `backupState` / `lastBackupAt`, `errorMessage`, timestamps, and `agent_ready` — guest liveness as `true`, `false`, or `null` (unknown). Live gauges and billing counters live at `GET /:id/metrics` and `GET /:id/usage` (`sbx.metrics()`, `sbx.usage()`; `pt sandbox metrics $SBX`).

## Rename

`PATCH /v1/sandboxes/:id` updates `name`; `null` or `""` clears it. Collisions return `409 name_taken`.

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

`stop` writes a memory snapshot where possible and `start` resumes it with processes intact; warm-pool-origin sandboxes stop disk-only and `start` cold-boots the kept disk. `start` against an `archived` sandbox auto-unarchives first, retries a `failed-start` sandbox that has previously run, and returns `402 insufficient_credits` when the org balance is empty. `/pause` and `/resume` are near-aliases of stop/start; point retry logic at `/start` — `/resume` rejects `failed-start` with `409`.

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

Only `stopped` and `failed-start` sandboxes resize (`409 sandbox_not_resizable` otherwise). Ranges match create and template minimums are re-enforced; a same-size request on a stopped box returns `400 no_change`; `disk_gb` can only grow (`400 disk_shrink_unsupported`). Resize discards the stop snapshot and cold-boots at the new size: the disk survives, in-memory state does not.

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

Asynchronous: the call returns immediately and the host reaps the VM and its disk. The row is soft-deleted, so [audit](audit.md) history is preserved. `POST /v1/sandboxes/sweep-failed` bulk-deletes all `failed-start` sandboxes in your org.

## Archive

`POST /:id/archive` moves a `stopped` sandbox to cold storage (`409` in any other state): the host tars its VM directory with zstd, uploads to object storage when configured, and frees the local disk. `auto_archive_days` runs the same path automatically. While `archived`, nothing bills — no compute, no storage sampling ([billing](billing.md)).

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

There is no separate unarchive endpoint — `start` (or `resume`) is the restore; duration depends on archive size. Restores prefer the original host; when the archive is in object storage and that host is gone, the scheduler re-places it on a host with a compatible CPU family (the archived memory snapshot is CPU-bound).

On deployments without object storage the archive stays on the original host's disk — the restore must run there. The `archiveS3Key` field on the row tells you which case you're in.

## Snapshots & forks

Beyond stop/start, a running sandbox can be snapshotted (disk + memory, point-in-time), restored, cloned into a new sandbox, or forked live — and running sandboxes take continuous filesystem backups restorable onto a fresh host. See [snapshots](snapshots.md).

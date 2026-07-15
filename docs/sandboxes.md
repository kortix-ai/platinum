---
icon: Box
title: Sandboxes
description: "The core unit: create, name, resize, stop/start, lifecycle TTLs, delete."
---

A sandbox is one hardware-isolated microVM, booted from a copy-on-write clone of its template. Everything else — exec, files, ports — happens inside one.

## Create a sandbox

```ts
import { Platinum } from "@platinum-dev/sdk";

const dn = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await dn.sandboxes.create(
  { template: "pt-base", cpu: 2, ram_mb: 1024, type: "ephemeral" },
  { waitForRunning: true },
);
```

```python
import os
from platinum import Platinum

dn = Platinum(token=os.environ["PT_TOKEN"])
sbx = dn.sandboxes.create(template="pt-base", cpu=2, ram_mb=1024,
                          type="ephemeral", wait_for_running=True)
```

```bash
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","cpu":2,"ram_mb":1024,"type":"ephemeral"}'
```

The full create body:

```jsonc
{
  "template":          "pt-base",
  "name":              "ci-runner-1",
  "type":              "persistent",     // or "ephemeral" — sets the TTL defaults below
  "cpu":               1,                // 1-16
  "ram_mb":            256,              // 128-32768
  "disk_gb":           2,                // 1-100; grow-only after create
  "gpus":              0,                // 0-8; needs the org gpu_enabled flag (403 otherwise)
  "region":            "fr-par",         // GET /v1/regions lists valid values
  "env":               { "OPENAI_API_KEY": "sk-…" },
  "language":          "python",         // run-code default: python | bash | sh | node
  "auto_stop_minutes": 30,
  "auto_archive_days": 7,
  "auto_delete_days":  30,
  "ssh_keys":          ["ssh-ed25519 AAA…"],   // injected after boot
  "volume_ids":        ["vol_…"],              // volumes are host-local
  "metadata":          { "user_id": 42 },      // max 16 KiB serialized
  "expose":            [{ "port": 8000 }]      // inline expose, max 8 ports
}
```

If `cpu` / `ram_mb` / `disk_gb` are omitted, the template's warm-pool spec applies first, then the template's own defaults, then `1 / 512 / 2`. Also accepted: `templateID`, camelCase `ramMb` / `diskGb`, and `envVars` — the native field behind the `env` alias; if both appear they merge and `envVars` wins. Instead of `template` you can pass an inline `image` build spec — mutually exclusive with `template` (`400`), failed build `502`; see [templates](templates.md). Raw HTTP also takes `skipWarmPool: true` to force a cold boot, required for [virtio-fs shares](virtio-fs.md). `POST /v1/sandboxes/:id/ssh-keys` replaces `authorized_keys` wholesale later.

> **Warning:** Not accepted: `timeoutMs`, `timeout`, `autoPause`. Validation strips unknown fields silently — a create that relies on `timeoutMs` for auto-shutdown gets a sandbox that never auto-stops and keeps billing. Use `auto_stop_minutes` or `type: "ephemeral"`.

### Response

```jsonc
HTTP/1.1 201
{
  "id":      "sbx_01K…",
  "name":    null,
  "state":   "running",      // "provisioning" unless you waited
  "host_id": "host_01K…",
  "via":     "cold-boot",    // or "restore" (warm path)
  // Present iff the body included `expose: […]` AND state reached `running`
  // within the wait window. Otherwise call POST /v1/sandboxes/:id/expose later.
  "exposed": [
    { "port": 8000, "url": "https://8000-01k….sbx.platinum.dev/?t=…", "token": "…", "public": false }
  ]
}
```

Cold boot takes ~1–3 s. The warm-restore path is on by default and fires when the requested shape exactly matches a warm-pool spec, the placement host holds the snapshot, and no volumes are attached; the response then reports `via: "restore"`.

### Create errors

| Status | When | Body |
|---|---|---|
| 400 | `cpu`/`ram_mb`/`disk_gb` below the template minimum | `{"error":"ram_mb=256 is below the template minimum (8192)","requested":…,"minimum":…}` |
| 403 | `gpus > 0` without the org `gpu_enabled` flag | `{"code":"gpu_not_enabled"}` |
| 404 | template not found (includes another org's private template) | `{"error":"template not found"}` |
| 409 | template not `ready` yet | `{"error":"template not ready","state":"building"}` |
| 409 | `name` already used by an active sandbox in the org | `{"code":"name_taken"}` |
| 413 | request body over 256 KiB | `{"error":"request body too large"}` |
| 429 | org sandbox cap reached — counts live states only; stopped/archived don't count | `{"error":"org sandbox cap reached (N/cap) …","count":…,"cap":…}` |
| 429 | too many creates in flight for the org | `{"error":"too many starts in flight (N/cap) …"}` |
| 429 | per-IP spawn rate limit (admin tokens exempt) | `{"error":"spawn rate limit exceeded","limit_per_s":…,"burst":…}` |
| 503 | no host with free capacity for the shape | `{"error":"no capacity","region":…,"pinned_host":…}` |
| 503 | creation disabled by the operator kill-switch | `{"code":"creation_disabled"}` |

Schema-level failures — oversize `metadata`, wrong types — share one shape: `400 {"error":"invalid request body","code":"bad_request","issues":[…]}`.

## Wait for running

Without a wait, create returns `201` with `state: "provisioning"` and you poll `GET /v1/sandboxes/:id`. To block on the server, pass `waitForRunning` (TS) / `wait_for_running=True` (Python), or on raw HTTP:

```bash
POST /v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000
```

`wait_timeout_ms` defaults to 30000, capped at 60000; a slower boot returns whatever state was reached. Body `{"wait": true}` equals `?wait_for_state=running`. The same query works on `/stop`, `/start`, and `/resume` — not `/pause`.

## Name a sandbox

`name` is an optional label: max 63 chars, `/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/`, unique per org among non-deleted sandboxes. Set it at create time or rename later.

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

`null` or `""` clears the label. Collisions on create or rename return `409 {"code":"name_taken"}`.

## Get a sandbox

```ts
const sbx = await dn.sandboxes.get("sbx_01K…");
```

```python
sbx = dn.sandboxes.get("sbx_01K…")
```

```bash
curl "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

The row carries the spec and state plus `region`, `internalIp`, `exposedPorts`, `metadata`, `backupState` / `lastBackupAt`, `errorMessage`, the timestamps (`createdAt`, `startedAt`, `stoppedAt`, `lastActivityAt`), and `agent_ready` — guest liveness as `true`, `false`, or `null` (unknown). Reading the row does not count as activity. Live gauges and billing counters live at `GET /:id/metrics` and `GET /:id/usage` — `sbx.metrics()` and `sbx.usage({ sinceMs })` / `sbx.usage(since_ms)` in the SDKs.

## Sandbox lifecycle

| State | Meaning |
|---|---|
| `provisioning` | cold spawn in progress |
| `starting` · `resuming` · `unarchiving` | transient — coming up |
| `running` | reachable, exec works |
| `stopping` · `stopped` | frozen to disk (cold-boot origin: memory + disk; warm-fork origin: disk only — see [persistence](persistence.md)) |
| `archiving` · `archived` | tar+zstd in S3, local copy freed |
| `restoring` | re-spawn from S3 backup in progress |
| `migrating` | mid cross-host move |
| `failed-start` | VM failed to come up and was reaped, disk kept; `start` retries it if it has previously run |
| `deleted` | tombstoned — `GET /:id` returns 404 and the row never appears in any list, admin included |

## List sandboxes

```ts
const rows = await dn.sandboxes.list({ state: "running", limit: 100 });
```

```python
rows = dn.sandboxes.list(state="running", limit=100)
```

```bash
curl "$PT_API_URL/v1/sandboxes?state=running&limit=100" -H "Authorization: Bearer $PT_TOKEN"
```

`limit` defaults to 50, max 200; page with `offset`, or add `?paginated=true` for a `{ rows, total, offset, limit, has_more }` wrapper. To auto-paginate, use `dn.sandboxes.iterate({ state, pageSize })` (TS) / `dn.sandboxes.iter(state, page_size)` (Python). Results are org-scoped; bare `ADMIN_TOKEN` callers can cross orgs with `?org_id=<id>` or `?org_id=*`. Deleted sandboxes are filtered out unconditionally.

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

For cold-boot-origin sandboxes, `stop` writes a memory snapshot and `start` resumes it with processes intact. Warm-fork-origin sandboxes stop disk-only and `start` cold-boots the kept disk. `start` against an `archived` sandbox auto-unarchives from S3 first; duration depends on archive size.

`/pause` and `/resume` are near-aliases, with two differences:

- `/pause` returns `{"state":"stopping"}` immediately; `/resume` honors `?wait_for_state=` and on a saturated or lost host can return `{"state":"migrating"}`.
- `/start` accepts a retryable `failed-start` sandbox; `/resume` rejects it with `409`. Point retry logic at `/start`.

> **Warning:** Cross-host snapshot resume between different CPU families (e.g. Xeon Haswell → AMD Zen4) may land at `failed-start` — the memory snapshot is bound to the host CPU feature set. Same-family moves work cleanly.

## Resize

```ts
await sbx.resize({ cpu: 4, ram_mb: 8192, disk_gb: 8 });  // at least one field
```

```python
sbx.resize(cpu=4, ram_mb=8192, disk_gb=8)
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cpu":4,"ram_mb":8192,"disk_gb":8}'
```

Only `stopped` and `failed-start` sandboxes resize; any other state gets `409 {"code":"sandbox_not_resizable"}`. Ranges match create and template minimums are re-enforced. A same-size request returns `400 no_change`; `disk_gb` can only grow — shrinking returns `400 disk_shrink_unsupported`. Resize discards the stop snapshot and cold-boots at the new size: the disk survives, in-memory state does not.

## Auto-stop, auto-archive, auto-delete

`type` picks the TTL defaults; explicit `auto_*` values in the create body always win, including explicit `0`:

| `type` | `auto_stop_minutes` | `auto_archive_days` | `auto_delete_days` |
|---|---|---|---|
| `persistent` (default) | 0 (never) | 7 | 0 (never) |
| `ephemeral` | 15 | 7 | 30 |

A persistent sandbox therefore archives after 7 days stopped unless you send `auto_archive_days: 0`. Resolved values clamp to the org retention ceiling (30 days max), and an operator-set `PT_MAX_AUTO_STOP_MINUTES` caps the idle window even over an explicit `0`.

The reconciler checks every 10 s:

| Field | Trigger | Action |
|---|---|---|
| `auto_stop_minutes` | `GREATEST(last_activity_at, started_at, created_at)` older than N min while `running` | freeze to disk, same as `stop` |
| `auto_archive_days` | `stopped` for ≥ N days | tar+zstd → S3, free local disk |
| `auto_delete_days` | `archived` AND stopped ≥ N days ago | drop S3 object, soft-delete row |

Every start or resume resets the idle window. The delete clock runs from `stopped_at` (fallback `created_at`), not from when the archive completed — with `auto_archive_days: 7, auto_delete_days: 30`, deletion happens 30 days after the stop, i.e. 23 days after the archive.

Activity is any request that reaches the guest: exec, run-code, every file operation **including stat and directory listing**, `GET /:id/metrics`, and HTTP through an exposed port. A dashboard polling metrics or stat keeps a sandbox alive indefinitely.

### Archive or back up on demand

```ts
await sbx.archive();   // stopped sandboxes only — 409 otherwise
await sbx.backup();    // 409 while a backup is already in flight
```

```python
sbx.archive()
sbx.backup()
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/archive" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/backup"  -H "Authorization: Bearer $PT_TOKEN"
```

`archive` runs the same tar+zstd-to-S3 path as the TTL. `backup` writes a filesystem-only S3 backup; progress shows in `backupState`.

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

Asynchronous: the call returns immediately and the host reaps the VM and rootfs within a few hundred ms. The DB row is soft-deleted, so audit history is preserved. Owners and admins can bulk-delete `failed-start` sandboxes in their active organization; the bare operator token may sweep across organizations:

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/sweep-failed" -H "Authorization: Bearer $PT_TOKEN"
```

## Migrate

> **Operator (admin) only.** Org API keys get `403`; tenants get host moves via admin-driven drain.

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/migrate" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"target_host_id":"host_01K…","keep_stopped":false}'
```

The source host rsyncs the VM directory to the target, the DB pointer flips, the target resumes — or stays stopped with `keep_stopped: true`. Gates: the target's heartbeat must be fresher than 30 s and its CPU microarchitecture snapshot-compatible with the source. Sandboxes with attached volumes are refused — volumes are host-local; detach first, then migrate.

## Restore from backup

```ts
await sbx.restoreFromBackup();
```

```python
sbx.restore_from_backup()
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/restore-from-backup" -H "Authorization: Bearer $PT_TOKEN"
```

Use this when a host disappears or the VM dies under it. The sandbox re-spawns on a fresh host from its latest filesystem-only S3 backup, returning `{ id, state: "restoring", host_id, prev_host_id }`. Files written before the backup survive; in-memory state does not — restore is a cold boot.

## See also

- **[Exec & files](exec-files.md)** — work with a running sandbox
- **[Networking](networking.md)** — expose ports, egress policies
- **[Persistence](persistence.md)** — snapshot, restore, clone, fork, backup
- **[Templates](templates.md)** — build custom rootfs, inline image specs

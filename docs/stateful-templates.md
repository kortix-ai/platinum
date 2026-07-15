---
icon: Camera
title: Stateful Templates
description: Boot sandboxes from a warm snapshot of a running VM — capture once, CoW-fork many.
---

A stateful template is snapshotted **while running**: the baker boots it,
waits for your readiness condition, then snapshots the live VM — memory
included. Spawns CoW-fork that snapshot instead of cold-booting, so processes
resume mid-flight. On by default; `flags.stateful_templates` in `app_config`
is the cluster-wide kill switch (no env var).

## Enable capture on a template

Set `capture: "stateful"` plus a capture condition on a build route. Capture
fields are raw-HTTP-only: the SDK template builder goes through `/from-spec`,
which silently strips them.

```bash
curl -X POST "$API/v1/templates/from-build" -H "Authorization: Bearer $KEY" -d '{
  "name": "my-app-2026-06",
  "capture": "stateful",
  "capture_condition": { "http": { "port": 4096, "path": "/", "timeoutSec": 180 } },
  "capture_env": { "APP_MODE": "warm" }
}'
```

Field casing differs per route:

| Route | Capture fields |
|---|---|
| `POST /v1/templates` (register — admin-only) | `capture`, `captureCondition`, `captureEnv` |
| `POST /v1/templates/from-image` | `capture`, `captureCondition`, `capture_env` |
| `POST /v1/templates/from-build` | `capture`, `capture_condition`, `capture_env` |
| `POST /v1/templates/:id/derive` | `capture_condition`, `capture_env` |
| `POST /v1/templates/from-spec` | not accepted — silently stripped |

`POST /v1/templates/from-patch` inherits the source template's statefulness
and re-captures. Condition semantics:

- `http` — polled by exec'ing `curl` **inside the guest**, so the image must
  ship curl. Slim images: use `cmd`.
- `cmd` — a shell command polled until it exits 0. It runs in the builder, so
  any state it writes is captured.
- Both poll every 2 s; the timeout defaults to 180 s (`http.timeoutSec` for
  http, top-level `timeoutSec` for cmd).

Once the condition passes, the baker snapshots the running VM as
`stateful-<templateId>`. The build host serves warm spawns immediately;
snapshots are host-local, so the maintain loop bakes them onto every other
ready host and the scheduler prefers hosts that carry them.

> **Security:** a fork inherits the seed's entire in-memory state and its
> `capture_env`. Never put per-session secrets in the capture — inject them
> per sandbox after the fork.

## Derive per-customer seeds

When readiness depends on per-customer data (a cloned repo, a hydrated DB),
derive a child template. No build runs — the parent's rootfs, kernel, and
manifest are reused under a new name; only the warm capture differs.

```bash
curl -X POST "$API/v1/templates/$PARENT/derive" -H "Authorization: Bearer $KEY" -d '{
  "name": "proj-seed-a1b2c3",
  "capture_condition": { "cmd": "test -d /work/repo/.git" },
  "capture_env": { "REPO_URL": "…", "REPO_TOKEN": "…" },
  "default_cpu": 1, "default_ram_mb": 512, "default_disk_gb": 2
}'
```

Derive is raw-HTTP-only (`dn.request(…)` from either SDK). Rules:

- The parent must be `state: "ready"`, otherwise **409**.
- An omitted `capture_condition` inherits the parent's; `capture_env` is
  **not** inherited.
- A name collision with a **ready** row is an idempotent **200** with
  `"existing": true`; with a non-ready row, **409**. The check spans all orgs.
- Derived seeds skip the build quota but cap at **200 ready seeds per org** —
  then **429** with `"code": "derived_template_quota_exceeded"`.
- Set `default_cpu` / `default_ram_mb` / `default_disk_gb` to the exact spawn
  shape — see the resource-shape gate below.

Delete stale seeds: the row goes `deprecated`, the name is freed, and warm
snapshots drop fleet-wide, cascaded children included:

```ts
await dn.templates.delete(id);
```
```python
dn.templates.delete(template_id)
```
```bash
curl -X DELETE "$API/v1/templates/$TPL" -H "Authorization: Bearer $KEY"
# → { "id": "…", "state": "deprecated", "derived_deprecated": 3 }
```

The cascade count appears only on the raw response — SDK delete discards it.

## Spawn warm

```bash
curl -X POST "$API/v1/sandboxes" -H "Authorization: Bearer $KEY" \
  -d '{ "template": "proj-seed-…" }'
```
```jsonc
{ "id": "sbx_…", "name": null, "state": "provisioning", "host_id": "host_…", "via": "restore" }   // 201
```

`"via": "restore"` = warm CoW-fork; `"via": "cold-boot"` = cold boot. The
fallback is silent by design — check `via` or `warm` on create or a later GET
(the `sandbox.created` webhook carries `via` too). Both SDKs hydrate
`Sandbox.warm` from the same response field.

A spawn is warm only when **all** of these hold:

- `flags.stateful_templates` is on (default: on).
- The placed host carries the `stateful-<templateId>` snapshot.
- Requested `cpu` / `ram_mb` / `disk_gb` **exactly match the template's
  defaults** — any override silently cold-boots; omitting them is safe. The
  most common reason a warm spawn "doesn't work".
- No volumes attached (`volume_ids` empty) and `skipWarmPool` not set.

Warm forks serve HTTP in ~2.3 s vs 14–18 s cold boot on the same template.

> **Warning: warm forks have no `/mnt/pt-share`.** Builder VMs boot without
> the virtio-fs share device (the hypervisor cannot replay its handshake
> across snapshot/restore), so every warm fork lacks the mount too. Need the
> share? Create with `skipWarmPool: true` — raw HTTP, or the TS SDK which
> passes unknown spec keys through; the Python SDK cannot send it.

### Set per-sandbox env after the fork

Processes frozen in the snapshot keep their capture-time environment. At fork
the platform writes the sandbox's own `envVars` to `/etc/pt-env` before
`running` and re-pushes them via `/sbin/pt-apply-env` after; adopting them is
the guest image's job.

## When capture fails

An unmet capture condition never snapshots a stateful template (plain warm
pools snapshot regardless). The builder VM is deleted and the capture retries
with backoff: 10 s, 30 s, 2 m, then every 5 m. After **3 consecutive unmet
captures** the baker gives up: `capture` flips to `"none"`, the reason lands
in `buildLogs`, and the template stays **`ready`** serving cold boots — not
`failed`. The strike counter is in-memory per snapshot name: any success
clears it, a control-plane restart resets it.

Nothing re-arms capture automatically — a same-name rebuild does **not**:
`POST` with an existing name is an idempotent adopt that never touches
capture. Re-arm by `DELETE`-then-rebuild, a new name, or `/from-patch`. A real
rebuild drops the stale snapshot on every host and re-captures; spawns
cold-boot until it lands.

Admins can force a capture:
`POST /internal/admin/templates/:id/capture?host=<hostId>` returns **202** and
runs in the background — watch the build host's `metadata.snapshotTemplates`
for `stateful-<templateId>`.

## See also

- **[Templates](templates.md)** — the build routes capture rides on
- **[Persistence](persistence.md)** — why warm-origin sandboxes stop disk-only
- **[Exec & files](exec-files.md)** — verify warmth or inspect `/etc/pt-env` in-guest

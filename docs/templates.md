---
icon: Layers
title: Templates
description: Custom rootfs images with baked packages, files, and default specs.
---

A template is a custom rootfs with packages, files, and default specs baked in. Sandboxes created with `"template": "<name>"` get their own copy — the template itself is never mutated. Builds run in the background: `building` → `ready` or `failed` ([Build behavior](#build-behavior)).

When neither `template` nor `image` is set, [sandbox create](sandboxes.md) falls back to the stock global **`pt-base`** — minimal Alpine/busybox rootfs with the in-VM agent, no `python3`, `node`, or `bash`. Build from an image like `python:3.13-slim` for anything more. Manage templates in the [dashboard](https://platinum.dev/dashboard#templates).

## Choose a build route

| Route | Input | When |
|---|---|---|
| `POST /v1/templates/from-image` | pinned image ref (`python:3.13-slim`) | most builds — flatten any public container image |
| `POST /v1/templates/from-spec` | declarative step list | what the [SDK builder](declarative-builder.md) compiles to |
| `POST /v1/templates/from-build` | Dockerfile + `.tar.gz` context, uploaded via `POST /v1/templates/from-build/presign` (1 h presigned PUT) | real Dockerfiles, large baked files — `503 unavailable` if the deployment has no object storage |
| `POST /v1/templates/from-git` | `https` repo URL + `ref?`, `subdir?`, `dockerfile?`, `token?` | build straight from a repo — Dockerfile if present, else framework auto-detect; `token` isn't stored on the template and is redacted from build logs |
| `POST /v1/templates/from-patch` | up to 32 replacement files (gzipped, presign-uploaded) + a `ready` chunked `source_template_name` | swap files in seconds without a rebuild; inherits the source's spec |
| `POST /v1/templates/from-snapshot` | `snapshot_id` (admin only) | promote a [snapshot](snapshots.md) into a reusable template |
| `POST /v1/templates/:id/derive` | `ready` parent + `capture_condition?`, `capture_env?`, `default_*?` | stateful warm seed cloned from a parent — no build, returns `state: ready` immediately; `capture_env` is inherited by every fork |
| `image: {…}` on `POST /v1/sandboxes` | inline spec | build + boot in one call, cached by spec hash — see [Sandboxes](sandboxes.md) |

All request bodies: [API reference](/docs/api).

## Build from a Docker image

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const tpl = await client.request("POST", "/v1/templates/from-image", {
  name: "py3-data",
  image: "python:3.13-slim",
  default_cpu: 2,
  default_ram_mb: 1024,
});
```

```python
import os
from platinum import Platinum

client = Platinum(api_url=os.environ["PT_API_URL"], token=os.environ["PT_TOKEN"])
tpl = client.request("POST", "/v1/templates/from-image", json={
    "name": "py3-data",
    "image": "python:3.13-slim",
    "default_cpu": 2,
    "default_ram_mb": 1024,
})
```

```bash
pt template build py3-data --image python:3.13-slim --cpu 2 --ram 1024 --wait
```

Accepted fields: `name`, `image`, `entrypoint?`, `version?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `size_mb?`, `region?`. `size_mb` is the initial rootfs size — the build auto-grows it to fit the image. Omit `entrypoint` and the image's `CMD`/`ENTRYPOINT` is auto-discovered and supervised at boot (override in-guest with `PT_APP_CMD`). `"none"` means pure code-runner — nothing launched.

There is no `env` field — unknown keys are silently stripped, so an `"env": {…}` in the body is discarded without error. Bake env vars with the [builder](declarative-builder.md)'s `.env()` step, or pass `env` at sandbox create.

Once `state: ready`, create sandboxes with `"template": "py3-data"`.

## Build with the SDK builder

Dockerfile-as-code, compiled to `/from-spec`. Full step reference: [declarative builder](declarative-builder.md).

```ts
import { Template } from "@platinum-dev/sdk";

const tpl = await Template.fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl"])
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .build(client, { name: "my-agent", default_ram_mb: 1024 });
```

```python
from platinum import Template

tpl = (Template.from_python_image("3.13-slim")
       .pip_install(["pandas", "fastapi", "uvicorn"])
       .apt_install(["curl"])
       .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
       .build(client, "my-agent", default_ram_mb=1024))
```

`build()` polls every 3 s (default wait 5 min). `wait_ms: 0` fires and returns `state: "building"`. A failed build returns `state: "failed"` with `build_logs`. Past the wait, `build()` throws `PlatinumTimeoutError` while the build continues server-side — poll `templates.get(id)`.

## List, get, poll

```ts
const all = await client.templates.list();
const tpl = await client.templates.get("tpl_01K…");
```

```python
all = client.templates.list()
tpl = client.templates.get("tpl_01K…")
```

```bash
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates?name=py3-data"
```

Poll `GET /v1/templates/:id` until `state` leaves `building`. `buildLogs` is populated on completion (last ~32 KiB, secrets redacted). The list view strips `buildLogs`/`buildSpec`; non-owning orgs get them as `null` on global templates. Raw HTTP paginates with `?paginated=true&limit=…&offset=…` → `{ rows, total, offset, limit, has_more }` (limit ≤ 200). `?name=<exact>` looks one up.

## Update a template

```bash
curl -X PATCH -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates/tpl_01K…" \
  -d '{ "version": "1.1.0", "default_ram_mb": 2048 }'
```

`PATCH /v1/templates/:id` accepts `version`, `default_cpu`, `default_ram_mb`, `default_disk_gb`, `ready_cmd`, `entrypoint`. The image and rootfs are immutable — that's a rebuild. `409` while building, `400` for a floating `version`.

`ready_cmd` is stored on the template but nothing in the boot path runs it — a sandbox is `running` as soon as the in-VM agent responds, not when your app is serving. Poll your app's health endpoint via [exec](exec.md) instead.

## Delete a template

```ts
await client.templates.delete("tpl_01K…");
```

```python
client.templates.delete("tpl_01K…")
```

```bash
pt template rm tpl_01K…
```

Delete is soft — the row goes `deprecated` and the name frees immediately. Deleting a parent cascades deprecation to its derived children: existing sandboxes keep running, new boots from them stop. Guards: `409 build_in_progress` while a build command is actually running, `409 template_in_use` with the count of live sandboxes still bound.

## Template defaults

Sandbox create resolves each of `cpu`/`ram_mb`/`disk_gb` as: explicit request value → the template's warm-pool spec (if any) → its `default_*`. The defaults are also **minimums** — an explicit value below the template default is rejected with `400` on create and resize. Only resize returns the machine-readable `below_template_minimum` code; create returns the message without a `code`.

## Build behavior

- Async routes (`from-image`/`from-spec`/`from-build`/`from-git`/`from-patch`) return `202` with a `tpl_<ULID>` and build the bootable `ext4` rootfs in the background: `building` → `ready` or `failed` (`deprecated` after delete).
- `derive` and `from-snapshot` return `201` with a `ready` row immediately.
- Rebuilding a name your org already owns (async routes) returns the existing row with `existing: true` — `200` if `ready`, `202` if `building`.
- `failed` and `deprecated` rows never block a rebuild.
- A `derive` collision returns `200` only if the existing row is `ready`, else `409`.
- Global names like `pt-base` can't be claimed.

## Limits

| Limit | Value |
|---|---|
| Name | `/^[a-z0-9][a-z0-9._-]*$/`, ≤ 64 chars (derive: mixed case, ≤ 128) |
| Templates per org | free 10 · pro 50 · enterprise 500 — `429 org_template_quota_exceeded` with `quota`/`used` |
| Derived templates per org | 200 (separate counter — derives don't consume the build quota) |
| Rootfs size per build | 20,480 MB — `400 template_size_cap_exceeded` with `max_size_mb` |
| Builder `.copy()` file | 256 KiB inline |
| `from-patch` files | 32 per call |
| No healthy build host in `region` | `503 { "code": "unavailable" }` |

Floating tags — `latest`, `lts`, `stable`, `main`, `master`, `edge`, `rolling` — are rejected on `image`, `base_image`, and `version` with `400 floating_tag_rejected`. An image with no tag at all slips through and pulls `:latest` on the host — pin a version or digest.

## See also

- [Sandboxes](sandboxes.md) — create with `"template": "<name>"` or an inline `image`
- [Declarative builder](declarative-builder.md) — the full step-by-step build API
- [Snapshots](snapshots.md) — capture a running sandbox, promote it to a template
- [CLI](cli.md) — `pt template list | get | build | rm`

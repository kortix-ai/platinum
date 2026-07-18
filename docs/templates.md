---
icon: Layers
title: Templates
description: Custom rootfs images with baked packages, files, and default specs.
---

A template is a reusable image — your packages, files, and default CPU/RAM/disk baked in. Creating a sandbox boots a fresh copy; the template itself never changes. Builds run in the background (`building` → `ready` or `failed`).

With no `template` or `image`, create uses **`pt-base`** — a minimal base with no Python, Node, or bash. Build from an image like `python:3.13-slim` for more, or manage templates in the [dashboard](https://platinum.dev/dashboard#templates).

## Build from an image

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

Accepted fields: `name`, `image`, `entrypoint?`, `version?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `size_mb?`, `region?`. Omit `entrypoint` and the image's `CMD`/`ENTRYPOINT` is used and supervised at boot; `"none"` launches nothing — a pure code-runner. `size_mb` is the initial rootfs size, and the build grows it to fit the image.

There is no `env` field here — it's silently ignored. Bake env vars with the [builder](declarative-builder.md)'s `.env()` step, or pass `env` at sandbox create.

Once `state: ready`, create sandboxes with `"template": "py3-data"`.

## Build with the SDK builder

Dockerfile-as-code. Full step reference: [declarative builder](declarative-builder.md).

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

`build()` polls until ready (default 5 min). `wait_ms: 0` returns immediately with `state: "building"`. A failed build returns `state: "failed"` with `build_logs`. If the wait elapses, `build()` throws `PlatinumTimeoutError` while the build continues server-side — poll `templates.get(id)`.

## Other ways to build

| Route | Input | When |
|---|---|---|
| `POST /v1/templates/from-build` | Dockerfile + `.tar.gz` context | real Dockerfiles, large baked files |
| `POST /v1/templates/from-git` | `https` repo URL (+ `ref?`, `subdir?`, `dockerfile?`, `token?`) | build from a repo — uses its Dockerfile, else auto-detects the framework. `token` is never stored or logged |
| `POST /v1/templates/from-patch` | up to 32 replacement files + a `ready` `source_template_name` | swap files in seconds, no rebuild; inherits the source's spec |
| inline `image: {…}` on `POST /v1/sandboxes` | inline spec | build and boot in one call, cached by spec hash — see [Sandboxes](sandboxes.md) |

All request bodies: [API reference](/docs/api).

## List and poll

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

Poll `GET /v1/templates/:id` until `state` leaves `building`. `buildLogs` is populated on completion (last ~32 KiB, secrets redacted). Raw HTTP paginates with `?paginated=true&limit=…&offset=…` (limit ≤ 200); `?name=<exact>` looks one up.

## Update a template

```bash
curl -X PATCH -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates/tpl_01K…" \
  -d '{ "version": "1.1.0", "default_ram_mb": 2048 }'
```

`PATCH /v1/templates/:id` accepts `version`, `default_cpu`, `default_ram_mb`, `default_disk_gb`, `ready_cmd`, `entrypoint`. The image and rootfs are immutable — changing them is a rebuild. `409` while building, `400` for a floating `version`.

`ready_cmd` is stored but never run at boot — a sandbox is `running` as soon as it boots, not when your app is serving. Poll your app's health endpoint via [exec](exec.md) instead.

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

Delete is soft — the row goes `deprecated` and the name frees immediately. Existing sandboxes keep running; new boots from the template stop. Guards: `409 build_in_progress` while a build is running, `409 template_in_use` with the count of live sandboxes still bound.

## Template defaults

Sandbox create resolves each of `cpu`/`ram_mb`/`disk_gb` from your explicit request value, falling back to the template's `default_*`. Those defaults are also **minimums** — an explicit value below them is rejected with `400` on create and resize. Resize returns the machine-readable `below_template_minimum` code; create returns the message only.

## Rebuilds

Rebuilding a name your org already owns returns the existing template with `existing: true` — no duplicate. `failed` and `deprecated` names are free to rebuild. Global names like `pt-base` can't be claimed.

## Limits

| Limit | Value |
|---|---|
| Name | `/^[a-z0-9][a-z0-9._-]*$/`, ≤ 64 chars |
| Templates per org | free 10 · pro 50 · enterprise 500 — `429 org_template_quota_exceeded` with `quota`/`used` |
| Rootfs size per build | 20,480 MB — `400 template_size_cap_exceeded` with `max_size_mb` |
| Builder `.copy()` file | 256 KiB inline |
| `from-patch` files | 32 per call |

Floating tags — `latest`, `lts`, `stable`, `main`, `master`, `edge`, `rolling` — are rejected on `image` and `version` with `400 floating_tag_rejected`. An untagged image slips through and pulls `:latest` on build — pin a version or digest.

## See also

- [Sandboxes](sandboxes.md) — create with `"template": "<name>"` or an inline `image`
- [Declarative builder](declarative-builder.md) — the full step-by-step build API
- [Snapshots](snapshots.md) — capture a running sandbox
- [CLI](cli.md) — `pt template list | get | build | rm`

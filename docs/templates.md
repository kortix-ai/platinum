---
icon: Layers
title: Templates
description: Reusable images with packages, files, and default resources baked in.
---

A template is a reusable image with your packages, files, and default CPU/RAM/disk baked in. Every sandbox boots from a template; the create call defaults to **`pt-base`**, a minimal template. Sandboxes boot fresh copies — the template itself never changes.

Builds run in the background: `building` → `ready` or `failed`. You can also manage templates in the [dashboard](https://platinum.dev/dashboard#templates).

## Build from an image

This turns an existing Docker image into a named template.

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const tpl = await Template.fromImage("python:3.13-slim")
  .build(client, { name: "py3-data", default_ram_mb: 1024 });
```

```python
import os
from platinum import Platinum, Template

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
tpl = Template.from_image("python:3.13-slim").build(client, "py3-data", default_ram_mb=1024)
```

```bash
pt template build py3-data --image python:3.13-slim --cpu 2 --ram 1024 --wait
```

```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"py3-data","image":"python:3.13-slim","default_cpu":2,"default_ram_mb":1024}'
```

The build pins and pulls the image. The rootfs grows to fit it. `build()` waits until the template is `ready` (up to 5 min). Pass `wait_ms: 0` to skip the wait and poll `templates.get(id)` yourself.

If you omit `entrypoint`, the image's own `CMD`/`ENTRYPOINT` runs at boot, supervised. Set `"none"` for a pure code-runner that launches nothing. Bake environment variables with the builder's `.env()` step, or pass `env` at sandbox create.

When the template is `ready`, create sandboxes with `"template": "py3-data"`. See [Sandboxes](sandboxes.md).

## Prepare the first boot

Use exact-template materialization after a build when first-boot latency matters.
This assembles the immutable rootfs on one eligible host. It does not start a VM
or consume running-sandbox quota.

```curl
curl -X POST "$PT_API_URL/v1/templates/tpl_01K…/materialize" \
  -H "Authorization: Bearer $PT_TOKEN"
```

The route waits up to 15 seconds. It returns `200` when the rootfs is ready. It
returns `202` when assembly continues in the background. Repeating the request
reuses the same in-flight command.

## Build with code

`Template` also defines an image as a chain of steps in code — `pipInstall`, `aptInstall`, `copy`, `workdir`, and more. The [declarative builder](declarative-builder.md) page owns the full step reference and examples, including inline builds at sandbox create.

## Build from git

When the **apps** feature is enabled for your org, `POST /v1/templates/from-git` builds a template from a repo's Dockerfile. The CLI form is `pt template build <name> --repo <url>`. Request bodies: [API reference](/docs/api).

## List and get

`get` returns the template's current `state` and, after a build finishes, its `buildLogs`.

```ts
const all = await client.templates.list();
const tpl = await client.templates.get("tpl_01K…");
```

```python
all = client.templates.list()
tpl = client.templates.get("tpl_01K…")
```

```bash
pt template list
pt template get tpl_01K…
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates?name=py3-data"
# template detail routes: see /docs/api
```

## Update a template

The image and rootfs are baked in. To change them, rebuild. `PATCH` updates the version, default CPU/RAM/disk, and entrypoint.

```ts
// no typed method — use client.request("PATCH", "/v1/templates/tpl_01K…", { version: "1.1.0", default_ram_mb: 2048 })
```

```python
# no typed method — use client.request("PATCH", "/v1/templates/tpl_01K…", ...)
```

```bash
pt template update tpl_01K… --version 1.1.0 --ram 2048
```

```curl
curl -X PATCH -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/templates/tpl_01K…" \
  -d '{ "version": "1.1.0", "default_ram_mb": 2048 }'
```

## Delete a template

Delete sandboxes using the template before deleting it. An active build must finish or be cancelled first.

Deletion removes the template from lists and frees its name. Historical records remain available for audit.

```ts
await client.templates.delete("tpl_01K…");
```

```python
client.templates.delete("tpl_01K…")
```

```bash
pt template rm tpl_01K…
```

```curl
# template delete route: see /docs/api
```

## See also

- [Sandboxes](sandboxes.md) — create with `"template": "<name>"` or an inline `image`
- [Declarative builder](declarative-builder.md) — the full step-by-step build API
- [Snapshots](snapshots.md) — capture a running sandbox
- [CLI](cli.md) — `pt template list | get | build | rm`

---
icon: Layers
title: Templates
description: Bake your packages and files into an image once, then boot sandboxes from it in seconds.
---

A template is the image a sandbox boots from, with your packages, files and default CPU, RAM and disk baked in. Every sandbox starts from a fresh copy, so the template never changes. Without one, a sandbox boots `pt-base`.

## Build from an image

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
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
pt template build py3-data --image python:3.13-slim --ram 1024 --wait
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "py3-data", "image": "python:3.13-slim", "default_ram_mb": 1024}'
```

A build goes `building`, then `ready` or `failed`. `build()` waits up to 5 minutes. Once it's `ready`, create sandboxes with `template: "py3-data"`.

- Pin the image to a version or a `@sha256:` digest. `latest` and other floating tags are rejected.
- The image's own `CMD` or `ENTRYPOINT` runs at boot. Pass `entrypoint` to replace it.
- Building a name you already have returns that template with `existing: true`. It doesn't rebuild. Use a new name, or delete the old one first.

To add packages and files in code, use the [declarative builder](declarative-builder.md).

## Build from git

```bash
pt template build my-agent --repo https://github.com/acme/agent --dockerfile Dockerfile --wait
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-git" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "my-agent", "repo": "https://github.com/acme/agent", "dockerfile": "Dockerfile"}'
```

Builds the repo's Dockerfile. Add `ref`, `subdir`, or `token` for a private repo (`--ref`, `--subdir`, `--token`). Needs the **apps** feature on for your organization.

## Start sandboxes with processes running

A stateful template is captured while it runs, memory included. Its sandboxes start with your server already up and serving.

```ts
const tpl = await Template.fromPythonImage("3.13-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .copy("app.py", "/app/app.py")
  .entrypoint("uvicorn app:app --app-dir /app --host 0.0.0.0 --port 8000")
  .stateful({ http: { port: 8000, path: "/health" } })
  .build(client, { name: "warm-api" });
```
```python
tpl = (Template.from_python_image("3.13-slim")
       .pip_install(["fastapi", "uvicorn"])
       .copy("app.py", "/app/app.py")
       .entrypoint("uvicorn app:app --app-dir /app --host 0.0.0.0 --port 8000")
       .stateful({"http": {"port": 8000, "path": "/health"}})
       .build(client, "warm-api"))
```

`stateful` captures when `cmd` exits 0, when `http` returns 2xx, or right after boot if you pass neither. It waits `timeoutSec`, 180 by default and at most 1800. Over the API, send `capture: "stateful"` and `capture_condition` to `from-image` or `from-spec`.

- The create response says `via: "restore"` when it started from the capture, `"cold-boot"` when it didn't.
- Only a create with the template's default sizes and no volumes uses the capture.
- If the condition fails three times, sandboxes cold-boot and the build logs say `stateful capture unmet`.
- Every sandbox gets the capture's `env` (the second argument). Keep credentials out of it.

## Prepare another region

```curl
curl -X POST "$PT_API_URL/v1/templates/$TPL/prepare" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"region": "us-east"}'
```

Copies a `ready` template to another [region](regions.md) ahead of time. `200` means it's there. `202` means it's copying: call again after `retry_after_ms`. If you created a sandbox in that region in the last 7 days, new templates are copied there anyway.

## List and get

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
pt template get py3-data
```
```curl
curl "$PT_API_URL/v1/templates" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/templates/$TPL" -H "Authorization: Bearer $PT_TOKEN"
```

`list` returns every template you can see, newest first. `get` adds the build logs.

## Update a template

```ts
await client.request("PATCH", "/v1/templates/tpl_01K…", { version: "1.1.0", default_ram_mb: 2048 });
```
```python
client.request("PATCH", "/v1/templates/tpl_01K…", json={"version": "1.1.0", "default_ram_mb": 2048})
```
```bash
pt template update tpl_01K… --version 1.1.0 --ram 2048
```
```curl
curl -X PATCH "$PT_API_URL/v1/templates/$TPL" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"version": "1.1.0", "default_ram_mb": 2048}'
```

Changes the version, default CPU, RAM and disk, and the entrypoint. The image itself is fixed: rebuild to change it.

## Delete a template

```ts
await client.templates.delete("tpl_01K…");
```
```python
client.templates.delete("tpl_01K…")
```
```bash
pt template rm py3-data
```
```curl
curl -X DELETE "$PT_API_URL/v1/templates/$TPL" -H "Authorization: Bearer $PT_TOKEN"
```

Delete the sandboxes that use it first; archived ones don't count. Stop a running build with `POST /v1/templates/:id/cancel`. Deleting frees the name.

## Limits

| | |
|---|---|
| Name | Lowercase letters, digits, `.` `_` `-`; up to 64 characters |
| Default CPU · RAM · disk | 1–16 · 128–32,768 MB · 1–100 GB |
| Image size (`size_mb`) | 20,480 MB by default, set by your plan |
| Templates per organization | 10 by default, set by your plan |

## Errors

| Code | Status | Meaning |
|---|---|---|
| `floating_tag_rejected` | 400 | The image or version isn't pinned. |
| `template_size_cap_exceeded` | 400 | `size_mb` is over your cap. `max_size_mb` says what it is. |
| `template_not_found` | 404 | No template with that id in your organization. |
| `template_in_use` | 409 | Sandboxes still use it. Delete them first. |
| `build_in_progress` | 409 | Wait for the build, or cancel it. |
| `org_template_quota_exceeded` | 429 | Delete a template first. |
| `rate_limited` | 429 | Too many builds started. Retry after `Retry-After`. |

## See also

- **[Declarative builder](declarative-builder.md)**: build an image from steps in code
- **[Sandboxes](sandboxes.md)**: create from `template` or an inline `image`
- **[Snapshots](snapshots.md)**: copy a running sandbox's disk
- **[CLI](cli.md)**: every `pt template` command

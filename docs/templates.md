---
icon: Layers
title: Templates
description: Turn any Docker image into a template that sandboxes boot from.
---

A template is the image a sandbox boots from, with its default CPU, RAM and disk. Build one from any Docker image, then create sandboxes from it by name.

Manage templates in the **Templates** tab of the [dashboard](https://www.platinum.dev/dashboard#templates). A create that names no template boots the default template, `pt-base`.

## Quickstart

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const tpl = await Template.fromImage("python:3.13-slim").build(client, { name: "py313" });
console.log(tpl.state); // ready

const sbx = await client.sandboxes.create({ template: "py313" }, { waitForRunning: true });
console.log((await sbx.exec("python3 --version")).stdout); // Python 3.13.x
await sbx.delete();
```
```python
import os
from platinum import Platinum, Template

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

tpl = Template.from_image("python:3.13-slim").build(client, "py313")
print(tpl["state"])  # ready

sbx = client.sandboxes.create(template="py313", wait_for_running=True)
print(sbx.exec("python3 --version").stdout)  # Python 3.13.x
sbx.delete()
```

`build` waits until the template is `ready`. Every sandbox created from `py313` boots a fresh copy of it, and the template itself never changes.

## Pick a build route

| | **From an image** | **From steps in code** | **Inline at sandbox create** |
| --- | --- | --- | --- |
| Input | A pinned Docker image | A base image plus steps: `pip`, `apt`, `copy`, … | The same steps, passed as `image` |
| Result | A named template | A named template | A cached template, reused for the same steps |
| Surfaces | dashboard, SDK, CLI, API | SDK, API | SDK, API |
| Where | This page | [Declarative builder](declarative-builder.md) | [Declarative builder](declarative-builder.md#build-inline-at-sandbox-create) |

Build **from an image** when the image already holds what the sandbox needs. Use **steps in code** to add packages and files on top of a base image.

## Build a template from an image

Build a template by naming it and a pinned image.

1. Open the **Templates** tab and click **New template**.
2. Enter a **name** and a **docker image**, such as `python:3.13-slim`.
3. Set the default CPU, RAM and disk, then click **Build template**.

```ts
const tpl = await Template.fromImage("python:3.13-slim")
  .build(client, { name: "py3-data", default_cpu: 2, default_ram_mb: 1024 });
```
```python
tpl = Template.from_image("python:3.13-slim").build(client, "py3-data", default_cpu=2, default_ram_mb=1024)
```
```bash
pt template build py3-data --image python:3.13-slim --cpu 2 --ram 1024 --wait
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "py3-data", "image": "python:3.13-slim", "default_cpu": 2, "default_ram_mb": 1024}'
```

A build starts as `building` and ends `ready` or `failed`. While it waits for a free build slot, `buildPhase` is `queued`. The SDK `build` waits up to 5 minutes; pass `wait_ms: 0` to return at once and poll `templates.get(id)`. A failed build returns `state: "failed"` with its `build_logs`. It does not throw.

| Option | Default | Range |
| --- | --- | --- |
| `name` | required | Lowercase letters, digits, `.`, `_`, `-`; at most 64 characters |
| `default_cpu` | 1 | 1 to 16 |
| `default_ram_mb` | 512 | 128 to 32768 |
| `default_disk_gb` | 2 | 1 to 100 |
| `size_mb` | 1024 | The starting image size. The build grows it to fit, up to your organization's cap. |
| `entrypoint` | the image's own `CMD`/`ENTRYPOINT` | A command to run at boot instead, or `"none"` to run nothing |
| `region` | the build host's region | A region to pin the template to (CLI `--region`, API `region`) |

A sandbox can ask for other CPU, RAM and disk at create. Its tier limits still apply: see [Sandboxes](sandboxes.md).

### When the build is refused

| `code` | Status | Fix |
| --- | --- | --- |
| `floating_tag_rejected` | 400 | Pin the image: `python:3.13-slim` or an `@sha256:` digest. An image with no tag, or tagged `latest`, `lts`, `stable`, `main`, `master`, `edge` or `rolling`, is refused. |
| `template_size_cap_exceeded` | 400 | `size_mb` is over your organization's cap, given in `max_size_mb`. |
| `org_template_quota_exceeded` | 429 | Your organization is at its template limit. Delete a template you no longer use. |
| `rate_limited` | 429 | Too many builds started at once. Retry after `retry_after_s` seconds. |

A build with a name your organization already has builds nothing. It returns that template with `existing: true`. To rebuild, delete the template first or use a new name.

## Start sandboxes with processes running

Mark a template stateful to capture it while it runs, memory included, once a condition passes. Every sandbox created from it starts from that capture, with its processes already running.

```ts
// The TypeScript SDK has no stateful option. Use POST /v1/templates/from-image with "capture" (cURL tab).
```
```python
# The Python SDK has no stateful option. Use POST /v1/templates/from-image with "capture" (cURL tab).
```
```bash
# No CLI flag for a stateful template. Use the API (cURL tab).
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "warm-api", "image": "ghcr.io/acme/api:1.4.2", "capture": "stateful",
       "capture_condition": {"http": {"port": 8000, "path": "/health"}}}'
```

| `capture_condition` field | Captures when |
| --- | --- |
| `http: { port, path, timeoutSec? }` | `GET http://localhost:<port><path>` returns 2xx |
| `cmd` | The command exits 0 inside the running template |
| `timeoutSec` | How long the condition may take to pass: default 180, at most 1800 |
| neither `http` nor `cmd` | Right after the template boots |

Platinum captures a `ready` template in the background, on each host that runs it. The create response says how the sandbox started: `via: "restore"` from the capture, or `via: "cold-boot"`. A create boots cold on a host with no capture yet, and when it mounts volumes.

`capture_env` sets variables while the template is captured, and every sandbox inherits them. Do not put a credential there that every sandbox should not hold.

When the condition never passes, Platinum stops after three tries. The template stays `ready` and every sandbox boots cold. Its build logs say `stateful capture unmet`.

### Derive a warm copy

Derive a stateful copy of a `ready` template with `POST /v1/templates/{id}/derive` and `{ "name": …, "capture_condition"?, "capture_env"? }`. It shares the parent's image, so nothing builds. A name that exists returns that template with `existing: true`. An organization keeps at most 200 derived templates; past that, derive answers `429 derived_template_quota_exceeded`.

## Prepare a template in another region

Prepare a template in another region by copying its image there before the first create.

```ts
await client.request("POST", "/v1/templates/tpl_01K…/prepare", { region: "us-east" });
```
```python
client.request("POST", "/v1/templates/tpl_01K…/prepare", json={"region": "us-east"})
```
```bash
pt api POST /v1/templates/tpl_01K…/prepare -d '{"region": "us-east"}'
```
```curl
curl -X POST "$PT_API_URL/v1/templates/tpl_01K…/prepare" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"region": "us-east"}'
```

`200` means the image is in that region: `{ "state": "ready", "status": "ready" }`. `202` means the copy is queued or running. Send the same request again after `retry_after_ms`. `503 template_prepare_unavailable` means that region cannot take the image now. The template must be `ready`, or prepare answers `409 template_not_ready`.

## Manage a template

### List templates

`list` returns every template your organization can see, newest first, global templates included.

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
curl "$PT_API_URL/v1/templates?name=py3-data" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/templates/tpl_01K…" -H "Authorization: Bearer $PT_TOKEN"
```

To read one page, pass `limit` (at most 200) and `offset`, or `paginated=true` for `{ rows, total, has_more }`. `get` includes the template's `buildLogs`.

### Update a template

Update a template's version, default CPU, RAM and disk, or entrypoint. To change the image, build a new template.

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
curl -X PATCH "$PT_API_URL/v1/templates/tpl_01K…" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"version": "1.1.0", "default_ram_mb": 2048}'
```

A template that is `building` answers `409`. A floating version such as `latest` answers `400`.

### Delete a template

Delete a template by id. Deleting frees its name and its place in your template limit.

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
curl -X DELETE "$PT_API_URL/v1/templates/tpl_01K…" -H "Authorization: Bearer $PT_TOKEN"
```

A template that sandboxes still use answers `409 template_in_use` with the count in `in_use`. Delete those sandboxes first. A running build answers `409 build_in_progress`. Stop it with `POST /v1/templates/{id}/cancel`, which ends it `failed`.

## Limits

| Limit | Value |
| --- | --- |
| Templates per organization | Depends on your tier. See [Billing](billing.md). |
| Derived templates per organization | 200 |
| Template size | Your organization's cap. A refusal names it in `max_size_mb`. |
| Default CPU, RAM, disk | 1–16 vCPU, 128–32768 MB, 1–100 GB |
| Name | 64 characters |

## Billing

A template build bills its run time. Time in the build queue and builds that fail from a platform fault do not bill. See [Billing](billing.md) for the rate.

## See also

- [Declarative builder](declarative-builder.md): build an image from steps in code
- [Sandboxes](sandboxes.md): create a sandbox from a template
- [Snapshots](snapshots.md): capture a running sandbox
- [CLI](cli.md): every `pt template` command

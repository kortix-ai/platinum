---
icon: Layers
title: Templates
description: Build what a sandbox boots from, from a Docker image or from steps in code.
---

A template is what a sandbox boots from: a root filesystem with default CPU, RAM and disk. Build one from a Docker image, or from a base image plus steps in code, then create sandboxes from it by name.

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

`build` waits until the build ends `ready` or `failed`. Every sandbox created from `py313` boots a fresh copy of it, and the template itself never changes.

Build **from an image** when the image already holds what the sandbox needs. Build **from steps** to add packages and files on top of a base image, as a named template or inline at sandbox create.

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

A build ends `ready` or `failed`. The SDK `build` waits up to 5 minutes. A failed build returns its `build_logs` instead of throwing.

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

A build with a name your organization already has builds nothing. It returns that template with `existing: true`. A `failed` template with that name does not count. To rebuild, delete the template first or use a new name.

## Build a template from steps

Build a template by chaining steps from a base image, then calling `build`. The CLI and the API take the steps as JSON.

```ts
const tpl = await Template.fromPythonImage("3.13-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .entrypoint("uvicorn app:app --app-dir /app --host 0.0.0.0 --port 8000")
  .build(client, { name: "my-api", default_ram_mb: 1024 });
```
```python
tpl = (Template.from_python_image("3.13-slim")
       .pip_install(["fastapi", "uvicorn"])
       .entrypoint("uvicorn app:app --app-dir /app --host 0.0.0.0 --port 8000")
       .build(client, "my-api", default_ram_mb=1024))
```
```bash
# No CLI command for a step build. Send the JSON spec through the API passthrough.
pt api POST /v1/templates/from-spec -d @spec.json
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-spec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "name": "my-api",
    "base_image": "python:3.13-slim",
    "steps": [{ "op": "pip", "packages": ["fastapi", "uvicorn"] }],
    "entrypoint": "uvicorn app:app --app-dir /app --host 0.0.0.0 --port 8000",
    "default_ram_mb": 1024
  }'
```

A failed build does not throw. It returns `state: "failed"` with its `build_logs`, so check `state`.

### Choose a base image

Pin the base image to a version or a `@sha256:` digest. A build refuses an image with no tag, and the tags `latest`, `lts`, `stable`, `main`, `master`, `edge` and `rolling`.

| Factory (TS / Python) | Base image |
| --- | --- |
| `Template.fromImage(ref)` / `from_image` | Any image reference |
| `fromPythonImage(v)` / `from_python_image` | `python:<v>` |
| `fromNodeImage(v)` / `from_node_image` | `node:<v>` |
| `fromBunImage(v)` / `from_bun_image` | `oven/bun:<v>` |
| `fromUbuntuImage(v)` / `from_ubuntu_image` | `ubuntu:<v>` |
| `fromDebianImage(v)` / `from_debian_image` | `debian:<v>` |
| `fromAlpineImage(v)` / `from_alpine_image` | `alpine:<v>` |

### Add steps

Every step returns the builder, so calls chain. TypeScript names are camelCase and Python names are snake_case.

| Step (TS / Python) | JSON `op` | What it does |
| --- | --- | --- |
| `.runCmd(cmd)` / `.run_cmd` | `run` | Runs a shell command |
| `.pipInstall(pkgs)` / `.pip_install` | `pip` | Installs Python packages |
| `.npmInstall(pkgs)` / `.npm_install` | `npm` | Installs npm packages globally |
| `.aptInstall(pkgs)` / `.apt_install` | `apt` | Installs Debian or Ubuntu packages |
| `.env(key, value)` | `env` | Sets an environment variable |
| `.workdir(path)` | `workdir` | Sets the working directory |
| `.user(user)` | `user` | Sets the user for the next steps |
| `.copy(src, dst, mode?)` | `copy` | Puts a local file in the template, at most 256 KiB |
| `.containerRuntime()` / `.container_runtime()` | `kernel_modules` | Adds the full guest kernel module tree, so the sandbox can run dockerd or Podman |
| `.entrypoint(cmd)` | `entrypoint` field | The command the sandbox runs at boot |
| `.readyCmd(cmd)` / `.ready_cmd` | `ready_cmd` field | A check that runs after the entrypoint starts. The sandbox reports ready only when it exits 0. |

Write files larger than 256 KiB after create with the [filesystem API](filesystem.md). A spec takes at most 500 steps and 2 MiB of steps in all.

### Configure the build

TypeScript takes an options object: `build(client, { name, ... })`. Python takes the name, then keywords: `build(client, "name", default_cpu=2)`.

| Option | Default | Range |
| --- | --- | --- |
| `name` | required | Lowercase letters, digits, `.`, `_`, `-`; at most 64 characters |
| `version` | `"1.0.0"` | Floating versions such as `latest` are refused |
| `default_cpu` | 1 | 1 to 16 |
| `default_ram_mb` | 512 | 128 to 32768 |
| `default_disk_gb` | 2 | 1 to 100 |
| `size_mb` | 1024 | The starting image size, grown to fit up to your organization's cap |
| `wait_ms` | 300000 | How long `build` waits. `0` returns at once with `state: "building"`. |

A wait that runs out throws `PlatinumTimeoutError`, and the build keeps running. Poll `client.templates.get(id)` to pick it up.

## Build inline at sandbox create

Build inline by passing the builder as `image` at sandbox create. Platinum builds the template, caches it, and boots the sandbox in one call.

```ts
const image = Template.fromImage("alpine:3.20").runCmd("apk add --no-cache curl jq");
const sbx = await client.sandboxes.create(
  { image, env: { GREETING: "hi" } },
  { waitForRunning: true, waitTimeoutMs: 600_000 },
);
```
```python
image = Template.from_image("alpine:3.20").run_cmd("apk add --no-cache curl jq")
sbx = client.sandboxes.create(image=image, env={"GREETING": "hi"},
                              wait_for_running=True, wait_timeout_ms=600_000)
```
```bash
# No CLI flag for an inline image. Send the JSON body through the API passthrough.
pt api POST /v1/sandboxes --query "wait_for_state=running" -d @body.json
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"image": {"base_image": "alpine:3.20", "steps": [{"op": "run", "cmd": "apk add --no-cache curl jq"}]}}'
```

The first create with a spec builds it. Later creates with the same spec boot the cached template at once.

| Rule | Behavior |
| --- | --- |
| `image` and `template` | Send one, not both. |
| Cache key | `base_image`, `steps`, `entrypoint` and `ready_cmd`. A change to `size_mb` or a `default_*` reuses the cached build. |
| Cache scope | Your organization and region. Another organization builds its own copy. |
| Failed build | The next create with the same spec builds again. |
| `size_mb` | At most 20480. |
| Slow build | A create waits about 70 seconds for a new build. After that it returns `503 image_build_pending`, and the build keeps running. The SDKs retry, and the retry joins the same build. |

## Start sandboxes with processes running

Mark a template stateful to capture it while it runs, memory included, once a condition passes. Every sandbox created from it starts from that capture, with its processes already running.

```ts
const tpl = await Template.fromImage("ghcr.io/acme/api:1.4.2")
  .stateful({ http: { port: 8000, path: "/health" } })
  .build(client, { name: "warm-api" });
```
```python
tpl = (Template.from_image("ghcr.io/acme/api:1.4.2")
       .stateful({"http": {"port": 8000, "path": "/health"}})
       .build(client, "warm-api"))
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

`capture_env` (SDK: the second argument of `stateful`) sets variables while the template is captured. Every sandbox inherits them. Do not put a credential there that every sandbox should not hold.

A stateful template needs `build`: an inline `image` cannot be captured. When the condition never passes, Platinum stops after three tries. The template stays `ready` and every sandbox boots cold. Its build logs say `stateful capture unmet`.

### Derive a warm copy

Derive a stateful copy of a `ready` template with `POST /v1/templates/{id}/derive`, passing a `name` and optionally `capture_condition` and `capture_env`. It shares the parent's image, so nothing builds.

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

The template must be `ready`. The call returns `state: "ready"` once the image is in that region. Until then, send the same request again after `retry_after_ms`.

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

`get` includes the template's `buildLogs`.

### Update a template

Update a template's version, default CPU, RAM and disk, entrypoint, or `ready_cmd`. To change the image, build a new template.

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

Delete the sandboxes that use it first. To stop a running build, call `POST /v1/templates/{id}/cancel`.

## Limits

| Limit | Value |
| --- | --- |
| Templates per organization | Depends on your tier. See [Billing](billing.md). |
| Derived templates per organization | 200 |
| Template size | Your organization's cap. A refusal names it in `max_size_mb`. |
| Default CPU, RAM, disk | 1–16 vCPU, 128–32768 MB, 1–100 GB |
| Name | 64 characters |

## Errors

| `code` | Status | Fix |
| --- | --- | --- |
| `floating_tag_rejected` | 400 | Pin the image: `python:3.13-slim` or an `@sha256:` digest. An image with no tag, or tagged `latest`, `lts`, `stable`, `main`, `master`, `edge` or `rolling`, is refused. |
| `template_size_cap_exceeded` | 400 | `size_mb` is over your organization's cap, given in `max_size_mb`. |
| `template_not_ready` | 409 | Prepare needs a `ready` template. |
| | 409 | Update needs a template that is not `building`. |
| `template_in_use` | 409 | Sandboxes still use the template. `in_use` counts them. Delete them first. |
| `build_in_progress` | 409 | Cancel the build before you delete the template. |
| `org_template_quota_exceeded` | 429 | Your organization is at its template limit. Delete a template you no longer use. |
| `rate_limited` | 429 | Too many builds started at once. Retry after `retry_after_s` seconds. |
| `derived_template_quota_exceeded` | 429 | Your organization has 200 derived templates. |
| `template_prepare_unavailable` | 503 | That region cannot take the image now. |
| `image_build_failed` | 422 | A step failed. The body carries `template_id` and the last 4,000 characters of `build_logs`. Fix the step the log names. |
| `image_build_unavailable` | 503 | The build lost its host. With `retryable: true`, the SDKs retry. |
| `image_build_pending` | 503 | An inline build is still running. Retry the create after `retry_after` seconds. The SDKs retry for you. |

## Billing

A template build bills its run time. Time in the build queue and builds that fail from a platform fault do not bill. See [Billing](billing.md) for the rate.

## See also

- [Sandboxes](sandboxes.md): create a sandbox from a template
- [API reference](/docs/api): the `/v1/templates/from-spec` request and response
- [Snapshots](snapshots.md): capture a running sandbox
- [CLI](cli.md): every `pt template` command

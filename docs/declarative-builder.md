---
icon: Hammer
title: Declarative builder
description: Describe a template image as a chain of steps in code, and skip the Dockerfile.
---

`Template` describes an image as a chain of steps in your code. Build it as a named [template](templates.md), or pass it straight to sandbox create and get a sandbox from it in one call.

## Build a template

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });

const tpl = await Template.fromPythonImage("3.13-slim")
  .aptInstall(["curl", "ripgrep"])
  .pipInstall(["requests"])
  .env("LOG_LEVEL", "info")
  .entrypoint("python -m http.server 8000")
  .build(client, { name: "my-agent", default_ram_mb: 1024 });

if (tpl.state === "failed") throw new Error(tpl.build_logs);
```
```python
import os
from platinum import Platinum, Template

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

tpl = (Template.from_python_image("3.13-slim")
       .apt_install(["curl", "ripgrep"])
       .pip_install(["requests"])
       .env("LOG_LEVEL", "info")
       .entrypoint("python -m http.server 8000")
       .build(client, "my-agent", default_ram_mb=1024))

if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])
```
```curl
curl -X POST "$PT_API_URL/v1/templates/from-spec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "name": "my-agent",
    "base_image": "python:3.13-slim",
    "steps": [
      {"op": "apt", "packages": ["curl", "ripgrep"]},
      {"op": "pip", "packages": ["requests"]},
      {"op": "env", "key": "LOG_LEVEL", "value": "info"}
    ],
    "entrypoint": "python -m http.server 8000",
    "default_ram_mb": 1024
  }'
```

`build()` waits until the template is `ready` or `failed`. A failed build doesn't throw, so check `state`. Then create sandboxes with `template: "my-agent"`.

The chain is SDK-only. Over the API, send the steps as JSON.

## Pick a base image

Start from `Template.fromImage(ref)`, or a shortcut: `fromPythonImage`, `fromNodeImage`, `fromBunImage` (`oven/bun`), `fromUbuntuImage`, `fromDebianImage` or `fromAlpineImage`, each taking a version. Python uses snake_case: `from_python_image("3.13-slim")`.

Pin a version or a `@sha256:` digest. `latest`, `stable`, `main` and other floating tags are rejected, and so is an image with no tag.

## Add steps

| Step (TS) | Does |
|---|---|
| `.runCmd(cmd)` | Runs a shell command. |
| `.aptInstall(pkgs)` · `.pipInstall(pkgs)` · `.npmInstall(pkgs)` | Installs packages. npm installs globally. |
| `.env(key, value)` · `.workdir(path)` · `.user(user)` | Like `ENV`, `WORKDIR` and `USER` in a Dockerfile. |
| `.copy(src, dst, mode?)` | Copies a local file in, up to 256 KiB. |
| `.containerRuntime()` | Adds the kernel modules Docker and Podman need. |
| `.entrypoint(cmd)` | What the sandbox runs at boot. |
| `.stateful(when, env?)` | Starts sandboxes with processes running. See [Templates](templates.md#start-sandboxes-with-processes-running). |

Python names are the same in snake_case: `run_cmd`, `pip_install`, `container_runtime`. For a file over 256 KiB, write it after create with the [filesystem API](filesystem.md).

## Build options

| Option | Default | |
|---|---|---|
| `name` | required | Lowercase letters, digits, `.` `_` `-`, up to 64 characters. |
| `version` | `"1.0.0"` | Must be pinned, not `latest`. |
| `default_cpu` · `default_ram_mb` · `default_disk_gb` | `1` · `512` · `2` | What a sandbox gets when create doesn't say. |
| `size_mb` | `1024` | Starting image size. Your plan caps it. |
| `wait_ms` | `300000` | How long `build()` waits. `0` returns at once. |

If the wait runs out, `build()` throws `PlatinumTimeoutError` but the build keeps going. Pick it up with `templates.get(id)`.

## Build inline at sandbox create

```ts
const image = Template.fromImage("alpine:3.20").runCmd("apk add --no-cache curl jq");
const sbx = await client.sandboxes.create({ image }, { waitForRunning: true, waitTimeoutMs: 600_000 });
```
```python
image = Template.from_image("alpine:3.20").run_cmd("apk add --no-cache curl jq")
sbx = client.sandboxes.create(image=image, wait_for_running=True, wait_timeout_ms=600_000)
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"image": {"base_image": "alpine:3.20", "steps": [{"op": "run", "cmd": "apk add --no-cache curl jq"}]}}'
```

Platinum builds the image, then boots a sandbox from it. The same spec next time skips the build.

- The build must finish within 240 seconds. For a big image, build a named template first.
- The cache key is the base image, steps and entrypoint. Changing only sizes reuses the old build.
- Pass `image` or `template`, not both. A stateful template can't be built inline.

## Errors

| Code | Status | Meaning |
|---|---|---|
| `floating_tag_rejected` | 400 | The image or version isn't pinned. `rejected` names it. |
| `template_size_cap_exceeded` | 400 | `size_mb` is over your cap, given in `max_size_mb`. |
| `image_build_failed` | 422 | The inline build failed. `build_logs` has the tail of the log. |
| `image_build_unavailable` | 503 | The build lost its host. The SDKs retry it. |

## See also

- **[Templates](templates.md)**: build from an image or git, update and delete
- **[Sandboxes](sandboxes.md)**: create options and lifecycle
- **[API reference](/docs/api)**: the full `from-spec` schema

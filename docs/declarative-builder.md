---
icon: Hammer
title: Declarative builder
description: Define a template as a chain of steps in code, and build it once or inline at sandbox create.
---

`Template` defines a template as a base image plus a chain of steps in code. Build the chain as a named template, or pass it inline when you create a sandbox.

The step chain lives in the SDKs. The API takes the same steps as JSON at `POST /v1/templates/from-spec`. To build from an image with no steps, see [Templates](templates.md).

## Quickstart

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const tpl = await Template.fromPythonImage("3.13-slim")
  .aptInstall(["curl"])
  .pipInstall(["requests"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")
  .build(client, { name: "my-agent" });
if (tpl.state === "failed") throw new Error(tpl.build_logs);

const sbx = await client.sandboxes.create({ template: "my-agent" }, { waitForRunning: true });
console.log((await sbx.exec("cd /app && python3 app.py")).stdout);
await sbx.delete();
```
```python
import os
from platinum import Platinum, Template

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

tpl = (Template.from_python_image("3.13-slim")
       .apt_install(["curl"])
       .pip_install(["requests"])
       .env("LOG_LEVEL", "info")
       .workdir("/app")
       .copy("app.py", "/app/app.py")
       .build(client, "my-agent"))
if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])

sbx = client.sandboxes.create(template="my-agent", wait_for_running=True)
print(sbx.exec("cd /app && python3 app.py").stdout)
sbx.delete()
```

`build` sends the steps and waits until the template is `ready`. `copy` reads `app.py` from your machine and puts it in the template.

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

A failed build does not throw. It returns `state: "failed"` with the end of its `build_logs`, so check `state`. A build with a name your organization already has returns that template and builds nothing.

### Choose a base image

Pin the base image to a version or a `@sha256:` digest. A build refuses an image with no tag, and the tags `latest`, `lts`, `stable`, `main`, `master`, `edge` and `rolling`, with `400 floating_tag_rejected`.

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
| `image` and `template` | Send one. Both answer `400`. |
| Cache key | `base_image`, `steps`, `entrypoint` and `ready_cmd`. A change to `size_mb` or a `default_*` reuses the cached build. |
| Cache scope | Your organization and region. Another organization builds its own copy. |
| Failed build | The next create with the same spec builds again. |
| Build time | At most 240 seconds. For a slower image, `build` a named template first. |

### When the inline build fails

| `code` | Status | Meaning |
| --- | --- | --- |
| `image_build_failed` | 422 | A step failed. The body carries `template_id` and the last 4,000 characters of `build_logs`. Fix the step the log names. |
| `image_build_unavailable` | 503 | The build lost its host. With `retryable: true`, the SDKs retry. |
| `floating_tag_rejected` | 400 | The base image is not pinned. `rejected` names it. |
| `template_size_cap_exceeded` | 400 | `size_mb` is over your organization's cap, given in `max_size_mb`. |

```json
{ "error": "inline-image build failed", "code": "image_build_failed", "template_id": "tpl_…",
  "build_logs": "…ERROR: unable to select packages:\n  nosuchpkg (no such package)…" }
```

A build still running after 240 seconds fails the create with `502`.

## See also

- [Templates](templates.md): build from an image, list, update and delete templates
- [Sandboxes](sandboxes.md): create options and lifecycle
- [API reference](/docs/api): the `/v1/templates/from-spec` request and response

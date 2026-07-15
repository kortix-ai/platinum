---
icon: Layers
title: Templates
description: Bake custom rootfs images with packages, files, and default specs.
---

A template is an `ext4` rootfs plus a default spec (CPU/RAM/disk). Creating a sandbox with `"template": "<name>"` makes an O(1) copy-on-write clone of that rootfs and boots a fresh VM on it.

Five ways to build one:

- **from a Docker image** — `POST /v1/templates/from-image`
- **with the SDK builder** — compiled to `POST /v1/templates/from-spec`
- **from a Dockerfile + build context** — `POST /v1/templates/from-build`
- **from a git repository** — `POST /v1/templates/from-git`
- **inline** on `POST /v1/sandboxes` — build + boot in one call

The always-available `pt-base` template includes Python 3 and `sh`. Build from
an explicit image such as `node:22-slim` or `python:3.13-slim` when your runtime
or system-package requirements differ from that stable default.

Every build endpoint returns `202` with a `tpl_<ULID>` and builds asynchronously: `building → ready | failed`. Rebuilding a name your org already owns is idempotent: the API adopts the existing row and returns `200` (ready) or `202` (building) with `{ "id", "name", "state", "existing": true }`. The collision check also matches global templates, so you cannot claim a name like `pt-base`. `failed` and `deprecated` rows never block a rebuild.

## Build from a Docker image

Pass any public Docker image; the build host flattens it into a bootable rootfs.

```bash
curl -X POST $PT_API_URL/v1/templates/from-image \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{
    "name":           "py3-data",
    "image":          "python:3.13-slim",
    "size_mb":        1024,
    "entrypoint":     "uvicorn app:app --host 0.0.0.0",
    "default_ram_mb": 1024,
    "default_cpu":    2
  }'
```

Accepted fields: `name`, `image`, `entrypoint?`, `version?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `size_mb?`, `region?`, plus the `capture*` fields for [stateful templates](stateful-templates.md).

> **Warning: there is no `env` field.** Unknown keys are silently stripped — an `"env": {…}` in the body is discarded with no error. To bake environment variables, use the SDK builder's `.env()` step, or pass `env_vars` at sandbox create.

`size_mb` is the *initial* ext4 size, not a cap — the build auto-grows the filesystem to fit the image. `entrypoint` semantics:

- **omitted** — the image's `CMD`/`ENTRYPOINT` is auto-discovered and run as a supervised child process. Override it in-guest with `PT_APP_CMD`.
- **`"none"`** — pure code-runner, nothing launched at boot.

There is no log streaming. `buildLogs` stays empty until the build completes; follow a build by polling:

```bash
GET /v1/templates/:id
```

```jsonc
{
  "id":        "tpl_01K…",
  "name":      "py3-data",
  "state":     "building",       // building → ready | failed  (deprecated after DELETE)
  "buildLogs": ""                // populated on completion — last ~32 KiB, secrets redacted
}
```

Once `state: ready`, create sandboxes with `"template": "py3-data"`.

## Build with the SDK builder

Dockerfile-as-code. The builder compiles to `POST /v1/templates/from-spec` and follows the same async flow.

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const tpl = await Template
  .fromPythonImage("3.13-slim")
  .pipInstall(["pandas", "fastapi", "uvicorn"])
  .aptInstall(["curl", "ripgrep"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .copy("app.py", "/app/app.py")          // inline, <256 KiB — larger throws
  .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
  .build(client, { name: "my-agent", default_ram_mb: 1024 });

if (tpl.state === "failed") throw new Error(tpl.build_logs);
```

```python
import os
from platinum import Platinum, Template

client = Platinum(url=os.environ["PT_API_URL"], token=os.environ["PT_TOKEN"])
tpl = (Template.from_python_image("3.13-slim")
       .pip_install(["pandas", "fastapi", "uvicorn"])
       .apt_install(["curl", "ripgrep"])
       .env("LOG_LEVEL", "info")
       .workdir("/app")
       .copy("app.py", "/app/app.py")     # inline, <256 KiB — larger raises
       .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
       .build(client, "my-agent", default_ram_mb=1024))

if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])
```

Base-image factories: `fromImage(ref)`, `fromPythonImage`, `fromNodeImage`, `fromBunImage`, `fromUbuntuImage`, `fromDebianImage`, `fromAlpineImage` — snake_case in Python.

| Call (TS / Python) | Equivalent Dockerfile |
|---|---|
| `.aptInstall` / `.apt_install([...])` | `RUN apt-get install -y …` |
| `.pipInstall` / `.pip_install([...])` | `RUN pip install …` |
| `.npmInstall` / `.npm_install([...])` | `RUN npm install -g …` |
| `.copy(src, dst, mode?)` | `COPY` (inline, <256 KiB — larger throws) |
| `.runCmd` / `.run_cmd(cmd)` | `RUN` |
| `.env(k, v)` | `ENV` |
| `.workdir(path)` | `WORKDIR` |
| `.user(user)` | `USER` |
| `.entrypoint(cmd)` | `ENTRYPOINT` |
| `.readyCmd` / `.ready_cmd(cmd)` | stored on the template — see below |

`build()` queues the build, then polls every 3 s (default wait 5 minutes; `wait_ms: 0` fires and returns `state: "building"`). A failed build returns `state: "failed"` with `build_logs`. A build that outlives the wait **throws `PlatinumTimeoutError`** — the build keeps running server-side; poll `templates.get(id)` to pick it up.

> **Warning: `ready_cmd` is not a boot gate.** It is stored on the template, but nothing in the boot path runs it — a sandbox transitions to `running` as soon as the in-VM agent answers a ping (polled every 250 ms, 30 s budget). To wait until your app is serving, poll its health endpoint via [exec](exec-files.md), or use a stateful template's `captureCondition` — see [stateful-templates](stateful-templates.md).

## Build inline at sandbox create

Pass `image: {…}` to `POST /v1/sandboxes` for build + boot in one call. The control plane hashes the spec, reuses a cached `inline-<hash>` template when one is `ready`, waits if `building`, and rebuilds automatically if the previous build `failed`.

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
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{
    "image": {
      "base_image": "alpine:3.20",
      "steps": [{ "op": "run", "cmd": "apk add --no-cache curl jq" }],
      "size_mb": 256
    }
  }'
```

`image` and `template` are mutually exclusive. The cache is org-scoped: two orgs with identical specs each pay their own first build. The cache hash covers only `base_image`, `steps`, `entrypoint`, and `ready_cmd` — changing just `size_mb` or `default_*` still hits the old cached template.

> **Warning: inline builds run on a fixed 300 s budget.** `wait_timeout_ms` is clamped to 60,000 ms, and the build itself gets at most 5 minutes inside the request — a slower build returns `502 { "error": "inline-image build failed" }` regardless of the wait. For big images, build explicitly via `/from-image` or the SDK builder and create from the template by name.

## Build from a build context

For real Dockerfiles with large baked files. Contexts are often hundreds of MB, so they upload straight to object storage:

```bash
# 1. Get a presigned upload URL (valid 1 hour)
POST /v1/templates/from-build/presign
# → { "context_s3_key": "build-contexts/<ulid>.tar.gz", "upload_url": "https://…" }

# 2. PUT your context (.tar.gz containing the Dockerfile) to upload_url

# 3. Queue the build
POST /v1/templates/from-build
{
  "name":           "my-app",
  "context_s3_key": "build-contexts/….tar.gz",
  "dockerfile":     "Dockerfile"          // path inside the tar, default "Dockerfile"
}
```

Also accepts `size_mb?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `entrypoint?`, `region?`, and the `capture*` fields. The presign step returns `503 unavailable` when the deployment has no object storage configured.

## Build from git

Clone a repository on a build host and build it — a Dockerfile if present, otherwise nixpacks framework auto-detect:

```bash
POST /v1/templates/from-git
{
  "name":   "my-app",
  "repo":   "https://github.com/acme/my-app",
  "ref":    "v1.4.2",                 // branch, tag, or commit — optional
  "subdir": "services/api",           // optional
  "token":  "ghp_…"                   // private repos — optional
}
```

Also accepts `dockerfile?`, `size_mb?`, `default_cpu?`, `default_ram_mb?`, `default_disk_gb?`, `region?`. `repo` must be an http(s) URL. The `token` is injected into the clone, never persisted on the template row, and redacted from build logs.

## Patch a template

Replace up to 32 files in an existing template without a rebuild — seconds instead of minutes. Upload each file gzipped via `/from-build/presign`, then:

```bash
POST /v1/templates/from-patch
{
  "name":                 "my-agent-v2",
  "source_template_name": "my-agent",
  "files": [
    { "s3_key": "build-contexts/….gz", "guest_path": "/usr/local/bin/agent", "mode": 493 }
  ]
}
```

The source must be a `ready`, CAS-chunked template you can see: `404 source_not_found` otherwise, `409 source_not_chunked` if it has no CAS manifest. The new template inherits the source's spec and capture settings; stateful sources get a fresh warm capture.

## Derive a template

Clone a *ready* parent's rootfs under a new name as a `capture: stateful` template — no build, so org keys can call it. The warm-snapshot machinery boots it with `capture_env`, waits for `capture_condition`, and snapshots the running VM; sandboxes created from it CoW-fork that warm image.

```bash
POST /v1/templates/:id/derive
{
  "name": "proj-seed-myproj-ab12cd34ef56",
  "capture_condition": { "cmd": "curl -fsS localhost:8000/health", "timeoutSec": 240 },
  "capture_env": { "REPO_URL": "…", "TOKEN": "…" }
}
```

Also accepts `default_cpu?`, `default_ram_mb?`, `default_disk_gb?` overrides. Returns `201 { id, name, parent_id, state: "ready" }`. **`capture_env` is inherited by every fork** — scope secrets to what the seed serves.

Derive rules differ from the build endpoints: the name allows mixed case and up to 128 chars; derived templates skip the build quota (own cap: 200/org); and the collision check is global, not org-scoped — an existing `ready` row with the name returns `200 { existing: true }`, any other state returns `409` with the same shape. See [stateful-templates](stateful-templates.md).

## List and get templates

```ts
const all = await client.templates.list();
const tpl = await client.templates.get("tpl_01K…");   // full row incl. buildLogs
```

```python
all = client.templates.list()
tpl = client.templates.get("tpl_01K…")                # full row incl. buildLogs
```

```bash
GET /v1/templates                # ?name=<exact> to look one up
GET /v1/templates/:id
```

List strips `buildLogs` and `buildSpec` — fetch the detail row for logs. Raw HTTP paginates with `?paginated=true&limit=…&offset=…` → `{ rows, total, offset, limit, has_more }` (limit max 200); the SDK `list()` returns the plain array. For global templates viewed by a non-owning org, `buildLogs`/`buildSpec` come back `null`.

## Update a template

Edit metadata without a rebuild:

```bash
PATCH /v1/templates/:id
{ "version": "1.1.0", "default_ram_mb": 2048 }
```

Accepts `version`, `default_cpu`, `default_ram_mb`, `default_disk_gb`, `ready_cmd`, `entrypoint`. The image and rootfs are immutable — that's a rebuild. Returns `409` while the template is building and `400` for a floating `version`.

## Delete a template

```ts
await client.templates.delete("tpl_01K…");
```

```python
client.templates.delete("tpl_01K…")
```

```bash
DELETE /v1/templates/:id
```

Guards: `409 build_in_progress` while a build is pending or running, and `409 template_in_use` with the count of live sandboxes still bound to it. Delete is soft — the row goes `state: deprecated` and the name is immediately freed. Deleting a stateful parent cascades deprecation to its derived children: existing sandboxes keep running; new bakes and boots from those children stop.

## Build limits

| Limit | Value |
|---|---|
| Name | `/^[a-z0-9][a-z0-9._-]*$/`, max 64 chars (derive: mixed case, max 128) |
| Template quota per org | free 10 · pro 50 · enterprise 500 — `429 org_template_quota_exceeded` with `quota`/`used` |
| Derived templates per org | 200 (separate counter; derived rows skip the build quota) |
| Rootfs size per build | 20,480 MB — `400 template_size_cap_exceeded` with `max_size_mb` |
| Inline `image.size_mb` | max 20,480 |
| Inline `copy` step | 256 KiB per file |
| `from-patch` files | 32 per call |
| No healthy build host in `region` | `503 { "code": "unavailable" }` on every build endpoint |

Floating tags — `latest`, `lts`, `stable`, `main`, `master`, `edge`, `rolling` — are rejected on `image`, `base_image`, and `version` with `400 { "code": "floating_tag_rejected", "rejected": "…" }`. An image with no tag at all is accepted and pulls `:latest` on the host — the check only sees explicit tags. Pin a version or digest anyway.

## See also

- **[Sandboxes](sandboxes.md)** — create with `"template": "<name>"`
- **[Stateful templates](stateful-templates.md)** — warm snapshots, capture conditions, derive
- **[Files](exec-files.md#files--read--write--delete)** — push code into a sandbox after create instead of baking it

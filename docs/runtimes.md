---
icon: Cpu
title: Runtimes
description: List the execution backends and select one when you create a sandbox.
---

A runtime is the execution backend that runs a sandbox. The default runtime is `microvm`. Every sandbox created before runtimes existed is a `microvm`.

## List runtimes

The response lists every registered runtime. A runtime with `status: planned` is registered but cannot boot yet. Create refuses it with `501`.

```ts
const { runtimes } = await client.request("GET", "/v1/runtimes");
```

```python
runtimes = client.request("GET", "/v1/runtimes")["runtimes"]
```

```bash
# no dedicated CLI command — use pt api
pt api /v1/runtimes
```

```curl
curl -sS "$PT_API_URL/v1/runtimes" -H "Authorization: Bearer $PT_TOKEN"
```

Each entry carries `key`, `label`, `status`, `description`, and `capabilities`. Read `capabilities` before you depend on a feature. A runtime that sets `exec: false` does not run commands.

## Select a runtime

Set `runtime` when you create a sandbox. Omit it for a `microvm`.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", runtime: "microvm" });
```

```python
sbx = client.sandboxes.create(template="pt-base", runtime="microvm")
```

```bash
pt sandbox create -t pt-base --runtime microvm
```

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","runtime":"microvm"}'
```

The response carries `runtime`. An unknown runtime is a `400`. A runtime that is registered but disabled in this environment is a `501` with `code: runtime_not_enabled`.

## Filter by runtime

```ts
const { rows } = await client.sandboxes.list({ runtime: "microvm" });
```

```python
rows = client.sandboxes.list(runtime="microvm")["rows"]
```

```bash
pt sandbox list --runtime microvm
```

```curl
curl -sS "$PT_API_URL/v1/sandboxes?paginated=true&runtime=microvm" -H "Authorization: Bearer $PT_TOKEN"
```

An unknown runtime in the filter is a `400` that names the known runtimes. It is not an empty page.

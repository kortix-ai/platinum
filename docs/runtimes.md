---
icon: Cpu
title: Runtimes
description: List the execution backends and select one when you create a sandbox.
---

A runtime is the execution backend that runs a sandbox. The default runtime is `microvm`. Every sandbox created before runtimes existed is a `microvm`.

This page is internal. It is not published on the docs site, because the `cell` runtime and Workers are granted org by org.

## List runtimes

The response lists every registered runtime. A runtime with `status: planned` is registered but cannot boot yet. Create refuses it with `501`.

A scoped [API key](api-keys.md) needs read on `sandboxes` to list runtimes. `sandboxes:read` is enough.

```ts
const { runtimes } = await client.request("GET", "/v1/runtimes");
```

```python
runtimes = client.request("GET", "/v1/runtimes")["runtimes"]
```

```bash
# no dedicated CLI command: use pt api
pt api /v1/runtimes
```

```curl
curl -sS "$PT_API_URL/v1/runtimes" -H "Authorization: Bearer $PT_TOKEN"
```

Each entry carries `key`, `label`, `status`, `description`, and `capabilities`. Read `capabilities` before you depend on a feature. A runtime that sets `exec: false` does not run commands.

## Select a runtime

Set `runtime` when you create a sandbox. Omit it for a `microvm`.

```ts
const sbx = await client.sandboxes.create({ template: "pt-celld", runtime: "cell", worker: "my-worker" });
```

```python
sbx = client.sandboxes.create(template="pt-celld", runtime="cell", worker="my-worker")
```

```bash
pt sandbox create -t pt-celld --runtime cell --worker my-worker
```

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-celld","runtime":"cell","worker":"my-worker"}'
```

The response carries `runtime`. An unknown runtime is a `400`. A runtime that is registered but disabled in this environment is a `501` with `code: runtime_not_enabled`. A cell runs the `pt-celld` template and needs a `worker` (`400 worker_required`).

## Filter by runtime

```ts
const { rows } = await client.sandboxes.list({ runtime: "cell" });
```

```python
rows = client.sandboxes.list(runtime="cell")["rows"]
```

```bash
pt sandbox list --runtime cell
```

```curl
curl -sS "$PT_API_URL/v1/sandboxes?paginated=true&runtime=cell" -H "Authorization: Bearer $PT_TOKEN"
```

An unknown runtime in the filter is a `400` that names the known runtimes. It is not an empty page.

## Understand the cell runtime

A `cell` is a V8 isolate with a private SQLite database. The database replicates to object storage as it runs. A stopped cell holds no memory. A request rebuilds it from object storage.

A cell does not run commands, open a terminal, or expose a filesystem. That covers `/exec`, `/run-code`, `/processes`, `/terminal`, `/files` and `/ssh-keys`: each answers `501 runtime_capability_unsupported` for a cell. A create that passes `ssh_keys` for a cell is a `400`.

A cell's log (`GET /v1/sandboxes/:id/logs`) is its Worker's console output. Reading it needs a full-access key, as `/v1/workers` does: a scoped key gets `403 insufficient_scope`. Read `capabilities` on `GET /v1/runtimes` for the current list.

A cell runs Platinum's own `pt-celld` runner. An organization's template of the same name is not used where the platform has one, and naming it by id is a `400 cell_runner_managed`.

The `cell` runtime is switched off by default and granted org by org: `limits.org_overrides[org].cell` (the **workers** toggle under Admin → orgs · flags) wins over `flags.cell_runtime_enabled`. Off for an org means no new cells, `/v1/workers` answers 404, `GET /v1/runtimes` and the template list leave it out, and its storage credentials stop working. Cells already running keep running, and nothing is deleted.

## Workers are folders

A cell reads one deployment from the root of its storage prefix. `POST /v1/sandboxes {"runtime": "cell", "worker": "<name>"}` roots the cell at `workers/<name>/` under the org prefix — its own `deploy/`, `cells/` and `fleet/`. `worker` is required for a cell (`worker_required`). A name is one plain path segment (`[a-z0-9-]`, 1–63 characters, not starting with `-`); `worker` on any other runtime is refused with `worker_requires_cell`. `GET /v1/sandboxes?worker=<name>` lists that Worker's cells, and every sandbox carries `worker`.

**A Worker is the isolation boundary, not the org.** celld treats a fleet's storage as the root of its authority (deployments, cell state, ownership leases, the peer-authentication secret), so a cell's storage credential reaches its own Worker's folder and nothing else: not the org root, and not another Worker in the same org. Its network peers are the cells of the same Worker. Two Workers of one org are as isolated from each other as two orgs.

celld's internal listener (port 8090, and 8091 for a second node) serves its peer protocol and an operator API that authenticates no one, so it is never exposed: `POST /v1/sandboxes/:id/expose` and an inline `expose` on create refuse it on a cell with `celld_internal_port`. Expose the Worker's port, 8080.

## Deploy a Worker

A Worker is a Cloudflare Workers project — its own `wrangler.jsonc`, unmodified — deployed with **stock `celld deploy`** (celld 0.6.2): Durable Objects, KV, R2, D1, Queues, Workflows, static assets, cron triggers, service bindings, Worker Loaders, Python and Wasm modules, `vars`.

```bash
pt worker deploy ./my-worker                    # runs celld deploy for you (celld + esbuild on PATH, or PT_CELLD)
```

`pt worker deploy` asks for a short-lived S3 credential for that one Worker's folder and hands it to celld in the environment:

```
POST /v1/workers/<name>/storage-credentials   { ttl_seconds? }
  → { access_key_id, secret_access_key, region, endpoint, bucket: "s3://<name>", expires_at }
```

so any celld tooling works against it — `celld deploy`, `celld r2 get|put|list|delete`, `celld cell list`, `celld cell gc --dry-run`:

```bash
eval "$(pt worker credentials my-worker --env)"
celld deploy ./my-worker --bucket s3://my-worker --endpoint "$ENDPOINT" --region platinum
```

A credential lives up to 12 hours and stops working before that when the API key or membership that minted it is revoked, when the org loses Workers, or when the Worker is deleted: `DELETE /v1/workers/<name>` revokes every credential minted for that Worker before the delete, on every control plane within 20 seconds, so none of them can write the folder back. A credential minted after the delete works on the new Worker of that name.

The endpoint (`/v1/worker-storage`) speaks S3 for `orgs/<org>/workers/<name>/` only: the folder a cell created with `worker: <name>` boots from. A deploy moves the Worker's pointer, and running cells adopt the new version **in place within 30 s** — requests in flight finish on the old one.

Object keys are relative to that Worker's folder, including keys with an
`orgs/` segment of their own. S3 listings, `DeleteObjects` and multipart results
and error responses preserve those caller-owned names, through this endpoint and
through the host's gateway a cell uses; they do not expose another organization's
or Worker's storage prefix. Provider keys outside the authenticated Worker's folder are
rejected rather than returned. An object's own metadata (`x-amz-meta-*`,
`Content-Disposition`, `Content-Type` and the other headers set on upload) comes
back as stored, `orgs/` included. Object lock, retention and legal-hold headers,
ACL and grant headers, and `x-amz-copy-source` are refused on both paths.

The bytes in a Worker's folder bill as Worker storage, at the volume rate:
deployed bundles and everything its cells keep there, and the parts of every
unfinished multipart upload in it. See [Billing](billing.md#worker-storage).
An unfinished upload is aborted seven days after it starts (R2's default
rule), and `DELETE /v1/workers/<name>` aborts every unfinished upload in the
folder with its objects (`aborted_uploads` in the reply).

**CPU per request.** A request to a Worker or a Durable Object gets 30 s of CPU, Cloudflare's default; time spent waiting on `fetch` or storage does not count. A request that uses it all ends with a `500` (`Worker exceeded CPU limit of 30000 ms`), and the cell's log records `cpu_limit_exceeded`. Set `"limits": { "cpu_ms": <1-300000> }` in `wrangler.jsonc` to change it; a `limits` key other than `cpu_ms` and `subrequests` is refused at deploy. Stock celld 0.6.3 refuses the `limits` key: deploy it through `pt worker deploy` without celld (the API upload carries it) or with Platinum's celld ([`kortix-ai/celld`](https://github.com/kortix-ai/celld) v0.6.3-pt.9 or later; v0.6.3-pt.10 for `subrequests`, pt.11 for the hop count on WebSockets). While a request computes, the requests queued behind it on the node's threads wait, and so do the Durable Objects that share its isolate, so a Worker that never needs 30 s does better with a lower `cpu_ms`. A cell keeps the most recent 64 MiB of its log.

**Subrequests and loops.** One request may make 10,000 subrequests (`fetch`, WebSocket and service binding calls), Cloudflare's default; the next one throws `Worker exceeded subrequest limit of 10000`. `"limits": { "subrequests": <1-10000000> }` changes it. A request that has passed through 32 Workers cannot make another: its `fetch`, WebSocket, service binding, Durable Object or Worker Loader call throws `Worker request loop`, and the cell's log records `request_loop`. The count travels in the standard `CDN-Loop` header (`celld` entries), so a Worker that fetches its own URL, or two that fetch each other, stops at 32 hops instead of running until something times out.

A Worker's values are `vars` in its wrangler config. A cell on a celld 0.5+ template refuses `CELLD_VAR_*` in `envVars` (`400 runtime_env_removed`): celld will not start with one, and a fleet runs one deployment, so there is no per-cell value. A value that differs per cell belongs in its own Worker (a folder per session, deployed with its `vars`), or in the request. A cell on a v0.3.0 template still takes `CELLD_VAR_*` until it is moved.

### Deploy without celld

```
POST /v1/workers/<name>/versions      multipart: bundle=<index.js>, manifest=<json>
  → { version, script_name, prefix }  version = first 16 hex of sha256(bundle)
POST /v1/workers/<name>/activate      { "version": "…" }
  → { cells: [...], restart_required: false }
GET  /v1/workers · GET /v1/workers/<name> · GET /v1/workers/<name>/versions
```

The Worker list and a Worker's version list include every object-storage page,
including organizations with more than 1,000 Worker folders and Workers with
more than 1,000 uploaded versions. Versions remain newest first (version ID
ascending when upload timestamps tie), with the active version marked even
when it is beyond the first storage page. A failed storage listing fails the
request rather than returning or caching a partial list.
Only a native `NoSuchKey` response means that a pointer or version index is
absent. Denied reads, transport failures and invalid stored JSON fail the
request instead of hiding a Worker, losing its active version or treating an
unreadable immutable manifest as a new upload.

It carries one built module and the bindings the manifest can express — Durable Objects, services and string `vars` (`manifestFromWrangler`, pinned against manifests celld 0.6.2 wrote). A config that declares anything else (`kv_namespaces`, `r2_buckets`, `queues`, `workflows`, `d1_databases`, `assets`, `triggers`, `worker_loaders`, `containers`, `define`, `rules`) is refused by name rather than deployed without it; use celld.

## Use the `pt worker` CLI

```
pt worker deploy [dir] [--name <worker>] [--dry-run]
pt worker credentials <name> [--ttl <seconds>] [--env]
pt worker list · pt worker get <name> · pt worker activate <name> <version> · pt worker rm <name>
```

`deploy` runs stock `celld deploy` on `dir` (its `wrangler.json[c]`, unmodified) against the Worker's storage endpoint, with a short-lived credential for that one Worker in celld's environment — every binding celld supports deploys as it would to a self-hosted fleet, and running cells adopt the version within 30 s. It needs `celld` (0.6.2) and `esbuild` on `PATH`, or `PT_CELLD`. Without celld it uploads one built module through the API (`--bundle`, `--no-activate`), which carries Durable Objects, services and string vars only, and refuses a config declaring anything else by name.

`credentials --env` prints `export AWS_…` lines and the celld flags, for `celld r2 …`, `celld cell list` and friends.

## Use the TypeScript SDK

```ts
const cred = await client.workers.storageCredentials('pi-agent');   // for stock `celld deploy` / `celld r2`
await client.workers.deploy('pi-agent', { wrangler: parseJsonc(readFileSync('wrangler.jsonc', 'utf8')), bundle: readFileSync('dist/worker.js') });
const { workers } = await client.workers.list();            // name, script_name, version, cells
await client.workers.activate('pi-agent', version);         // { cells, restart_required: false } — cells adopt it within 30 s
```

`storageCredentials(name)` is a short-lived S3 credential for one Worker's folder: run `celld deploy --bucket <bucket> --endpoint <endpoint> --region <region>` with it to deploy everything celld supports. `deploy` is the one-module upload: `manifestFromWrangler(config)` builds celld's manifest for Durable Objects, services and string vars (pinned against manifests celld 0.6.2 wrote) and throws on anything only `celld deploy` can carry.

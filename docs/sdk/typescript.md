---
icon: Braces
title: TypeScript SDK
description: Install, client reference, and typed errors for @platinum-dev/sdk.
---

```bash
npm install @platinum-dev/sdk
```

ESM-first; CJS `require()` works via a bundled `dist/index.cjs`. Node ≥ 18 or Bun. Server-side only — never ship an API key to a browser. New here? Start with the [quickstart](../quickstart.md); this page is the reference.

## Client

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({
  url: "https://api.platinum.dev",
  token: process.env.PT_TOKEN,
});
```

| Option | Env fallback | Default | Meaning |
|---|---|---|---|
| `token` | `PT_TOKEN` | — (required) | API key (`pt_live_…`). Missing → `PlatinumError` code `missing_token` |
| `url` / `apiUrl` | `PT_API_URL` | `http://127.0.0.1:3000` | Control-plane URL |
| `timeoutMs` | — | `60000` | Per-request timeout; long calls (create-wait, `files.watch`) override per call |
| `fetch` | — | global fetch | Transport override (tests) |

The SDK **never auto-retries** — a 429 or a failed create surfaces immediately, never silently retried.

> **Warning:** with no `url` and no `PT_API_URL`, the client silently targets `http://127.0.0.1:3000`. Set the URL explicitly outside local dev.

## Examples

Create → exec — `waitForRunning: true` makes the server hold the POST until `state=running`, so no client polling:

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", env: { GREETING: "hi" } },
  { waitForRunning: true },
);

const r = await sbx.exec(["uname", "-a"]);
console.log(r.exit_code, r.stdout);
r.check();

await sbx.runCode("print(2+2)", { lang: "python" });
await sbx.delete();
```

Files — read/write anywhere in the guest, watch for changes:

```ts
await sbx.files.write("/app/config.json", JSON.stringify({ debug: true }));
const buf = await sbx.files.read("/app/config.json");
console.log(new TextDecoder().decode(buf));

for await (const ev of sbx.files.watch("/app", { maxSeconds: 60 })) {
  if (ev.event === "change") console.log(ev.data.type, ev.data.path);
}
```

Expose a port — inline at create (URL in the same round-trip) or later:

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", expose: [{ port: 8080, public: true }] },
  { waitForRunning: true },
);
console.log(sbx.exposedUrl(8080));

const { url, token } = await sbx.expose(3000, { ttlSeconds: 3600 });
await sbx.unexpose(3000);
```

## Client reference

### `client.sandboxes`

| Method | Description |
|---|---|
| `create(spec, { waitForRunning?, waitTimeoutMs? })` | Create → `Sandbox` handle. `spec.template` (name/id) or `spec.image` (inline [builder](../declarative-builder.md)); inline `expose` (max 8); default wait 60 s — raise `waitTimeoutMs` for first-time inline builds |
| `get(id)` | Full `SandboxState` row |
| `connect(id)` | Hydrated `Sandbox` handle for an existing sandbox (404 → `NotFoundError`) |
| `list({ limit?, offset?, state? })` | Paginated `{ rows, total, has_more }` (server caps `limit` at 200) |
| `iterate({ state?, pageSize? })` | Async generator over all pages: `for await (const s of client.sandboxes.iterate())` |
| `rename(id, name)` | Set/clear display label (`null` clears); name clash → `ConflictError` |
| `delete(id)` | Destroy the sandbox |

#### sandboxes.create

`sandboxes.create(spec, opts?)`. `spec.template` (a name or `tpl_…`) **or** `spec.image` (an inline [builder](../declarative-builder.md)) — mutually exclusive. `opts` is `{ waitForRunning?, waitTimeoutMs? }`: hold the POST until `state=running` (default wait 60 s; raise `waitTimeoutMs` for first-time inline builds, which the server holds up to 300 s).

| Field | Type | Default | Notes |
|---|---|---|---|
| `template` | string | `pt-base` | Template name or `tpl_…`; mutually exclusive with `image` (both → `400`) |
| `image` | `Template` \| image spec | — | Inline build instead of `template` — [declarative builder](../declarative-builder.md) |
| `name` | string | — | ≤ 63 chars, `^[A-Za-z0-9][A-Za-z0-9 ._-]*$`, unique per org among active sandboxes |
| `type` | `persistent` \| `ephemeral` | `persistent` | Picks the auto-lifecycle defaults |
| `cpu` | int 1–16 | template default, else 1 | Template minimum enforced (`400`) |
| `ram_mb` | int 128–32768 | template default, else 512 | camelCase `ramMb` also accepted |
| `disk_gb` | int 1–100 | template default, else 2 | Grow-only after create; `diskGb` alias |
| `gpus` | int 0–8 | 0 | Needs the org GPU flag (`403 gpu_not_enabled`) |
| `region` | string | template's, else any | Unknown → `400` with `valid_regions` — [regions](../regions.md) |
| `env` | `Record<string, string>` | `{}` | Exported into the guest at boot; `envVars` is an alias (both merge, `envVars` wins) |
| `language` | `python` \| `bash` \| `node` \| `sh` | `python` | Default for `runCode` — [exec](../exec.md) |
| `auto_stop_minutes` | int 0–43200 | by `type` | 0 = never |
| `auto_archive_days` | int 0–365 | 7 | Clamped to the org retention max (≤ 30) |
| `auto_delete_days` | int 0–365 | by `type` | 0 = never |
| `ssh_keys` | string[] | `[]` | OpenSSH public keys → `/root/.ssh/authorized_keys` |
| `volume_ids` | string[] | `[]` | Must be `available` and on one host — [volumes](../volumes.md) |
| `metadata` | object | `{}` | ≤ 16 KiB serialized; reserved keys `pool`, `maintenance`, `vmDisk` stripped |
| `expose` | `[{ port, public?, ttl_seconds? }]` | — | Max 8; applied on a waited create that reaches `running` — [networking](../networking.md) |

Raw-HTTP-only body fields (`runtime`, `skipWarmPool`, `templateID`, `wait`) are documented in the [API reference](/docs/api).

### `client.templates` and the `Template` builder

| Method | Description |
|---|---|
| `templates.list()` | All templates visible to your org |
| `templates.get(id)` | One template incl. state/build fields |
| `templates.delete(id)` | Refuses (409) while building or in use by a live sandbox |
| `Template.fromImage(ref)` | Builder from any image ref; shortcuts: `fromPythonImage` / `fromNodeImage` / `fromBunImage` / `fromUbuntuImage` / `fromDebianImage` / `fromAlpineImage` |
| `.env() .workdir() .user() .runCmd() .pipInstall() .npmInstall() .aptInstall() .copy() .entrypoint() .readyCmd()` | Chainable build steps (`copy` inlines local files < 256 KiB) |
| `.build(client, { name, version?, wait_ms?, … })` | `POST /v1/templates/from-spec`, polls until ready; `wait_ms: 0` = fire-and-forget; expired wait throws `PlatinumTimeoutError` (build continues server-side) |
| `.toImageSpec()` | Inline-image shape for `sandboxes.create({ image })` — identical specs dedupe to one cached template |

Full builder guide: [declarative builder](../declarative-builder.md).

### `client.volumes`

Feature-gated server-side — routes 404 when the deployment has volumes disabled. Host-local, single-attach. See [volumes](../volumes.md).

| Method | Description |
|---|---|
| `create({ size_gb?, mount_path?, sandbox_id?, host_id? })` | Allocate; pass `sandbox_id` to pin to its host and auto-attach |
| `list({ includeDeleted? })` / `get(id)` / `delete(id)` | Manage volumes |
| `attach(id, sandboxId, { mountPath? })` | Hot-attach to a running sandbox on the same host |
| `detach(id)` | Detach |

### `client.webhooks`

Lifecycle events POSTed to your endpoint, HMAC-signed (`x-pt-signature`). See [webhooks](../webhooks.md).

| Method | Description |
|---|---|
| `create({ url, secret?, events? })` | Subscribe; `events` defaults to `['*']`; generated secret returned **once** |
| `list()` / `update(id, patch)` / `delete(id)` | `update` toggles `enabled`, changes `url`/`events` |
| `test(id)` | Synthetic `ping` through the real delivery path |
| `deliveries(id, { status?, limit?, offset? })` | Delivery log `{ rows, total, has_more }` |
| `retryDelivery(id, deliveryId)` | Retry a failed/dead-lettered delivery with a fresh attempt budget |

### Misc

| Method | Description |
|---|---|
| `client.regions.list()` | Regions with at least one ready host — see [regions](../regions.md) |
| `client.me()` | Identity + role of the current bearer |
| `client.health.check()` | `{ status, ts }` |
| `client.request(method, path, body?, opts?)` | Low-level escape hatch for any [API endpoint](/docs/api) — typed errors and timeouts apply |

## Sandbox handle reference

### Lifecycle

| Method | Description |
|---|---|
| `refresh()` | Re-fetch `SandboxState`; updates `hostId`/`name` on the handle |
| `waitRunning({ timeoutMs?, intervalMs? })` | Poll until `running` (default 30 s / 250 ms) |
| `waitState(target, opts?)` | Poll until `target`; terminal state (`failed-*`, `deleted`) throws |
| `stop({ waitForStopped?, waitTimeoutMs? })` | Stop the VM, keep identity + disk; optional server-side wait |
| `start({ waitForRunning?, waitTimeoutMs? })` | Start a stopped/archived sandbox; same wait semantics |
| `pause()` / `resume()` | Pause/resume the VM |
| `resize({ cpu?, ram_mb?, disk_gb? })` | Resize a **stopped** sandbox, cold-boot at the new size; `disk_gb` only grows |
| `rename(name)` | Set/clear label (`null` clears); clash → 409 |
| `archive()` | Archive to reclaim host resources |
| `delete()` / `kill()` | Destroy (`kill` is an alias) |

### Snapshots & persistence

See [snapshots](../snapshots.md).

| Method | Description |
|---|---|
| `snapshot({ scrub_env?, clear_tmp?, clear_ssh_keys? })` | Point-in-time disk snapshot; scrub flags wipe secrets first; slow path returns `state:'in_progress'` |
| `listSnapshots()` / `deleteSnapshot(id)` | Manage this sandbox's snapshots |
| `restore({ snapshotId? })` | Roll **this** sandbox back (latest when omitted) |
| `clone({ snapshotId? })` | Boot a **new** sandbox from a snapshot; source keeps running |
| `fork()` | Snapshot + boot a running twin in one call |
| `backup()` / `restoreFromBackup()` | Off-host backup; restore 409s when no backup exists |

### Execution

See [exec](../exec.md). Results are `ExecResult` — `stdout` / `stderr` (always strings), `exit_code`, `.check()` throws on non-zero exit. Output is buffered, not streamed.

| Method | Description |
|---|---|
| `exec(cmd, { timeoutMs? })` | Argv array (direct execve) or string (wrapped in `sh -c`); default timeout 30 s |
| `sh(script, opts?)` | Sugar for `exec(['sh','-c', script])` |
| `runCode(code, { lang?, timeoutMs? })` | `python` \| `bash` \| `node` \| `sh`; defaults to the sandbox's create-time `language` |

### Files

See [filesystem](../filesystem.md).

| Method | Description |
|---|---|
| `files.read(path)` / `files.write(path, body)` | Read → `Uint8Array`; write string/bytes/Blob |
| `files.delete(path, { recurse? })` | Delete file or tree |
| `files.exists(path)` | `false` instead of throwing on 404 |
| `files.list(path)` / `files.stat(path)` / `files.mkdir(path)` | Directory entries / metadata / create dir |
| `files.find(path, pattern, { max? })` | Filename glob search → matched paths |
| `files.grep(path, pattern, { max? })` | Recursive content search → `file:line:content` strings |
| `files.replace(path, find, replace, { glob? })` | In-place regex find/replace across files |
| `files.watch(path, { intervalMs?, maxSeconds? })` | Async iterator of `ready` / `change` / `heartbeat` events; ends after `maxSeconds` (default 300) |

> **Warning:** keep `files.write` bodies under 16 MiB — larger writes fail through the vsock path. For bulk data, attach a [volume](../volumes.md) or fetch inside the guest with `exec`.

### Networking

See [networking](../networking.md).

| Method | Description |
|---|---|
| `expose(port, { public?, ttlSeconds? })` | Publish through the edge proxy; private HMAC-token URL by default, `public: true` skips the token |
| `unexpose(port)` | Tear down the exposure |
| `exposedUrl(port)` | URL from the create-time inline `expose`, or `null` |
| `revokeExposeToken(token, reason?)` | Kill one leaked preview token; the port stays up |
| `setEgressPolicy({ mode, cidrs })` | Outbound policy — `mode` names the list's role: `'allow'` = listed CIDRs blocked (deny-list), `'deny'` = listed CIDRs allowed (allow-list) |
| `addSshKeys(keys)` | Replace `/root/.ssh/authorized_keys` |

### Observability

| Method | Description |
|---|---|
| `metrics()` | Allocated resources + live cpu/mem/disk (live values `null` until the first heartbeat sample) |
| `usage({ sinceMs? })` | Cumulative billed usage + live utilisation |

## Errors

Everything the SDK throws extends `PlatinumError` (`.status`, `.body`, `.code` — the API's machine-readable code, also folded into the message).

| Class | Status | Thrown when |
|---|---|---|
| `ValidationError` | 400 / 422 | Request body/params failed validation; `.body` carries structured detail |
| `AuthenticationError` | 401 | Missing/invalid/revoked API key |
| `ForbiddenError` | 403 | Authenticated but not allowed (scope or role) |
| `NotFoundError` | 404 | Resource does not exist or was deleted |
| `ConflictError` | 409 | Valid request, wrong state — branch on `.code` (e.g. `sandbox_not_running`, name taken) |
| `RateLimitError` | 429 | Rate limited; `.retryAfterSeconds` when the server sent it — back off yourself, the SDK never retries |
| `ServerError` | 5xx | API/data-plane failure; the request may or may not have taken effect |
| `PlatinumTimeoutError` | 0 | Client-side timer or a wait helper (`waitRunning`, `Template.build`) hit its deadline |
| `PlatinumConnectionError` | 0 | DNS/refused/TLS/socket failure; `.cause` carries the runtime error |

```ts
import { NotFoundError, ConflictError, RateLimitError } from "@platinum-dev/sdk";

try { await sbx.exec("true"); }
catch (e) {
  if (e instanceof NotFoundError)  { /* sandbox gone */ }
  if (e instanceof ConflictError)  { /* e.code === 'sandbox_not_running' */ }
  if (e instanceof RateLimitError) { /* back off e.retryAfterSeconds */ }
}
```

## Generated API types

Exact request/response shapes off the OpenAPI spec, for anything `client.request()` touches:

```ts
import type { Schemas, ApiPaths, ApiOperations } from "@platinum-dev/sdk";

type State = Schemas["schemas"]["SandboxState"];
```

Not wrapped by the SDK: the interactive [terminal](../terminal.md) WebSocket, [API-key management](../api-keys.md), [audit-log](../audit.md) queries, and [billing](../billing.md) — use `client.request()` or the REST [API reference](/docs/api). Python equivalent of every method: [Python SDK](python.md).

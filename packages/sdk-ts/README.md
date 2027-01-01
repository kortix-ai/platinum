# @platinum-dev/sdk

Typed TypeScript client for [Platinum](https://www.platinum.dev) —
hardware-isolated sandbox microVMs (one Cloud Hypervisor VM per sandbox, sub-second
boots via a warm pool). Docs: [platinum.dev/docs/sdk/typescript](https://www.platinum.dev/docs/sdk/typescript).

```sh
npm install @platinum-dev/sdk     # or: bun add @platinum-dev/sdk
```

ESM-first; CJS `require()` is supported via a bundled `dist/index.cjs`. Node ≥ 18 or Bun.
Server-side runtimes only — never ship an API key to a browser.

## Quickstart

```ts
import { Platinum } from '@platinum-dev/sdk';

const dn = new Platinum({
  token: process.env.PT_TOKEN,           // API key (pt_live_…) — mint in the dashboard
});

// Pick a template that exists on YOUR deployment first:
console.log(await dn.templates.list());

// Create → running in one round-trip (server holds the POST until ready).
const sbx = await dn.sandboxes.create(
  { template: 'pt-base', env: { GREETING: 'hi' } },   // template names + cpu/ram minimums vary per deployment
  { waitForRunning: true },
);

const r = await sbx.exec('uname -a');   // argv array or plain string
console.log(r.exit_code, r.stdout);
r.check();                              // throws on non-zero exit

await sbx.delete();
```

Expose a port in the same call (no second round-trip):

```ts
const sbx = await dn.sandboxes.create(
  { template: 'pt-base', expose: [{ port: 8080, public: true }] },
  { waitForRunning: true },
);
console.log(sbx.exposedUrl(8080));   // reachable preview URL
```

Build a custom image inline (cache-hit on repeat, built on first use):

```ts
import { Template, Platinum } from '@platinum-dev/sdk';

const image = Template.fromPythonImage('3.12-slim').pipInstall(['fastapi', 'uvicorn']).workdir('/app');
const sbx = await dn.sandboxes.create({ image }, { waitForRunning: true, waitTimeoutMs: 600_000 });
```

## Configuration

| Option / env | Default | Meaning |
|---|---|---|
| `token` / `PT_TOKEN` | — (required) | API key `pt_live_…`, org-scoped bearer token |
| `url` / `PT_API_URL` | `https://api.platinum.dev` | Control-plane URL (`PLATINUM_API_URL` also works) |
| `timeoutMs` | `60000` | Per-request timeout (file transfer calls override per call) |
| `fetch` | global fetch | Transport override (mocked tests) |
| `regionalRouting` / `PLATINUM_REGIONAL_ROUTING` | on for `https://api.platinum.dev`, off for any other URL | Send calls about a sandbox or browser to its region's API host; `false` or `PLATINUM_REGIONAL_ROUTING=0` turns it off |
| `PLATINUM_REGIONAL_CREATES` | on wherever regional routing is | `0` keeps creates that name no region on the default URL (see below) |
| `PLATINUM_HTTP_POOL` | on in Node.js 20.16+ / 22.3+ without a `fetch` option | One connection pool per process whose new connections share one DNS lookup per host (kept 30 s), and a call made as another call's answer arrives reuses that answer's connection. Only while Node's fetch uses undici's default dispatcher (a proxy, interceptors or any dispatcher you install are left alone); `0` turns it off |

### Regional routing

`api.platinum.dev` is served from eu-west and forwards every call about a resource in another region to that
region's control plane. With the default URL, the client skips that hop:

- a create that names a region with its own API host (`region: 'us-east'` → `https://us-east.api.platinum.dev`)
  is sent there;
- every later call about that sandbox or browser (`get`, `exec`, files, processes, `cdpUrl`, `liveUrl`, `delete`, …),
  by handle or by bare id, from any client in the process, goes to the host its row names (`api_url`, else its
  `region`'s host from `GET /v1/regions`);
- a create that names no region goes to the default URL until one such create has shown where they land (its
  answer's `region`: a browser lands in its organization's default browser region, a sandbox in its template's).
  Later ones, from any client in the process with the same token, go to that region's host with the region named,
  which is where the default URL would have forwarded them. Each answer is the same; the Atlantic round trip is gone.
  Before the first such create (a browser, or a sandbox naming no template or `pt-base`), the client reads
  `GET /v1/me` once per token, however many creates are waiting: its `create_region` and `browser_create_region`
  say where they land, so a first burst already goes to that region's host. It asks every host of the region map at
  once (the default URL and each regional host, e.g. `https://us-east.api.platinum.dev`; no other host), and the
  first answer that names one releases the creates, so a caller far from the default URL does not wait for it; the
  default URL's answer, when it comes, steers the creates after it. The creates wait for it at
  most 2 s (and at most their own timeout, which the wait does not use up); failed, late or older answers without
  the fields leave them as described above.
  What was learned steers for 10 minutes (1 minute for a token that is not a `pt_live_` key, whose organization can
  change); then `GET /v1/me` is read again, and without an answer one create asks the default URL again. A sandbox
  create from an `image` object (and no template) follows `image_create_region`, which the API names only while it
  moves such creates to the organization's default-template region, and otherwise learns from an image create's
  answer as above. Sandbox creates with volumes, a pool, a runner, GPUs, a parent or an `Idempotency-Key` always go as
  written. A learned create the regional host refuses for its
  region (`region_not_enabled`, unknown region, template not there) or cannot be connected to is sent, as written, to
  the default URL once; so is one refused before anything was made (a 503 `capacity`, `spawn_busy`,
  `creation_disabled`, `overloaded`… or a 5xx marked retryable), unless `retries: 0`. Any other 5xx stands, with no
  retry anywhere: the create may have been made.
  `PLATINUM_REGIONAL_CREATES=0` turns this part off alone;
- lists, templates, keys, billing, profiles and webhooks stay on the default URL.

A call the regional host cannot serve is sent to the default URL once, within the call's timeout: a connection that
never opened (any call), a dropped connection or an edge's 5xx on a `GET`/`HEAD`/`DELETE`, or a 404 for the sandbox
or browser itself. A host whose connection failed is skipped for 5 minutes. A control plane's own 5xx, a 5xx on a
create or an exec, and a timeout stand. Only hosts named by `GET /v1/regions` (under the default host, on its default
port) are ever used, by handles too. A client given another `apiUrl` never leaves it unless it sets `regionalRouting: true`.

## Errors

Everything the SDK throws extends `PlatinumError` (`.status`, `.body`, `.code` — the
API's machine-readable error code, also folded into the message):

```ts
import { NotFoundError, ConflictError, RateLimitError } from '@platinum-dev/sdk';

try { await sbx.exec('true'); }
catch (e) {
  if (e instanceof NotFoundError)  { /* sandbox gone */ }
  if (e instanceof ConflictError)  { /* e.g. e.code === 'sandbox_not_running' */ }
  if (e instanceof RateLimitError) { /* still limited after the client's retries: back off e.retryAfterSeconds */ }
}
```

Subclasses: `ValidationError` (400) · `AuthenticationError` (401) · `ForbiddenError` (403)
· `NotFoundError` (404) · `ConflictError` (409) · `RateLimitError` (429) · `ServerError`
(5xx) · `PlatinumTimeoutError` / `PlatinumConnectionError` (client-side, `status === 0`).
**Retries:** a request the server refused before doing any work (429, 503, or an answer marked retryable) is retried up to `retries` times (default 3, `0` disables) with exponential backoff, within the request's timeout. 502/504 and dropped connections are retried only for GET, HEAD, OPTIONS and DELETE; a streamed body is sent once.

## Surface

| Area | Methods |
|---|---|
| Sandboxes | `create` (inline image, inline expose, server-side wait) · `get` · `connect` · `list` · `iterate` (auto-pagination) · `delete` · `rename` |
| Lifecycle | `stop`/`start` (optional server-side wait) · `pause`/`resume` · `kill` · `resize` · `fork` · `clone` · `snapshot` · `listSnapshots` · `deleteSnapshot` · `restore` · `restoreFromBackup` · `archive` · `backup` · `waitRunning` · `waitState` · `refresh` |
| Execution | `exec(argv \| string)` · `sh(script)` · `runCode(code, {lang})` — defaults to the sandbox's create-time `language` |
| Processes | `process.start({cmd, cwd, env, pty, timeoutMs})` · `process.list()` · `process.get(handle)` (reconnect) — then per handle: `logs({stdoutOffset})` · `stream()` (async iterator, resumes on drop) · `stdin` / `closeStdin` · `signal` · `kill` · `resize` · `wait` · `info` |
| Files (vsock) | `files.read/write/delete/list/stat/mkdir/exists` · `find` (glob) · `grep` (content) · `replace` (bulk sed) · `watch` (async iterator of change events) |
| Networking | `expose(port, {public, ttlSeconds})` · `unexpose` · `exposedUrl` · `revokeExposeToken` · `setEgressPolicy` · `addSshKeys` |
| Observability | `metrics()` (live cpu/mem/disk) · `usage()` (billed usage) · `events({limit, before})` (failed starts, retries, disk pressure) |
| Browsers | `browsers.create/list/get/pause/resume/delete` · `cdpUrl(id, {ttlSeconds, rotate})` — connect Playwright or Puppeteer to the `cdp_url` (a credential) |
| Runners | `runners.create({ size, image?, caches?, ttl_seconds? })` (returns a sandbox handle) · `finish(id, { success })` · `delete` · `caches.list/delete` |
| Auth | `auth.oidcExchange(jwt)` · `Platinum.fromOidc(jwt)` — a short-lived key from a CI job's OIDC token |
| Volumes | `volumes.create/get/list/open/delete` · per volume: `fork` · `tag`/`tags`/`untag` · `history` · `restore` · `diff` · `share` · `rename` |
| Secrets | `secrets.create/list/get/update/rotate/delete/bind` — the egress proxy spends them for a sandbox; the sandbox never sees the value |
| Platform | `templates.list/get/delete` · `Template` builder · `webhooks.*` (create/list/update/delete/test/deliveries/retryDelivery) · `regions.list` · `me()` · `health.check` |

Watch for file changes:

```ts
for await (const ev of sbx.files.watch('/workspace', { maxSeconds: 60 })) {
  if (ev.event === 'change') console.log(ev.data.type, ev.data.path);
}
```

Run something that outlives the call, and tail it:

```ts
const p = await sbx.process.start({ cmd: ['npm', 'run', 'dev'], cwd: '/app' });

for await (const ev of p.stream()) {
  if (ev.type === 'stdout')    process.stdout.write(ev.text);
  if (ev.type === 'gap')       console.warn(`… ${ev.dropped} bytes dropped …`);   // a hole, not a statistic
  if (ev.type === 'reconnect') console.warn(`… resuming at ${ev.stdout_offset} …`);
  if (ev.type === 'exit')      console.log('exit', ev.exit_code);
}
```

Unlike `exec()`, nothing is killed when the request returns. Output is read by
**absolute byte offset**, so `stream()` resumes a dropped connection exactly where it
stopped, and `sbx.process.get(handle)` reconnects to a process started by a previous
run of your program. Reads are byte-exact (`ev.data` / `logs().stdout` are `Uint8Array`;
`ev.text` / `logs().stdout_text` are the lossy printable view). A sandbox whose in-VM
agent predates this feature answers 409 — `isManagedProcessesUnsupported(err)` tells you
to rebuild the template or fall back to `exec()`.

Guide: [Managed processes](https://www.platinum.dev/docs/processes).

Not wrapped yet: interactive terminal (WebSocket), cross-host `migrate` (admin-only),
API-key management, audit-log queries, billing.

## Limits worth knowing (honest edition)

- **One `files.write` body is at most 128 MiB less 4 KiB** (134,213,632 bytes). A larger
  body is refused whole with `413 payload_too_large`, and its `max_bytes` field holds the
  limit; nothing is written. Split anything bigger into parts under the limit, then
  concatenate them in-guest with `exec` (`cat part.* > out`).
- **`exec`/`runCode` are buffered**, not streaming: output arrives after the command
  exits. Default timeout 30 s — pass `timeoutMs` for longer runs. `runCode` source is
  capped at 1 MiB.
- **Template names and minimums are per-deployment.** `pt-base` (Debian with Python 3.12, pip, bash
  and apt-get; no git, node, curl, wget or nc until you `apt-get install` them) exists on default installs; hosted
  deployments may only offer other templates with higher cpu/ram minimums. Call
  `templates.list()` first; a below-minimum create fails with a clear 400.
- **Background processes are reaped when their `exec` call returns.** Use
  `sbx.process.start()` for anything that must outlive the call — it keeps the output
  and the exit code, which daemonizing does not. The `exec` workaround still works
  (`setsid sh -c '<server loop>' >/dev/null 2>&1 < /dev/null &`) and is the only
  option against a guest whose agent predates managed processes.
- **Managed processes do not survive a stop/start.** Handles are unique per agent boot,
  so a handle from before a stop, a cold boot or a snapshot restore reads as
  `process_not_found`. They DO survive pause/resume: the registry lives in guest memory,
  which is what the memory snapshot captures.

## Testing

`bun test` runs unit tests with injected fetch and local loopback HTTP/SSE fixtures;
it needs no external service or credentials. `test/process-transport.test.ts` checks
LF, CRLF, CR and split-CRLF framing against byte-exact stdout/stderr and terminal
exit/error oracles, with bounded connections and teardown. This is SDK transport
proof, not guest execution or native-runtime/fleet qualification. The live e2e is
opt-in: `PT_E2E=1 PT_API_URL=… PT_TOKEN=… bun test test/sdk.test.ts`.

## Examples

Every operation has runnable code in the guides: [Quickstart](https://www.platinum.dev/docs/quickstart)
(create → exec → delete), [Expose a port](https://www.platinum.dev/docs/networking#expose-a-port-after-create),
[Managed processes](https://www.platinum.dev/docs/processes).

## License

MIT

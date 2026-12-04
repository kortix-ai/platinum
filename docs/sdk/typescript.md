---
icon: FileTs
title: TypeScript SDK
description: TypeScript client for the Platinum API. Create sandboxes, run commands, manage files, and build templates.
---

`@platinum-dev/sdk` is the TypeScript client for the Platinum API. This page is the full client reference. For a first walkthrough, read the [quickstart](../quickstart.md).

## Install

```bash
npm install @platinum-dev/sdk
```

Requires Node 18 or later, or Bun. Use it server-side.

## Create a client

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({
  url: "https://api.platinum.dev",
  token: process.env.PT_TOKEN,
});
```

`timeoutMs` sets the per-request deadline. The default is 60 seconds.

## Create a sandbox and run a command

`waitForRunning: true` holds the create call server-side until the sandbox is `running`. The client does not poll.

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

### Create options

Pass `template` or `image` ([declarative builder](../declarative-builder.md)), never both. A first inline build can outlast the default 60 second wait. Raise `waitTimeoutMs` for it.

```ts
const sbx = await client.sandboxes.create(
  {
    template: "pt-base",              // or image: <Template> for an inline build
    auto_stop_minutes: 15,           // lifecycle timers; 0 disables one
    auto_delete_days: 30,
    region: "eu-west",
    runtime: "microvm",              // see ../runtimes.md
    cpu: 2,
    ram_mb: 2048,
    disk_gb: 10,
    env: { OPENAI_API_KEY: "…" },
    expose: [{ port: 8080, public: true }],
  },
  { waitForRunning: true },
);
```

The spec also accepts lifecycle timers, `ssh_keys`, `gpus`, `metadata`, and `volumes`. `ttl_seconds` (60 to 86400) is a hard lifetime: the sandbox is deleted, not stopped, at `expires_at`. `update(id, { ttl_seconds })` sets a new one, counted from then. See [regions](../regions.md), [networking](../networking.md), and [volumes](#volumes).

| `client.sandboxes` | |
|---|---|
| `create(spec, opts?)` | Create, returns a `Sandbox` handle |
| `get(id)` | Full sandbox state |
| `connect(id)` | Hydrated handle for an existing sandbox |
| `list({ limit?, offset?, state?, runtime? })` | `{ rows, total, has_more }` |
| `iterate({ state?, pageSize? })` | Async generator over every page |
| `rename(id, name)` | Set or clear the label (`null` clears) |
| `delete(id)` | Destroy the sandbox |

## Run commands

```ts
const r = await sbx.exec(["uname", "-a"]);   // argv (execve) or a string (sh -c)
r.check();                                    // throws on non-zero exit
console.log(r.exit_code, r.stdout, r.stderr);

await sbx.sh("echo hi && ls /");
await sbx.runCode("print(2+2)", { lang: "python" });   // python | bash | node | sh
```

`exec` and `runCode` default to a 30 second timeout. Raise it with `{ timeoutMs }`. When `lang` is omitted, `runCode` uses the sandbox's create-time `language`. Output is buffered. See [exec](../exec.md).

## Run something that outlives the call

Use `sbx.process` for a server, build, watcher, or REPL that should keep running
after the starting request returns.

```ts
const p = await sbx.process.start({ cmd: ["npm", "run", "dev"], cwd: "/app" });

for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "stdout" && /ready/i.test(ev.text)) break;   // the server is up
}

await p.signal("SIGTERM");
```

`sbx.process.start()` returns a `ProcessHandle`. Use it to stream or read output,
send input, wait for completion, stop the program, or resize a PTY. Use
`sbx.process.get(handle)` to reconnect later and `sbx.process.list()` to see the
processes in a sandbox.

See [managed processes](../processes.md) for when to use this API and the
[API reference](/docs/api) for its complete contract.

## Work with files

One `write` body is at most 100 MiB through `api.platinum.dev` (the edge refuses a larger body with an HTML `413`); the API's own limit, 128 MiB less 4 KiB, gets `413 payload_too_large` with `max_bytes`. Either way nothing is written. For bulk data, fetch it inside the guest with `exec`, or use a [volume](#volumes).

```ts
await sbx.files.write("/app/config.json", JSON.stringify({ debug: true }));
const buf = await sbx.files.read("/app/config.json");   // Uint8Array
console.log(new TextDecoder().decode(buf));

for await (const ev of sbx.files.watch("/app", { maxSeconds: 60 })) {
  if (ev.event === "change") console.log(ev.data.type, ev.data.path);
}
```

| `sbx.files` | |
|---|---|
| `read(path)` / `write(path, body)` | Read to `Uint8Array`; write a string, bytes, or `Blob` |
| `delete(path, { recurse? })` | Remove a file or tree |
| `exists(path)` | Boolean, no throw on a missing path |
| `list(path)` / `stat(path)` / `mkdir(path)` | Entries / metadata / create a directory |
| `find(path, pattern, { max? })` | Filename glob search |
| `grep(path, pattern, { max? })` | Recursive content search, `file:line:content` strings |
| `replace(path, find, replace, { glob? })` | In-place regex find and replace |
| `watch(path, { intervalMs?, maxSeconds? })` | Async iterator of `ready` / `change` / `heartbeat` events (ends after `maxSeconds`, default 300) |

See [filesystem](../filesystem.md).

## Expose a port

Expose inline at create (URL in the same round-trip) or later:

```ts
const { url, token } = await sbx.expose(3000, { ttlSeconds: 3600 });  // private preview URL
await sbx.expose(8080, { public: true });                            // public, no token
console.log(sbx.exposedUrl(8080));
await sbx.unexpose(3000);
```

| `sbx` networking | |
|---|---|
| `expose(port, { public?, ttlSeconds? })` | Preview URL, private HMAC-token by default; `public: true` drops the token |
| `unexpose(port)` | Tear down an exposure |
| `exposedUrl(port)` | URL of an already-exposed port, or `null` |
| `revokeExposeToken(token, reason?)` | Revoke one leaked token; the port stays up |
| `setEgressPolicy({ mode, cidrs })` | Outbound policy. `allow` blocks the listed CIDRs (deny-list); `deny` allows only them (allow-list) |
| `addSshKeys(keys)` | Replace `/root/.ssh/authorized_keys` |

See [networking](../networking.md).

## Lifecycle and persistence

```ts
await sbx.stop({ waitForStopped: true });   // keeps disk and identity
await sbx.start({ waitForRunning: true });

const twin = await sbx.fork();              // snapshot + boot a running copy
await sbx.snapshot();
await sbx.restore();                        // roll back to the latest snapshot
```

| Lifecycle | |
|---|---|
| `refresh()` | Re-fetch sandbox state |
| `waitRunning(opts?)` / `waitState(target, opts?)` | Poll until `running`, or a target state (a failed/terminal state throws) |
| `stop(opts?)` / `start(opts?)` | Stop keeps disk and identity; start boots it again |
| `pause()` / `resume()` | Pause and resume |
| `resize({ cpu?, ram_mb?, disk_gb? })` | Resize a stopped sandbox and cold-boot it, or grow a running sandbox's `disk_gb` in place (`disk_gb` grows only) |
| `rename(name)` / `archive()` | Relabel, or archive to free resources |
| `delete()` / `kill()` | Destroy (`kill` is an alias) |
| `metrics()` / `usage({ sinceMs? })` | Live cpu/mem/disk, and billed usage |
| `events({ limit?, before? })` | What happened to this sandbox, newest first: `{ events: [{ id, time, type, severity, message, detail }], next_cursor }`. Pass `next_cursor` as `before` for older events |

| Snapshots | |
|---|---|
| `snapshot({ scrub_env?, clear_tmp?, clear_ssh_keys? })` | Point-in-time disk snapshot (scrub flags wipe secrets first) |
| `listSnapshots()` / `deleteSnapshot(id)` | Manage this sandbox's snapshots |
| `restore({ snapshotId? })` | Roll this sandbox back (latest when omitted) |
| `clone({ snapshotId? })` | Boot a new sandbox from a snapshot; the source keeps running |
| `fork()` | Snapshot and boot a running copy in one call |
| `backup()` / `restoreFromBackup()` | Durable off-host backup and restore |

See [snapshots](../snapshots.md).

## Volumes

`client.volumes` manages persistent, versioned disks. Mount them at create with `volumes`, or on a running sandbox with `sbx.volumes`. `vol.files` works without a sandbox. See [volumes](../volumes.md).

```ts
const vol = await client.volumes.open("data");                  // get or create
await vol.files.write("/config.json", JSON.stringify({ debug: true }));

const sbx = await client.sandboxes.create(
  { template: "pt-base", volumes: { "/data": vol, "/models": (await client.volumes.get("models")).readOnly() } },
  { waitForRunning: true },
);
await sbx.exec("echo done > /data/result.txt");
const r = await sbx.volumes.get("/data").commit();              // durable on return
console.log(r.commit_id, r.overwritten);
```

| `client.volumes` | |
|---|---|
| `open(name)` / `create(name)` | Get or create; create only (`VolumeExistsError` when taken) |
| `create(name, { source })` / `testSource(source)` | Start from a bucket ([Connect your own bucket](../volumes.md#connect-your-own-bucket)); test a bucket's keys first |
| `get(nameOrId)` | A `Volume` handle |
| `list({ limit?, before?, includeTemporary? })` | Await for one page `{ volumes, nextCursor }`, or `for await` every volume |
| `rename(oldName, newName)` / `delete(nameOrId, { missingOk? })` | Rename, or delete (refused while mounted) |
| `temp()` | A temporary volume, deleted by `close()` or `await using` |
| `limits()` | This organization's volume limits and usage |

| `Volume` | |
|---|---|
| `files.list(path?, { recursive?, at?, limit? })` / `files.stat(path, { at? })` | Entries / metadata, at head or a commit or tag |
| `files.read(path, opts?)` / `files.readBytes(path, opts?)` / `files.readText(path, opts?)` | A stream, bytes, or text; `opts` takes `at` and `range: { offset, length? }` |
| `files.write(path, data, { overwrite?, mode? })` | Write one file as one commit (`overwrite` defaults to `true`) |
| `files.upload((up) => { up.dir(src, dst); up.file(src, dst); up.mkdir(dst) }, { overwrite? })` | Upload many files; data the volume already holds is not sent |
| `files.copy(src, dst, { recursive?, overwrite? })` / `files.move(src, dst, { overwrite? })` / `files.remove(path, { recursive? })` | Change files, one commit each |
| `history({ limit?, before? })` / `getCommit(ref)` | Commits, newest first; one commit by id, tag, or `head` |
| `tag(name, commit?)` / `untag(name)` / `tags()` | Pin a commit by name |
| `restore(ref)` / `fork(name, { at? })` | Make a version current again; start a new volume from one |
| `subdir(path)` / `readOnly()` / `optional()` | Mount specs for `volumes` and `attach`; `optional()` sends `required: false` ([Optional mounts](../volumes.md#optional-mounts)) |
| `mounts()` / `refresh()` / `rename(name)` / `delete()` | Live mounts, re-read, rename, delete |
| `health({ probe? })` | Why the volume is stuck: `status`, `reason`, `reasons` |
| `source()` / `connectSource(source)` / `testSource()` / `syncSource(direction?)` / `sourceRuns()` / `disconnectSource()` | The connected bucket: show, connect, test, sync (`import` or `export`), runs, disconnect |

| `sbx.volumes` | |
|---|---|
| `attach(path, volume)` / `detach(path, { commit? })` / `list()` | Mount on a running sandbox, unmount (commits first), list mounts |
| `get(path).commit()` | Commit now, durable on return (`ReadOnlyMountError` on a read-only mount) |
| `get(path).pull()` | Commit, then switch to the latest version (`VolumeBusyError` with `holders` while files are open) |
| `get(path).info()` | Mount state and uncommitted bytes |

## Browsers

`client.browsers` manages headless Chromium browsers with persistent profiles. `create` and `resume` wait until CDP is ready, so they allow up to 260 seconds, or the client timeout if that is longer. Return values keep the wire's snake_case fields. See [browsers](../browsers.md).

```ts
const browser = await client.browsers.create({ name: "checkout-bot", idempotencyKey: "checkout-bot-1" });
const pw = await chromium.connectOverCDP(browser.cdp_url);
```

| `client.browsers` | |
|---|---|
| `create({ name?, idle_timeout_minutes?, region?, profile_id?, fingerprint?, metadata?, idempotencyKey? })` | Create a browser, signed in from a saved profile when `profile_id` is given, presenting the [fingerprint](../browsers.md#fingerprint) drawn from it; returns it with `cdp_url` and `cdp_url_expires_at` |
| `list({ limit?, offset?, metadata? })` / `get(id)` | One page `{ rows, total, has_more }` / one browser; neither returns a CDP URL. `metadata` keeps the browsers [tagged](../browsers.md#tag-browsers-and-profiles) with every pair |
| `pause(id)` / `resume(id)` | Pause (closes every CDP connection) / resume with a fresh `cdp_url` |
| `cdpUrl(id, { ttlSeconds?, rotate? })` | Mint `{ cdp_url, expires_at }`; `rotate` invalidates every earlier URL |
| `delete(id)` | Delete the browser and its profile permanently |
| `saveProfile(id, profileId)` | Overwrite a saved profile with this running browser's cookies and localStorage |
| `profiles.create(name, { exportable?, metadata? })` / `profiles.list({ limit?, offset?, metadata? })` / `profiles.get(id)` / `profiles.delete(id)` | Manage [saved profiles](../browsers.md#saved-profiles); reads carry counts and origins, never values. `exportable: false` makes a [sealed profile](../browsers.md#sealed-profiles) |
| `profiles.update(id, { exportable?, metadata? })` | Seal a profile (`exportable: false`, permanent) or replace its metadata |
| `profiles.upload(id, state)` / `profiles.download(id)` | Replace or read the state as Playwright `storageState` JSON |
| `signingKeys.create({ name?, signature_agent?, private_key? })` / `signingKeys.list()` / `signingKeys.get(id)` / `signingKeys.rotate(id, { overlap_seconds? })` / `signingKeys.delete(id)` | Manage your organization's [Web Bot Auth keys](../browsers.md#web-bot-auth); `create({ web_bot_auth: { key_id } })` signs with one |

## Runners

`client.runners` creates CI runner VMs: Ubuntu sandboxes the API sizes, images and places for build and test work. A runner has a hard lifetime (`ttl_seconds`, default 3600, max 86400): it is deleted at `expires_at`. Named caches are volumes, one per tag in your organization. Each runner mounts its own fork of a cache at `path`. `finish(id, { success: true })` keeps the runner's cache writes as the next version (last writer wins). `success: false` drops them. Both delete the runner. A runner that expires or is deleted without a finish drops its cache writes.

```ts
const runner = await client.runners.create(
  { size: "4vcpu", caches: [{ tag: "npm", path: "/root/.npm" }], ttl_seconds: 1800 },
  { waitForRunning: true },
);
const p = await runner.sandbox.process.start("npm ci && npm test", { cwd: "/src" });
for await (const ev of p.stream()) if (ev.type === "stdout") process.stdout.write(ev.text);
const { exit_code } = await p.wait();
await client.runners.finish(runner.id, { success: exit_code === 0 });
```

| `client.runners` | |
|---|---|
| `create({ size, image?, caches?, ttl_seconds?, name?, region?, env?, ssh_keys?, metadata? }, { waitForRunning?, waitTimeoutMs?, idempotencyKey? }?)` | `size`: `2vcpu`, `4vcpu`, `8vcpu`, `16vcpu` or `32vcpu`. `image`: `ubuntu-2404` (default) or `ubuntu-2204`. `caches`: up to 8 of `{ tag, path, size_gb? }`; a tag is 1-63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit, and `size_gb` is 1 to 1000. `idempotencyKey` (8-255 characters) makes a retried create return the first one's runner, with `replayed: true`, instead of a second VM. Returns `{ id, state, expires_at, runner, replayed, sandbox }`: `runner` holds `size`, `image`, `expires_at` and each cache's `volume_id` (`null` on first use) and `fork_volume_id`; `sandbox` is the handle to run commands with |
| `finish(id, { success })` | Keep (`true`) or drop (`false`) the runner's cache writes, then delete it. Returns `{ id, success, deleted, caches }`; each cache's `outcome` is `promoting` or `discarding` with a `reason`. A cache that did not stop cleanly is discarded even with `success: true`. If only the delete failed, it returns `deleted: false` and `code: "delete_failed"` instead of throwing; the runner's TTL still deletes it |
| `delete(id)` | Delete the runner without a finish; its cache writes are dropped |
| `caches.list()` / `caches.delete(tag)` | Your organization's caches (`tag`, `size`, `last_used`, `versions`) / delete one and every version of it |

### Log in from CI with OIDC

A CI job can trade its own OIDC token (GitHub Actions, GitLab, Buildkite) for a short-lived API key. An organization admin first creates a trust that names the issuer, the audience, a glob on the token's `sub`, and the scopes the key gets (`pt auth oidc trusts create`). The exchange sends no API key.

```ts
const client = await Platinum.fromOidc(process.env.CI_JOB_JWT_V2!);
// or, with a client in hand: await client.auth.oidcExchange(jwt) → { api_key, key_id, expires_at, org_id, scopes, trust_id }
```

A token that matches trusts of more than one organization needs `org_id`: `Platinum.fromOidc(jwt, { org_id })` or `client.auth.oidcExchange(jwt, { org_id })`. Without it the API answers 409 `ambiguous_org`.

## Templates

Build a template once and reuse it by name, or pass the builder inline to `create`:

```ts
import { Template } from "@platinum-dev/sdk";

const image = Template.fromPythonImage("3.12-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .workdir("/app");

await image.build(client, { name: "my-api" });

// Or boot inline (identical specs cache-hit to one template):
const sbx = await client.sandboxes.create(
  { image, env: { PORT: "8080" } },
  { waitForRunning: true, waitTimeoutMs: 600_000 },
);
```

Start from `fromImage()`, or a shortcut for Python, Node, Bun, Ubuntu, Debian, and Alpine. Chain steps to set env vars, the workdir, the user, and the entrypoint. Other steps install packages with pip, npm, or apt, and copy in local files. Finish with `build()`. Full guide: [declarative builder](../declarative-builder.md).

## Spend a secret without holding it

`client.secrets` stores an organization credential the sandbox never receives. The egress proxy writes it into the headers you name, for the exact hosts you allow. The value is never returned by any method.

A binding grants the authority to make those requests, not access to the credential. It is not a claim that the sandbox can never read the value: a host you allow that echoes it back discloses it. Allow only hosts that consume the credential — see [secrets](../secrets.md#choose-the-allowed-hosts).

```ts
const secret = await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY!}`,   // the FINISHED header value
  allow: ["api.example.com"],         // exact hostnames, no wildcards
  headers: ["authorization"],
});
// attach at create — the egress it needs is applied before the VM boots
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["search-api"] });
await sbx.sh("curl -sS https://api.example.com/v1/search?q=platinum");   // the proxy adds the header
```

Store the finished header value, scheme prefix and all: the proxy writes it verbatim. A client library that refuses to construct without a key takes any placeholder (`new OpenAI({ apiKey: "unused" })`) — the proxy overwrites the header the guest set.

To leave client code untouched, use placeholder mode instead. The sandbox's env holds a `pt_secret_…` placeholder, and the proxy swaps it for the value where the client put it. Store the bare key. See [Use placeholder mode](../secrets.md#use-placeholder-mode).

```ts
await client.secrets.create({ name: "openai", value: process.env.OPENAI_API_KEY!, allow: ["api.openai.com"], mode: "placeholder" });
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: [{ secret: "openai", env: "OPENAI_API_KEY" }] });
await sbx.sh('curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"');
```

| `client.secrets` | |
|---|---|
| `create({ name, value, allow, headers?, description?, on_echo?, mode? })` | Store a credential; returns metadata. `mode`: `"header"` (default, `headers` required) or `"placeholder"` |
| `list({ limit?, cursor? })` | `{ items, total, cursor }` |
| `get(id)` | Metadata plus this secret's live bindings |
| `update(id, { description?, allow?, headers?, on_echo? })` | Edit metadata or the routing decision |
| `rotate(id, value)` | New value, same bindings — bound sandboxes are not recreated |
| `delete(id)` | Revoke every binding and erase the value |
| `bind({ sandbox_id, secret, alias })` | Let one sandbox spend it (`env_name` is the same field, still accepted) |
| `unbind(bindingId)` | Revoke one binding |

| On a sandbox | |
|---|---|
| `sandboxes.create({ …, secrets: [...] })` | Attach at create (≤16). Entries are `"name"` or `{ secret, alias?, env?, header? }`. `env` names a placeholder-mode secret's variable |
| `sbx.secrets.list()` | What this box carries, and whether it is `armed` / `arming` / `unavailable` |
| `sbx.secrets.set([...])` | Make the attached set be exactly this — re-sending an unchanged set is a no-op |
| `sbx.secrets.detach(alias)` | Drop one, by the key you gave it |

The allowlist is the security boundary: a sandbox can spend the credential against any host on it. A header transform carries a static, pre-formatted credential and cannot carry anything the client computes over (AWS SigV4, HMAC body signing, presigned URLs). Read [secrets](../secrets.md) before you widen an allowlist or design around the boundary.

## Other client methods

| Method | |
|---|---|
| `client.webhooks` | `create` / `list` / `update` / `delete` / `test` / `deliveries` / `retryDelivery` (see [webhooks](../webhooks.md)) |
| `client.regions.list()` | Regions that can place a sandbox now |
| `client.me()` | Identity and role of the current bearer |
| `client.health.check()` | `{ status, ts }` |
| `client.request(method, path, body?, opts?)` | Escape hatch for any endpoint, with typed errors and timeouts |

## Handle errors

Everything the SDK throws extends `PlatinumError`. It carries `.status`, `.code` (the API's machine-readable code), and `.body`. The SDK retries a `429` or `503` (and a `502` or `504` on a GET or DELETE) up to 3 times with backoff, honoring `Retry-After`; `new Platinum({ retries: 0 })` turns that off. A `RateLimitError` means those retries ran out. Branch on the subclass:

```ts
import { NotFoundError, ConflictError, RateLimitError } from "@platinum-dev/sdk";

try {
  await sbx.exec("true");
} catch (e) {
  if (e instanceof NotFoundError)  { /* sandbox gone */ }
  if (e instanceof ConflictError)  { /* inspect e.code, e.g. sandbox_not_running */ }
  if (e instanceof RateLimitError) { /* back off e.retryAfterSeconds */ }
}
```

| Error | Raised when |
|---|---|
| `ValidationError` | The request was rejected as invalid |
| `AuthenticationError` | The key is missing, invalid, or revoked |
| `ForbiddenError` | The key lacks the scope for that call |
| `NotFoundError` | The sandbox or template does not exist |
| `ConflictError` | The resource is in the wrong state for the call |
| `RateLimitError` | Too many requests, back off with `.retryAfterSeconds` |
| `ServerError` | The API failed |
| `PlatinumTimeoutError` | A client deadline or a wait helper expired |
| `PlatinumConnectionError` | The connection failed, with the original error on `.cause` |

Volume calls raise subclasses keyed on `.code`: `VolumeNotFoundError` (a `NotFoundError`), `VolumeExistsError`, `VolumeBusyError` (with `.holders` and `.mounts`), `ReadOnlyMountError` (all `ConflictError`), `QuotaExceededError` (a `ForbiddenError`, with `.limit` and `.max`), and `CommitFailedError` (a `ServerError`, always safe to retry). See [volume errors](../volumes.md#errors).

## Use with agent frameworks

Packages that run other frameworks' agent tools in Platinum sandboxes:

| Framework | Install | Guide |
|---|---|---|
| Mastra | `npm install @platinum-dev/mastra @mastra/core` | [Mastra](mastra.md) |

## Use the generated types

The SDK exports exact request and response shapes from the OpenAPI spec. Use them with `client.request()`:

```ts
import type { Schemas, ApiPaths, ApiOperations } from "@platinum-dev/sdk";

type State = Schemas["schemas"]["SandboxState"];
```

Some endpoints have no typed method: the interactive [terminal](../terminal.md) WebSocket, [API keys](../api-keys.md), [audit log](../audit.md), and [billing](../billing.md). For those, use `client.request()` or the [API reference](/docs/api). Every method has a Python equivalent: [Python SDK](python.md).

---
icon: Braces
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
    type: "ephemeral",               // persistent (default) | ephemeral
    region: "fr-par",
    cpu: 2,
    ram_mb: 2048,
    disk_gb: 10,
    env: { OPENAI_API_KEY: "…" },
    expose: [{ port: 8080, public: true }],
  },
  { waitForRunning: true },
);
```

The spec also accepts lifecycle timers, `ssh_keys`, `volume_ids`, `gpus`, and `metadata`. See [regions](../regions.md), [volumes](../volumes.md), and [networking](../networking.md).

| `client.sandboxes` | |
|---|---|
| `create(spec, opts?)` | Create, returns a `Sandbox` handle |
| `get(id)` | Full sandbox state |
| `connect(id)` | Hydrated handle for an existing sandbox |
| `list({ limit?, offset?, state? })` | `{ rows, total, has_more }` |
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

`exec` SIGKILLs its process group the instant the call returns, so a dev server started that way is already dead when you read the reply. `sbx.process` starts a process the in-VM agent owns instead: `start()` comes back as soon as the guest has forked, and the process keeps running with its output accumulating in a bounded ring buffer.

```ts
const p = await sbx.process.start({ cmd: ["npm", "run", "dev"], cwd: "/app" });

for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "exit") break;
}

await p.signal("SIGTERM");
```

| `sbx.process` | |
|---|---|
| `start(cmd, opts?)` / `start(spec)` | Fork and return a `ProcessHandle`; `cmd` is argv or a string (`sh -c`). Options: `cwd`, `env`, `pty`, `cols`, `rows`, `timeoutMs` (a guest-side deadline) |
| `list()` | Every record the registry holds, including processes that already exited but are still inside the retention window |
| `get(handle)` | Reconnect to a process started earlier, by this client or any other; `NotFoundError` once the handle is gone |

| `ProcessHandle` | |
|---|---|
| `info({ waitMs? })` | The registry record; `waitMs` holds the request server-side until the process exits |
| `wait({ timeoutMs? })` | Block until exit and return the final record. A `timeoutMs` that expires throws and leaves the process **running** |
| `logs({ stdoutOffset?, stderrOffset?, limit? })` | One offset-addressed read; `stdout`/`stderr` are byte-exact, `stdout_text`/`stderr_text` are the printable view |
| `stream({ stdoutOffset?, stderrOffset?, maxSeconds?, reconnect?, maxReconnects? })` | Async iterator of `stdout` / `stderr` / `gap` / `exit` / `reconnect` / `end` events; a dropped connection resumes from the last offset it saw and announces it as `reconnect`, and evicted bytes become a `gap` in the position the hole occupies |
| `stdin(data, { close? })` | Write text or bytes (1 MiB per call). Under a PTY these are keystrokes, so `p.stdin("\x03")` is ^C |
| `closeStdin()` | Send EOF — the only way an EOF-terminated reader (`sort`, a REPL fed a script) ever finishes |
| `signal(sig, { group? })` | Signal by number (`15`) or name (`"SIGTERM"`); the guest defaults to the whole process group |
| `kill()` | SIGKILL the group. The record is retained, so the final logs and the exit code stay readable — safe to call when you are not sure it already finished |
| `resize(cols, rows)` | Resize the terminal. PTY processes only (`not_a_pty` otherwise) |

Handles (`p_<hex>`) are minted per agent boot. They survive pause/resume for free, because the registry lives in guest memory and that is exactly what a memory snapshot captures — they do **not** survive a stop/start or a cold boot. Persist the handle and reconnect later with `sbx.process.get(handle)`.

Offsets never advance implicitly: pass back the `stdout_offset` you were given, or two readers tailing one process steal each other's bytes. A non-zero `stdout_dropped` means the ring evicted output before your read reached it.

### How the process died

A record (`info()`, `wait()`, `list()`, `get()`) carries `exit_code`, and a signal death additionally carries `signal` — the number of the signal that ended it.

```ts
const rec = await p.wait();
if (rec.signal !== undefined) console.log(`killed by signal ${rec.signal}`);
else console.log(`exited ${rec.exit_code}`);
```

`signal` is present **only** for a signal death and absent otherwise. That is deliberate: 0 is not a signal a process can be killed by, so absent and `0` would mean the same thing, and omitting it keeps `signal !== undefined` an honest test for "killed". It saves you reversing the 128+N arithmetic in `exit_code` — but the reason it exists is that the arithmetic is ambiguous. A process killed by SIGTERM and one that calls `exit(143)` both report `exit_code: 143`, and only `signal` tells them apart. Do not confuse it with the `signal` in this SDK's option bags, which is an `AbortSignal` for cancelling the request.

`ProcessLogs` and the stream's `exit` event declare the same field and pass it through, but the API does not populate it on those two paths today — after a stream ends, `info()` is where you find out how the process died.

A guest too old for the managed-process verbs answers 409 `managed_procs_unsupported`. That is a template to rebuild rather than an outage, and `exec` is unaffected on the same box — `isManagedProcessesUnsupported(e)` is the check. See [managed processes](../processes.md).

## Work with files

Keep `write` bodies under 16 MiB. For bulk data, attach a [volume](../volumes.md) or fetch it inside the guest with `exec`.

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
| `resize({ cpu?, ram_mb?, disk_gb? })` | Resize a stopped sandbox and cold-boot it (`disk_gb` grows only) |
| `rename(name)` / `archive()` | Relabel, or archive to free resources |
| `delete()` / `kill()` | Destroy (`kill` is an alias) |
| `metrics()` / `usage({ sinceMs? })` | Live cpu/mem/disk, and billed usage |

| Snapshots | |
|---|---|
| `snapshot({ scrub_env?, clear_tmp?, clear_ssh_keys? })` | Point-in-time disk snapshot (scrub flags wipe secrets first) |
| `listSnapshots()` / `deleteSnapshot(id)` | Manage this sandbox's snapshots |
| `restore({ snapshotId? })` | Roll this sandbox back (latest when omitted) |
| `clone({ snapshotId? })` | Boot a new sandbox from a snapshot; the source keeps running |
| `fork()` | Snapshot and boot a running copy in one call |
| `backup()` / `restoreFromBackup()` | Durable off-host backup and restore |

See [snapshots](../snapshots.md).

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

| `client.secrets` | |
|---|---|
| `create({ name, value, allow, headers, description?, on_echo? })` | Store a credential; returns metadata |
| `list({ limit?, cursor? })` | `{ items, total, cursor }` |
| `get(id)` | Metadata plus this secret's live bindings |
| `update(id, { description?, allow?, headers?, on_echo? })` | Edit metadata or the routing decision |
| `rotate(id, value)` | New value, same bindings — bound sandboxes are not recreated |
| `delete(id)` | Revoke every binding and erase the value |
| `bind({ sandbox_id, secret, alias })` | Let one sandbox spend it (`env_name` is the same field, still accepted) |
| `unbind(bindingId)` | Revoke one binding |

| On a sandbox | |
|---|---|
| `sandboxes.create({ …, secrets: [...] })` | Attach at create (≤16). Entries are `"name"` or `{ secret, alias?, header? }` |
| `sbx.secrets.list()` | What this box carries, and whether it is `armed` / `arming` / `unavailable` |
| `sbx.secrets.set([...])` | Make the attached set be exactly this — re-sending an unchanged set is a no-op |
| `sbx.secrets.detach(alias)` | Drop one, by the key you gave it |

The allowlist is the security boundary: a sandbox can spend the credential against any host on it. A header transform carries a static, pre-formatted credential and cannot carry anything the client computes over (AWS SigV4, HMAC body signing, presigned URLs). Read [secrets](../secrets.md) before you widen an allowlist or design around the boundary.

## Other client methods

| Method | |
|---|---|
| `client.volumes` | `create` / `list` / `get` / `delete` / `attach` / `detach` (feature-gated, see [volumes](../volumes.md)) |
| `client.webhooks` | `create` / `list` / `update` / `delete` / `test` / `deliveries` / `retryDelivery` (see [webhooks](../webhooks.md)) |
| `client.regions.list()` | Regions that can place a sandbox now |
| `client.me()` | Identity and role of the current bearer |
| `client.health.check()` | `{ status, ts }` |
| `client.request(method, path, body?, opts?)` | Escape hatch for any endpoint, with typed errors and timeouts |

## Handle errors

Everything the SDK throws extends `PlatinumError`. It carries `.status`, `.code` (the API's machine-readable code), and `.body`. The SDK does not retry, so handle `RateLimitError` yourself. Branch on the subclass:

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
| `NotFoundError` | The sandbox, template, or volume does not exist |
| `ConflictError` | The resource is in the wrong state for the call |
| `RateLimitError` | Too many requests, back off with `.retryAfterSeconds` |
| `ServerError` | The API failed |
| `PlatinumTimeoutError` | A client deadline or a wait helper expired |
| `PlatinumConnectionError` | The connection failed, with the original error on `.cause` |

## Use the generated types

The SDK exports exact request and response shapes from the OpenAPI spec. Use them with `client.request()`:

```ts
import type { Schemas, ApiPaths, ApiOperations } from "@platinum-dev/sdk";

type State = Schemas["schemas"]["SandboxState"];
```

Some endpoints have no typed method: the interactive [terminal](../terminal.md) WebSocket, [API keys](../api-keys.md), [audit log](../audit.md), and [billing](../billing.md). For those, use `client.request()` or the [API reference](/docs/api). Every method has a Python equivalent: [Python SDK](python.md).

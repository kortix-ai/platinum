---
icon: FileTs
title: TypeScript SDK
description: The TypeScript client for the Platinum API, with every method listed by resource.
---

`@platinum-dev/sdk` is the TypeScript client for the Platinum API. This page lists its methods by resource, with one example each. The [Python SDK](python.md) page has the same sections in the same order.

## Install

```bash
npm install @platinum-dev/sdk
```

The package needs Node 18 or later. Use it on a server, because the client holds your API key.

To run Mastra agent tools in a sandbox, install `@platinum-dev/mastra` too. See [Mastra](../frameworks/mastra.md).

## Create a client

Create a client with your API key and the API URL.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });

const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
const r = await sbx.exec(["echo", "hello"]);
console.log(r.exit_code, r.stdout);   // 0 "hello\n"
await sbx.delete();
```

| Option | Default |
| --- | --- |
| `token` | `PT_TOKEN`. The constructor throws `missing_token` when neither is set |
| `url` (or `apiUrl`) | `PLATINUM_API_URL`, then `PT_API_URL`, then `https://api.platinum.dev` |
| `timeoutMs` | `60000`, the deadline for one request |
| `retries` | `3`. See [Handle errors and retries](#handle-errors-and-retries) |
| `fetch` | The global `fetch` |

### Log in from CI with OIDC

A CI job can trade its own OIDC token (GitHub Actions, GitLab, Buildkite) for a short-lived API key. An organization admin first creates a trust with `pt auth oidc trusts create`. The trust names the issuer, the audience, a glob on the token's `sub`, and the scopes the key gets. The exchange sends no API key.

```ts
const client = await Platinum.fromOidc(process.env.CI_JOB_JWT_V2!);
// or, with a client in hand: await client.auth.oidcExchange(jwt) → { api_key, key_id, expires_at, org_id, scopes, trust_id }
```

A token that matches trusts of more than one organization needs `org_id`: `Platinum.fromOidc(jwt, { org_id })` or `client.auth.oidcExchange(jwt, { org_id })`. Without it, the API answers 409 `ambiguous_org`.

## Manage sandboxes

Create a sandbox by template name. `waitForRunning: true` returns when the sandbox is `running`.

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", name: "worker-1", cpu: 2, ram_mb: 2048, env: { STAGE: "dev" } },
  { waitForRunning: true },
);
const page = await client.sandboxes.list({ state: "running", limit: 20 });
// { rows: [...], total, offset, limit, has_more }
```

`create(spec, opts?)` returns a `Sandbox` handle. Pass `template` or `image` (a [`Template`](#build-templates) builder), not both. The other `spec` fields are `name`, `region`, `runtime`, `pool`, `pool_fallback`, `cpu`, `ram_mb`, `disk_gb`, `env`, `ssh_keys`, `language`, `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`, `auto_resume`, `backup_interval_min`, `parent_id`, `metadata`, `expose`, `network`, `secrets`, `volumes` and `ttl_seconds`. See [Sandboxes](../sandboxes.md) for what each one does.

`ttl_seconds` (60 to 86400) is a hard lifetime. The sandbox is deleted, not stopped, at `expires_at`. `update(id, { ttl_seconds })` sets a new one, counted from then.

`opts` takes `waitForRunning`, `waitTimeoutMs` (default `60000`) and `signal`. A wait that expires throws `PlatinumTimeoutError`.

| `client.sandboxes` | Returns |
| --- | --- |
| `create(spec, opts?)` | `Sandbox` |
| `get(id)` | The sandbox state |
| `connect(id)` | `Sandbox` for an existing sandbox. Throws `NotFoundError` when it does not exist |
| `list({ limit?, offset?, state?, runtime?, parent_id?, rootsOnly? })` | `{ rows, total, offset, limit, has_more }`. `limit` defaults to 50 |
| `iterate({ state?, pageSize? })` | An async generator over every sandbox |
| `children(id)` | The sandboxes created with `parent_id: id` |
| `rename(id, name)` | The sandbox state. `null` clears the name |
| `update(id, patch)` | The sandbox state. `patch.ttl_seconds` sets a new hard lifetime, counted from now |
| `delete(id)` | Nothing |

### Control a sandbox

| `Sandbox` | Returns |
| --- | --- |
| `refresh()` | The sandbox state |
| `waitRunning({ timeoutMs?, intervalMs? })` | The state once `running`. A failed state throws |
| `waitState(target, { timeoutMs?, intervalMs? })` | The state once it reaches `target` |
| `stop({ waitForStopped?, waitTimeoutMs? })` | `{ id, state }`. The disk and identity stay |
| `start({ waitForRunning?, waitTimeoutMs? })` | `{ id, state }` |
| `pause({ waitTimeoutMs? })` / `resume()` | Nothing |
| `resize({ cpu?, ram_mb?, disk_gb? })` | The new size. Resize a stopped sandbox, or grow the disk of a running one |
| `rename(name)` | The sandbox state |
| `setEnv(env)` | The env keys. A `null` value removes a key |
| `setAutoResume(enabled)` | The sandbox state |
| `archive()` | Nothing |
| `delete()` / `kill()` | Nothing |
| `metrics()` | Live CPU, memory and disk |
| `usage({ sinceMs? })` | Billed usage |
| `events({ limit?, before? })` | `{ events, next_cursor }`, newest first |

### Snapshot and fork a sandbox

| `Sandbox` | Returns |
| --- | --- |
| `snapshot({ scrub_env?, clear_tmp?, clear_ssh_keys? })` | The new snapshot |
| `listSnapshots()` | The snapshots of this sandbox |
| `deleteSnapshot(snapshotId)` | `{ id, deleted }` |
| `restore({ snapshotId? })` | `{ id, snapshot_id, state }`. The latest snapshot when you omit the id |
| `clone({ snapshotId? })` | A new sandbox from a snapshot. The source keeps running |
| `fork()` | A running copy, from a snapshot taken now |
| `backup()` / `restoreFromBackup()` | An off-host backup, and a cold boot from the latest one |

See [Snapshots](../snapshots.md).

## Work inside a sandbox

### Run a command

Run a command by passing an argv array or a shell string.

```ts
const r = await sbx.exec(["python3", "-c", "print(2 + 2)"]);
r.check();                                   // throws when exit_code is not 0
console.log(r.exit_code, r.stdout, r.stderr);

const code = await sbx.runCode("print(2 + 2)", { lang: "python" });
// { stdout: "4\n", stderr: "", exit_code: 0, duration_ms: 20, lang: "python" }
```

| `Sandbox` | Returns |
| --- | --- |
| `exec(cmd, { timeoutMs?, signal? })` | `ExecResult`. An array runs directly, a string runs in `sh -c` |
| `sh(script, opts?)` | `ExecResult`, the same as `exec(["sh", "-c", script])` |
| `runCode(code, { lang?, timeoutMs?, signal? })` | `ExecResult`. `lang` is `python`, `bash`, `node` or `sh` |

`timeoutMs` defaults to `30000`. The output comes back when the command exits. See [Exec](../exec.md).

### Run something that outlives the call

Start a long-running process with `sbx.process.start`. It keeps running after the call returns.

```ts
const p = await sbx.process.start({ cmd: ["npm", "run", "dev"], cwd: "/app" });
for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "stdout" && /ready/i.test(ev.text)) break;
}
await p.signal("SIGTERM");
```

| `sbx.process` | Returns |
| --- | --- |
| `start({ cmd, cwd?, env?, pty?, cols?, rows?, timeoutMs? })` | `ProcessHandle` |
| `list()` | The processes in this sandbox |
| `get(handle)` | `ProcessHandle` for an existing process |

`ProcessHandle` has `info()`, `logs()`, `stream()`, `stdin(data)`, `closeStdin()`, `signal(sig)`, `kill()`, `resize(cols, rows)` and `wait()`. See [Processes](../processes.md).

### Work with files

Write and read files by absolute path.

```ts
await sbx.files.write("/tmp/hello.txt", "hi");
const buf = await sbx.files.read("/tmp/hello.txt");   // Uint8Array
console.log(await sbx.files.list("/tmp"));
// [{ name: "hello.txt", size: 2, mode: 420, is_dir: false }]
```

| `sbx.files` | Returns |
| --- | --- |
| `read(path)` | `Uint8Array` |
| `readRange(path, { offset, length })` | `{ data, totalBytes, eof }`. The Python SDK has no equivalent |
| `write(path, body, { atomic? })` | Nothing. `body` is a string, bytes, `ArrayBuffer` or `Blob` |
| `replaceFile(path, body)` | Nothing. Replaces the file in one step |
| `delete(path, { recurse? })` | Nothing |
| `exists(path)` | `boolean` |
| `list(path)` / `stat(path)` / `mkdir(path)` | Entries / metadata / nothing |
| `find(path, pattern, { max? })` | Paths that match a filename glob |
| `grep(path, pattern, { max? })` | `file:line:content` strings |
| `replace(path, find, replace, { glob? })` | `{ ok, stdout, stderr }` |
| `watch(path, { intervalMs?, maxSeconds? })` | An async iterator of `ready`, `change` and `heartbeat` events. It ends after `maxSeconds` (default 300) |

See [Filesystem](../filesystem.md) for the size limits.

### Expose a port

Expose a port by number. The URL is private and carries a token, unless you pass `public: true`.

```ts
const res = await sbx.expose(8000);
// { sandbox_id, port, url, token, public: false, protocol: "http" }
console.log(sbx.exposedUrl(8000));
await sbx.unexpose(8000);
```

| `Sandbox` | Returns |
| --- | --- |
| `expose(port, { public?, ttlSeconds?, protocol?, proxyProtocol?, direct? })` | The exposure. `protocol: "tcp"` exposes a raw TCP port |
| `unexpose(port)` | Nothing. Every token for the port stops working |
| `exposedUrl(port)` | The URL, or `null` |
| `revokeExposeToken(token, reason?)` | `{ ok }`. The port stays exposed |
| `setEgressPolicy({ mode, cidrs })` | `{ ok, mode, cidrs }` |
| `updateNetwork(net)` / `getNetwork()` | The network policy in force |
| `addSshKeys(keys)` | `{ ok, count }`. Replaces the authorized keys |

See [Networking](../networking.md).

## Manage volumes

Create a volume, write a file to it, and mount it at create.

```ts
const vol = await client.volumes.open("data");   // get or create
await vol.files.write("/config.json", JSON.stringify({ debug: true }));

const sbx = await client.sandboxes.create(
  { template: "pt-base", volumes: { "/data": vol } },
  { waitForRunning: true },
);
await sbx.exec("echo done > /data/result.txt");
const r = await sbx.volumes.get("/data").commit();
// { commit_id: "vc_…", outcome: "fast", head_commit_id: "vc_…", overwritten: [], … }
console.log(await vol.files.readText("/result.txt"));   // "done\n"
```

| `client.volumes` | Returns |
| --- | --- |
| `open(name, { type? })` | `Volume`. Creates it when the name is free |
| `create(name, { type?, source? })` | `Volume`. Throws `VolumeExistsError` when the name is taken |
| `get(nameOrId)` | `Volume` |
| `list({ limit?, before?, includeTemporary? })` | Await it for one page `{ volumes, nextCursor }`, or use `for await` for every volume |
| `rename(oldName, newName)` | `Volume` |
| `delete(nameOrId, { missingOk? })` | Nothing. Refused while the volume is mounted |
| `temp()` | A temporary `Volume`. `close()` deletes it |
| `limits()` | The volume limits and usage of your organization |
| `s3Credentials({ volume?, prefix?, access?, ttlSeconds?, maxObjectBytes?, contentTypes? })` | [S3 credentials](../volumes-s3.md#get-credentials) for your API key, or for one volume |
| `s3Config(nameOrId)` / `setS3Config(nameOrId, config)` | The volume's [S3 settings](../volumes-s3.md#set-cors-lifecycle-and-upload-rules) |
| `testSource(source)` | `{ ok, objects_found, more }`. Tests a bucket's keys before you [connect it](../volumes-buckets.md) |

`type` is `"sharedfs"` for a [Drive](../volumes.md#pick-a-type) (the default) or `"block"` for a Disk.

| `Volume` | Returns |
| --- | --- |
| `files.list(path?, { recursive?, at?, limit? })` / `files.stat(path, { at? })` | Entries / metadata, at head or at a commit or tag |
| `files.read(path, opts?)` / `files.readBytes(path, opts?)` / `files.readText(path, opts?)` | A stream, bytes or text. `opts` takes `at` and `range` |
| `files.write(path, data, { overwrite?, mode? })` | The commit. One write is one commit |
| `files.upload((up) => { up.dir(src, dst); up.file(src, dst) }, { overwrite? })` | The upload result. Data the volume already holds is not sent |
| `files.copy(src, dst, opts?)` / `files.move(src, dst, opts?)` / `files.remove(path, opts?)` | The commit |
| `files.usage(path?)` | The size of a folder |
| `history({ limit?, before? })` | `{ commits, nextCursor }`, newest first |
| `getCommit(ref)` / `diff({ from?, to?, path? })` | One commit / the changed files |
| `tag(name, commit?)` / `untag(name)` / `tags()` | Named commits |
| `restore(ref)` / `fork(name, { at? })` | A new head commit / a new `Volume`, as a [branch](../volumes-branches.md) |
| `connectSource(source)` / `source()` / `testSource()` / `disconnectSource()` | Connects, reads, tests or disconnects [your own bucket](../volumes-buckets.md) |
| `syncSource(direction?, { resume? })` / `cancelSourceSync()` / `sourceRuns({ limit? })` | Starts, cancels or lists syncs of that bucket |
| `subdir(path)` / `readOnly()` / `optional()` | Mount specs for `volumes` and `attach` |
| `convert(to, { dryRun? })` / `conversion()` | Starts making the volume a Drive (`"shared"`) or a Disk (`"block"`) / the latest conversion |
| `mounts()` / `health()` | The live mounts / why a volume is stuck |
| `refresh()` / `rename(name)` / `delete()` | The volume, re-read or renamed / nothing |

| `sbx.volumes` | Returns |
| --- | --- |
| `attach(path, volume)` | The mount. Mounts a volume on a running sandbox |
| `detach(path, { commit?, timeoutMs? })` | `{ commit }`, once the volume is out of the sandbox. `commit` is `null` when the detach made none, or when a slow one cannot tell. Commits first unless `commit: false` |
| `list()` | The mounts of this sandbox |
| `get(path).commit()` | The commit, durable when the call returns |
| `get(path).pull()` | Commits, then moves the mount to the latest head |
| `get(path).info()` | The mount state |

See [Volumes](../volumes.md).

## Manage browsers

Create a browser and connect to it over CDP.

```ts
import { chromium } from "playwright";

const browser = await client.browsers.create({ name: "checkout-bot", idempotencyKey: "checkout-bot-1" });
const pw = await chromium.connectOverCDP(browser.cdp_url);
// … drive pages with Playwright …
await client.browsers.delete(browser.id);
```

| `client.browsers` | Returns |
| --- | --- |
| `create({ name?, idle_timeout_minutes?, region?, profile_id?, fingerprint?, proxy?, headful?, viewport?, record?, cdp_access?, web_bot_auth?, max_duration_minutes?, on_expire?, metadata?, start_url?, idempotencyKey? })` | The browser with `cdp_url` and `cdp_url_expires_at`. See [Browsers](../browsers.md#create-a-browser) for each option. `start_url` [opens a page](../browsers.md#open-a-page-at-create) before it resolves |
| `list({ limit?, offset?, metadata? })` | `{ rows, total, has_more }`. Rows carry no CDP URL. `metadata` keeps the browsers [tagged](../browsers-manage.md#tag-browsers-and-profiles) with every pair |
| `get(id)` | The browser |
| `pause(id)` | The browser. Every CDP connection closes |
| `resume(id)` | The browser with a fresh `cdp_url` |
| `cdpUrl(id, { ttlSeconds?, rotate? })` | `{ cdp_url, expires_at }`. `rotate` stops every earlier URL and live link |
| `liveUrl(id, { mode?, ttlSeconds?, allowedOrigins?, allowSubdomains? })` / `revokeLiveUrl(id, linkId)` | A [live link](../browsers-manage.md#share-a-live-view) `{ id, url, cdp_url, expires_at }`, [limited to origins](../browsers-manage.md#limit-a-link-to-origins) with `allowedOrigins` / `{ id, revoked: true }` |
| `handoff.start(id, { instructions?, timeoutSeconds?, block?, mode? })` / `handoff.get(id)` / `handoff.complete(id, { result?, note? })` | A live link with its `handoff` / `{ handoff }`. See [Hand off to a person](../browsers-manage.md#hand-off-to-a-person) |
| `recordings.list(id, { limit?, before? })` / `recordings.get(id, recordingId)` / `recordings.delete(id, recordingId)` | `{ rows, has_more }`, newest first / the recording with its MP4 `url` / `{ id, deleted }`. See [Record sessions](../browsers-recordings.md) |
| `delete(id)` | `{ id, status: "deleted" }`. The profile goes too |
| `saveProfile(id, profileId, { requireOrigins?, minCookies? })` | The saved profile. It holds the browser's cookies and localStorage. `requireOrigins` [guards the save](../browsers-profiles.md#guard-a-save): `ConflictError` `profile_save_refused` when the browser holds too few cookies for them |
| `profiles.create(name, { exportable?, metadata? })` / `profiles.list({ limit?, offset?, metadata? })` / `profiles.get(id)` / `profiles.delete(id)` | [Saved profiles](../browsers-profiles.md). Reads carry counts and origins, never values. `exportable: false` [seals](../browsers-profiles.md#seal-a-profile) a profile |
| `profiles.update(id, { exportable?, metadata? })` | The profile, sealed (`exportable: false`, permanent) or with new metadata |
| `profiles.upload(id, state)` / `profiles.download(id)` | The profile / its Playwright `storageState` JSON |
| `signingKeys.create({ name?, signature_agent?, private_key? })` / `signingKeys.list()` / `signingKeys.get(id)` / `signingKeys.rotate(id, { overlap_seconds?, private_key? })` / `signingKeys.delete(id)` | Your organization's [Web Bot Auth keys](../browsers-identity.md#create-a-signing-key). Never the private key |

`create` and `resume` wait until CDP is ready. Their deadline is 260 seconds, or `timeoutMs` when it is longer. See [Browsers](../browsers.md).

## Run CI work on runners

`client.runners` creates CI runner VMs. A runner is an Ubuntu sandbox that the API sizes, images and places for build and test work. It has a hard lifetime (`ttl_seconds`, default 3600, max 86400) and is deleted at `expires_at`.

Named caches are volumes, one per tag in your organization. Each runner mounts its own fork of a cache at `path`. `finish(id, { success: true })` keeps the runner's cache writes as the next version, and the last writer wins. `success: false` drops them. Both delete the runner. A runner that expires, or is deleted without a finish, drops its cache writes.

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

| `client.runners` | Returns |
| --- | --- |
| `create({ size, image?, caches?, ttl_seconds?, name?, region?, env?, ssh_keys?, metadata? }, { waitForRunning?, waitTimeoutMs?, idempotencyKey? }?)` | `{ id, state, expires_at, runner, replayed, sandbox }`. `runner` holds `size`, `image`, `expires_at` and each cache's `volume_id` (`null` on first use) and `fork_volume_id`. `sandbox` is the handle to run commands with |
| `finish(id, { success })` | `{ id, success, deleted, caches }`. It keeps (`true`) or drops (`false`) the cache writes, then deletes the runner |
| `delete(id)` | Deletes the runner without a finish. Its cache writes are dropped |
| `caches.list()` / `caches.delete(tag)` | Your organization's caches (`tag`, `size`, `last_used`, `versions`) / deletes one and every version of it |

| `create` field | Values |
| --- | --- |
| `size` | `2vcpu`, `4vcpu`, `8vcpu`, `16vcpu` or `32vcpu` |
| `image` | `ubuntu-2404` (default) or `ubuntu-2204` |
| `caches` | Up to 8 of `{ tag, path, size_gb? }`. A tag is 1 to 63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. `size_gb` is 1 to 1000 |
| `idempotencyKey` | 8 to 255 characters. A retried create returns the first runner, with `replayed: true`, instead of a second VM |

In a `finish` result, each cache's `outcome` is `promoting` or `discarding`, with a `reason`. A cache that did not stop cleanly is discarded even with `success: true`. When only the delete failed, `finish` returns `deleted: false` and `code: "delete_failed"` instead of throwing. The runner's TTL still deletes it.

## Build templates

Build a template from an image and a chain of steps.

```ts
import { Template } from "@platinum-dev/sdk";

const image = Template.fromPythonImage("3.12-slim")
  .pipInstall(["fastapi", "uvicorn"])
  .workdir("/app");

await image.build(client, { name: "my-api" });
const sbx = await client.sandboxes.create({ template: "my-api" }, { waitForRunning: true });
```

You can also pass `image` to `sandboxes.create` without a build. Raise `waitTimeoutMs` for the first create, because it builds the image.

| `Template` | Returns |
| --- | --- |
| `fromImage(ref)` | A builder. `fromPythonImage`, `fromNodeImage`, `fromBunImage`, `fromUbuntuImage`, `fromDebianImage` and `fromAlpineImage` take a version |
| `env(key, value)` / `workdir(path)` / `user(user)` | The builder |
| `runCmd(cmd)` / `pipInstall(pkgs)` / `npmInstall(pkgs)` / `aptInstall(pkgs)` | The builder |
| `copy(src, dst, mode?)` / `entrypoint(cmd)` / `readyCmd(cmd)` | The builder |
| `build(client, { name, version?, wait_ms? })` | `{ id, name, state }` once the build ends. `wait_ms: 0` returns at once |

| `client.templates` | Returns |
| --- | --- |
| `list()` | The templates you can use |
| `get(id)` | One template with its build fields |
| `delete(id)` | Nothing. Refused while a sandbox uses it |

See [Templates](../templates.md).

## Spend a secret without holding it

Store a credential that a sandbox can spend but never reads. The proxy writes it into the headers you name, for the hosts you allow.

```ts
await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY}`,
  allow: ["api.example.com"],
  headers: ["authorization"],
});
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["search-api"] });
```

| `client.secrets` | Returns |
| --- | --- |
| `create({ name, value, allow, headers, description?, on_echo? })` | The secret metadata. No method returns the value |
| `list({ limit?, cursor? })` | A page of secrets |
| `get(id)` | The metadata and the live bindings |
| `update(id, patch)` | The metadata |
| `rotate(id, value)` | The metadata. Bound sandboxes keep their bindings |
| `delete(id)` | Revokes every binding and erases the value |
| `bind({ sandbox_id, secret, alias? })` / `unbind(bindingId)` | The binding |

| `sbx.secrets` | Returns |
| --- | --- |
| `list()` | The secrets this sandbox carries, and their state |
| `set(entries)` | The new set. The attached set becomes exactly `entries` |
| `detach(alias)` | The new set |

An entry is a secret name, or `{ secret, alias?, header? }`. Read [Secrets](../secrets.md) before you choose the allowed hosts.

## Call other endpoints

| Method | Returns |
| --- | --- |
| `client.webhooks.create({ url, secret?, events? })` | The webhook, with its signing secret once |
| `client.webhooks.list()` / `update(id, patch)` / `delete(id)` | Webhooks |
| `client.webhooks.test(id)` / `deliveries(id, opts?)` / `retryDelivery(id, deliveryId)` | Deliveries |
| `client.regions.list()` | `[{ region: "eu-west", label: "EU West", gpuAvailable: false }, …]` |
| `client.me()` | `{ orgId, role, userId, orgRole }` |
| `client.health.check()` | `{ status, ts, version, commit }` |
| `client.request(method, path, body?, opts?)` | The parsed response, with the same errors and retries |

Use `client.request` for API keys, the audit log and billing. The [API reference](/docs/api) lists every route. See [Webhooks](../webhooks.md).

## Handle errors and retries

Every error extends `PlatinumError`, with `.status`, `.code` and `.body`. Catch a subclass, or branch on `.code`.

```ts
import { NotFoundError, ConflictError, RateLimitError } from "@platinum-dev/sdk";

try {
  await client.sandboxes.get("sbx_missing");
} catch (e) {
  if (e instanceof NotFoundError) console.log(e.status, e.code);   // 404 "sandbox_not_found"
  else if (e instanceof ConflictError) console.log(e.code);        // e.g. "sandbox_not_running"
  else if (e instanceof RateLimitError) console.log(e.retryAfterSeconds);
  else throw e;
}
```

| Error | When |
| --- | --- |
| `ValidationError` | `400` or `422`: the request is invalid |
| `AuthenticationError` | `401`: the key is missing, invalid or revoked |
| `ForbiddenError` | `403`: the key lacks the scope |
| `NotFoundError` | `404`: the resource does not exist |
| `ConflictError` | `409`: the resource is in the wrong state |
| `RateLimitError` | `429` after the retries ran out. Read `.retryAfterSeconds` |
| `ServerError` | A `5xx` answer |
| `PlatinumTimeoutError` | A client deadline or a wait expired |
| `PlatinumConnectionError` | The connection failed. The cause is on `.cause` |

Volume calls throw subclasses keyed on `.code`. These are `VolumeNotFoundError`, `VolumeExistsError`, `VolumeBusyError` (with `.holders` and `.mounts`), `ReadOnlyMountError`, `QuotaExceededError` (with `.limit` and `.max`), `CommitFailedError` and `VolumeLockedError`. See [Volumes](../volumes.md).

The client retries a request up to `retries` times (default 3), with backoff. It waits for `Retry-After` when the API sends it. These requests are retried:

- a request the API marks as retryable;
- a `429` or `503` answer, on any method;
- a `502` or `504` answer, a timeout or a dropped connection, on `GET`, `HEAD`, `OPTIONS` and `DELETE`;
- a connection that never opened, on any method.

All retries stay inside the request's `timeoutMs`. Set `retries: 0` to turn them off.

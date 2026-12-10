# @platinum-dev/sdk changelog

## 0.10.4

### Fixed
- A create that the API answered with a 503 after it had saved the sandbox or browser is no longer sent again (the
  same change as #4377 on main, in 0.13.2): `sandboxes.create({ expose })` answered `tcp_ports_exhausted` (created
  without its exposures), a create answered `unavailable` after a lost database commit acknowledgement, a browser
  create answered `browser_not_ready`, each re-sent up to `retries` times, made another one. A create POST (sandboxes,
  browsers, volumes, templates, forks, clones, snapshots, backups, keys, webhooks, secrets, browser profiles, signing
  keys, extensions, credentials, worker versions) now sends a 503 again only when the server marked it retryable or
  its code is one the API answers before a create makes anything (`REFUSED_BEFORE_CREATE`: `capacity`, `spawn_busy`,
  `creation_disabled`, `overloaded`…). The API marks a database failure before a sandbox or browser create's COMMIT
  retryable, so those are still re-sent; needs the API release that carries #4377. Other create routes keep re-sending
  `unavailable`.

## 0.10.3

### Changed
- Learned creates for the 0.10 line (the same change as on main, #4371). A `browsers.create()` or `sandboxes.create()`
  that names no region goes to `https://api.platinum.dev` until one such create has answered where they land; later
  ones (same token, any client in the process) go straight to that region's host with the region named, which is where
  the default host would have forwarded them, so the answer is the same. A browser lands in its organization's default
  browser region, a sandbox in its template's (learned per template); sandbox creates with an image, volumes, a pool,
  a runner, GPUs, a parent or an `Idempotency-Key` always go as written. Learned for 10 minutes (1 minute for a token
  that is not a `pt_live_` key). A regional refusal of the region (`region_not_enabled`, unknown region,
  `template_not_resident`) or a connection that never opened sends the create, as written, to the default host once;
  so does a refusal made before anything was created (a 503 `capacity`, `spawn_busy`, `creation_disabled`,
  `overloaded`…, or a 5xx marked retryable), unless `retries: 0`. Any other 5xx stands with no retry anywhere, since
  the create may have been made. Measured on Prod from a us-east caller: a region-less `sandboxes.create()` from a
  us-east template 265.0 → 42.4 ms p50 (n=10); a browser create whose default region is us-east costs 443.2 ms p50
  through the default host and 80.6 ms sent to us-east as a learned create sends it (n=12 each).
  `PLATINUM_REGIONAL_CREATES=0` turns it off.

## 0.10.2

### Changed
- Regional routing for the 0.10 line (the same change as on main after 0.12.0). A call about a sandbox or browser goes straight to the API host of
  the region it lives in (`https://us-east.api.platinum.dev` for us-east) instead of through
  `https://api.platinum.dev`, which forwards it: measured from a US caller, the forward cost +180 ms per
  create, +390 ms per delete and about 70 ms per other call. A create that names a region with a host
  of its own goes there directly; a create naming no region, lists, templates and everything else stay
  on the default host. Where a resource lives is learned per process from the rows the API builds (a
  create's answer, a list's rows, GET or PATCH of the resource: its `api_url`, else its `region`), so a
  client made per call still routes a sandbox another client created. Answers from inside a sandbox
  (files, processes, exec) teach nothing.
- Hosts come only from `GET /v1/regions` (`RegionInfo.api_url`) and a seed, `KNOWN_REGIONAL_HOSTS`
  (exported): the default host or a name under it, on its default port. A row's `api_url` only picks
  among those, and a sandbox handle pins only to one of them while routing is on.
- On only for the default API URL. Any other `apiUrl` keeps every call on it; `regionalRouting: false`
  or `PLATINUM_REGIONAL_ROUTING=0` turns it off (sandbox handles still pin to `api_url`, as in 0.10.1).
- A call a regional host cannot serve goes to the default host once, within the call's deadline: a
  transport failure (the host is then skipped for 5 minutes; the call is resent only if it never reached
  the server or is idempotent), a 5xx without a Platinum error code on an idempotent call unless the
  answer said not to retry, or a 404 saying the sandbox or browser is not on a host the SDK picked from
  its map. A create's 404, a handle's 404 and a client-side timeout stand, and a call the caller's own
  signal ended is neither resent nor retried, nor held against the host.

## 0.10.1

### Fixed
- The npm page linked only to the source repository, which is private, so the link returned 404 for every visitor and the
  page had no link to the docs. `homepage` now points at platinum.dev/docs/sdk/typescript, and the README links to platinum.dev.
- The README gave the default API URL as `http://127.0.0.1:3000`; the client defaults to
  `https://api.platinum.dev`. Its method table now lists `browsers`, `volumes`, `secrets` and `sandbox.events`.

## 0.10.0

### Added
- `client.browsers`: `create`, `list`, `get`, `pause`, `resume`, `cdpUrl` (`{ ttlSeconds, rotate }`)
  and `delete`. A browser is headless Chromium with a persistent profile; connect Playwright or
  Puppeteer to its `cdp_url`, which is a credential.
- `sandbox.events({ limit, before })` pages the sandbox's event timeline (failed starts,
  retries, disk pressure), newest first.

### Changed
- The client retries a request the server refused before doing any work or asked to be
  retried (429, 503, an answer with `Should-Retry: true` or `retryable: true`), with exponential
  backoff and jitter within the request's timeout. `retries` (default 3, `0` disables) is the only knob.

### Added
- `network.residentialProxy` on create and `sbx.updateNetwork()`: `true`, or
  `{ country?: 'us', bypass?: [...] }`. The sandbox's web traffic exits through a residential IP
  of its own, kept while that residential device stays online. `NetworkView.residential_proxy`
  reads it back.
- `share_fallback` for a share `node` mount: `vol.share('node', 'refuse' | 'private')` and
  `sbx.volumes.attach(path, vol, { share: 'node', shareFallback })`. `'refuse'` makes the API
  answer 409 `share_unavailable` (a `ConflictError`) instead of mounting a private copy.
- `VolumeMount.stale` (the volume has a commit the mount did not write and does not show) and
  `VolumeMount.durability` (`'commit'` today).

### Changed
- `process.stream()` ends the same way as the Python SDK for the same frames. A spent reconnect
  budget now throws `PlatinumConnectionError` ("kept dropping …") instead of yielding a quiet
  `end` event; `end` is only the outcome of a `reconnect: false` stream. The default
  `maxReconnects` is 5 (was 10), reset by a connection that delivered output or that the server
  capped after at least 1 s; an instant, empty `end` now spends the budget. A server `error`
  frame still throws `PlatinumError` `process_stream_error`.

### Fixed
- Managed-process `stream()` accepts SSE CRLF and CR line endings as well as LF,
  including CRLF split across reads. Valid streams no longer lose stdout,
  stderr and the terminal exit/error event solely because of their framing.
- A sandbox handle pins itself, and your token, to the server-supplied `api_url` only when it is
  https (http only for loopback or an `http://` API you configured), carries no credentials, and
  sits under the configured API host's parent domain (`api.platinum.dev` ↔ `us-east.api.platinum.dev`).
  Any other value keeps the handle on the configured API, which forwards the call to the owning region.
  Before, a control plane without `PT_PUBLIC_API_URL` made a `http://localhost` client send its token to
  `https://api.platinum.dev`.
- `sandboxes.create(spec, { waitForRunning: true, waitTimeoutMs })` no longer resolves
  with a sandbox that is not `running`. The API holds a wait for at most 60 s; past
  that the SDK now polls until `running` or `waitTimeoutMs` elapses. On the deadline it
  throws `PlatinumTimeoutError` naming the sandbox and its last state; on a failed,
  lost or deleted sandbox it throws `PlatinumError` (`code: 'terminal_state'`) with the
  server's error message. `sandbox.start({ waitForRunning })` and
  `sandbox.stop({ waitForStopped })` behave the same way.
- A waited create/start/stop is bounded by `waitTimeoutMs` in total: each follow-up
  poll is cut at the deadline, so a slow GET cannot stretch the wait past it. The
  `signal` passed to `create` now also stops the follow-up polling (it rejects with
  `PlatinumConnectionError`) instead of resolving once the sandbox is running.
  `waitState` accepts a `signal` too.

### Added
- `sandbox.expose(port, { protocol: 'tcp' })` publishes a raw TCP port (a game
  server, a database, SSH) at `host:public_port`. The result carries `protocol`,
  `host` and `public_port`. A tcp exposure is always public. `expose: [{ port,
  protocol: 'tcp' }]` works on create too. `proxyProtocol: true` hands the guest a PROXY v1
  line with the client address.
- `sandbox.expose(port, { protocol: 'tcp', direct: true })` also opens the port on the
  sandbox's host and returns `direct_host` / `direct_url`: one hop, no control plane in
  the path. The direct address changes if the sandbox moves to another host.

## 0.9.0

### Fixed
- A sandbox handle in another region now sends every call to that region's API.
  `refresh()`, `waitRunning()`, `waitState()` and `delete()` still went to the
  global endpoint: 120-200 ms slower per call from the US, and a 503 for a US fork.

### Added
- `volume.commit()` commits every read/write mount of a volume and returns the head
  commit that holds them all; `volume.waitFor(commitId)` waits until the mounts show it.
  Together they hand files from one sandbox to another without polling.
- Types for `GET /v1/sandboxes/{id}/egress-ip`, a running sandbox's egress address.

## 0.8.0

### Changed
- The default API URL is `https://api.platinum.dev` (was `http://127.0.0.1:3000`).
  `PLATINUM_API_URL` or `PT_API_URL` still override it.
- `sandbox.pause()` returns once the pause has settled (state `stopped`), so a
  `resume()` straight after it no longer 409s. `pause({ waitTimeoutMs })` bounds the wait.
  `waitState('paused')` is accepted and waits for `stopped`.

### Added
- `sandboxes.update(id, { autoResume })` and `sandbox.setAutoResume()`: whether a request
  to an exposed port may wake the sandbox while it is stopped.
- `sandbox.setEnv()`: change env vars after create (`null` removes a key); the new values
  apply at the next cold boot.
- `backupIntervalMin` on create.
- Volume uploads: `files.upload()` retries and paces itself over slow links, takes an
  `AbortSignal`, and `files.uploads()` / `files.cancelUpload()` list and cancel uploads in flight.
- `syncMode` on `volumes.open/create` and `volumes.setSyncMode()` (published 0.7.0 did not send it).
- `files.listPage()`: one page of a listing with its cursor and commit id.
- `Volume.toJSON()`: `JSON.stringify(volume)` gives the wire object.

### Fixed
- `files.write` takes a string, bytes, a Blob or a ReadableStream and throws `TypeError`
  for anything else (a number used to be written as its text).
- `headCommitId` follows `files.write/copy/move/remove`.
- `files.list` reads every page at the first page's commit.
- `volumes.open('vol_…')` of a missing id is a `VolumeNotFoundError`, not a validation error.
- Tags and refs are limited to 63 characters, as on the server; `VolumeCommit.kind` lists the kinds the server sends.
- A truncated volume download is detected and resumed instead of returning short data.
- A temporary volume whose delete is refused while mounted keeps heartbeating, so it is
  not reaped under its mount.

## 0.7.0

### Added
- **Volumes.** `pt.volumes.open/create/get/list/delete/rename/temp/limits` return a
  `Volume` whose `files.list/stat/read/readText/readBytes/write/upload/copy/move/remove`
  work with no sandbox running, plus `history`, `tag`, `untag`, `tags`, `restore`, `fork`
  and `mounts`. `files.upload()` sends only the 1 MiB blocks the server does not already
  have, and `files.write()` switches to it above 64 MiB. Mount at create with
  `volumes: { '/data': vol, '/ref': vol.subdir('/u/42').readOnly() }`, or live with
  `sbx.volumes.attach/detach/list/get`; `sbx.volumes.get(path).commit()` / `.pull()`.
  Typed errors: `VolumeNotFoundError`, `VolumeExistsError`, `VolumeBusyError`
  (`holders`), `QuotaExceededError`, `ReadOnlyMountError`, `CommitFailedError`
  (retried three times before it is thrown).

### Removed
- **`volumes.*`** and every type behind it (`Volume*`, `Juicefs*`, `SharedVolume*`),
  `JuicefsManualRecoveryRequiredError`, the `volume_ids` / `volumes` create fields, and
  the `volumePolicy` option on `fork()` / `clone()`. The volume API they wrapped is
  gone; a new volumes surface replaces it in a later release.

## 0.6.0

### Added
- **Atomic file replace** — `sbx.files.replaceFile(path, body)` writes a temporary file
  in the same directory, fsyncs it, then renames it over the target, so a reader on any
  host sees either the old file or the complete new one, never a partial write. It uses
  its own route, so a control plane that predates it raises
  `AtomicReplaceUnsupportedError` rather than silently doing an ordinary write; a sandbox
  whose agent predates it answers `409 atomic_write_unsupported`.
- **`volumes.getOrCreate(name, spec)`** returns the volume with that name, or creates it
  and waits for the create to finish. A concurrent create that wins the race is returned
  rather than raised.

### Changed
- **Volume mutations no longer need an idempotency key from the caller.** The client
  generates one per call when none is supplied, and never retries a request itself. The
  key a call used is on a failed request's error as `err.idempotencyKey`, and on a
  durability barrier's receipt; pass it back to recover that same request. Supply your
  own key only when a retry must survive a process restart. `volumes.sync.barrier()` no
  longer throws without one.

## 0.5.0

### Added
- **Managed processes** — `sbx.process.*`, a process that outlives the call that started
  it. `start()` returns a `ProcessHandle` in milliseconds; `list()` includes exited
  records still inside the guest's retention window; `get(handle)` reconnects to a
  process started by an earlier run of your program.
  Per handle: `logs({stdoutOffset})` · `stream()` · `stdin`/`closeStdin` · `signal` ·
  `kill` · `resize` · `wait` · `info`.
- `stream()` is an async iterator over the server's SSE tail that **resumes from the
  last offset it saw** when the connection drops or the server hits its per-connection
  cap. Each resume is announced (`reconnect`), and bytes the ring buffer evicted before
  the reader reached them are emitted as a `gap` event in the position the hole occupies
  — never silently concatenated across.
- Output is byte-exact: the SDK asks the API for base64 and decodes it, so `Uint8Array`
  payloads survive output that is not valid UTF-8, with a lossy `*_text` view alongside
  for the common case of printing a log.
- **`signal` on a process record** — the number of the signal that killed the process,
  present only for a signal death (0 is not a killable signal, so absent and 0 would
  mean the same thing). It exists because `exit_code` alone is ambiguous: a SIGTERMed
  process and one that calls `exit(143)` both report 143, and only `signal` separates
  them. On `ManagedProcess`, `ProcessLogs` and the stream's `exit` event. Not to be
  confused with the `AbortSignal` in the option bags.
- `isManagedProcessesUnsupported(err)` — a guest whose in-VM agent predates the feature
  answers 409 `managed_procs_unsupported` on every verb; this identifies it so callers
  can rebuild the template or fall back to `exec()`.
- New exported types: `ManagedProcess`, `ProcessLogs`, `ProcessStreamEvent`,
  `ProcessSignal`, `ProcessSignalName`, `ProcessStartSpec`, `ProcessStartOptions`,
  `ProcessCallOptions`, `ProcessLogsOptions`, `ProcessStreamOptions`,
  `ProcessWaitOptions`, `ProcessStdinResult`, plus the `SandboxProcesses` and
  `ProcessHandle` classes. Nothing existing changed shape.

### Fixed
- The `.d.cts` twins are now discovered from `dist/` instead of a hardcoded list, so a
  new module ships its CJS declaration automatically. A missing twin only ever surfaced
  in a consumer's `require()` build (TS1479), never in this package's own tests.

## 0.4.0

### Fixed
- `expose()` now keeps the local exposed-port cache in sync, so `exposedUrl(port)`
  returns the URL for a port exposed **after** create (and `unexpose()` clears it).
  Previously `exposedUrl()` only saw ports from the inline `expose:` at create, so a
  `expose()` → `exposedUrl()` sequence returned `null`.
- `files.read` / `files.watch` no longer hang on a stalled response body. Both now
  own an `AbortController` + timer that spans the fetch **and** the body read
  (`arrayBuffer()` / the reader loop) — previously the request timer was cleared the
  instant the `Response` was returned, so a server that sent headers then stalled
  hung forever. A timer fire surfaces as `PlatinumTimeoutError`.
- `Template.build()` polls `GET /v1/templates/:id` directly instead of listing every
  template and `.find()`-ing the row (and dropping the extra detail re-fetch). The
  poll sleep is now clamped to the remaining deadline, and a transient 404 on the
  freshly-queued row is tolerated until the wait expires.

### Added
- `request()`, `files.read`, and `files.watch` accept a `signal?: AbortSignal`. A
  caller abort cuts the in-flight request and is surfaced as an abort/
  `PlatinumConnectionError` (never mislabeled as a timeout); aborting `files.watch`
  ends the async generator cleanly.
- `Template.containerRuntime()` adds the complete guest kernel module tree for
  templates that run dockerd or Podman inside a sandbox.

### Removed
- The virtio-fs `share.*` surface (disabled 2026-07-15): dead `ShareEntry` /
  `ShareInfo` / … types dropped and the `files vs share` example removed. Use
  `files.*` for guest file I/O.

## 0.3.0

### Fixed
- Published types compile again under strict consumers: `dist/generated/schema.d.ts`
  ships, relative specifiers carry explicit extensions, no `Buffer` in public types.
- `require()` works (CJS entry `dist/index.cjs` + `dist/index.d.cts` for
  node16/nodenext TypeScript consumers).
- `ExecResult.stdout`/`stderr` are always strings (the agent omits empty fields on
  the wire; they could arrive `undefined` despite the type).
- `runCode` honors `timeoutMs` on the HTTP request (long runs no longer abort at the
  60 s client default).
- `Template.build()` accepts a real `Platinum` instance (it read a nonexistent `.url`
  and fetched `undefined/v1/templates/from-spec`); build logs are now fetched from
  the template detail endpoint.
- `waitRunning({ timeoutMs: 0 })` no longer throws a `TypeError`.
- Runtimes without `process` no longer end up with an empty `apiUrl`.
- `PT_TOKEN` env fallback actually works (the README documented it; the client sent
  `Bearer undefined`).
- Response types match the live wire shapes (`ForkResult.forked_from`, numeric
  `files.stat` mode, full state union incl. `restoring`/`archiving`/`unarchiving`,
  `ShareInfo.max_put_bytes`, …).

### Changed (behavior)
- All failures are now typed: HTTP errors throw `PlatinumError` subclasses
  (`NotFoundError`, `ConflictError`, `RateLimitError`, …) and transport failures
  throw `PlatinumTimeoutError`/`PlatinumConnectionError` instead of raw
  `AbortError`/`TypeError`. `catch (e instanceof PlatinumError)` still catches
  everything.
- `Template.build()` raises `PlatinumTimeoutError` when `wait_ms` expires instead of
  silently returning `{state:'building'}` (the build continues server-side).
- `runCode` omits `lang` unless set, so the sandbox's create-time `language` applies
  (previously always ran python).
- `exec` accepts a plain string command in addition to argv.
- `snapshot()` takes the real API options (`scrub_env`/`clear_tmp`/`clear_ssh_keys`);
  the previous `name` option was silently ignored by the server.

### Added
- Lifecycle: `sandboxes.connect`, `stop`/`start` (server-side wait), `kill`,
  `resize`, `clone`, `listSnapshots`/`deleteSnapshot`, `restore`,
  `restoreFromBackup`, `waitState`.
- Files: `exists`, `find`, `grep`, `replace`, `watch` (async iterator over SSE),
  `delete(recurse)`, per-call timeouts.
- Networking: `expose(port, {public, ttlSeconds})`, `revokeExposeToken`,
  `setEgressPolicy`, `addSshKeys`.
- Observability: `metrics()`, `usage()`.
- Platform: `webhooks.*`, `volumes.*`, `templates.get/delete`,
  `sandboxes.iterate()` auto-pagination.
- Offline unit suite (mocked fetch); live e2e gated behind `PT_E2E=1`.

## 0.2.0

Initial npm release.

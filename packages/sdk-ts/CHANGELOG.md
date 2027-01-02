# @platinum-dev/sdk changelog

## Unreleased

### Added
- `health_cmd` on `apps.create` and `apps.update`: a command that says whether the app is well, in place of its health path. With
  neither (`health_path: null`) it is well while its program runs. `port` is optional with `access_mode: 'none'`.
- `access_mode: 'none'` on `apps.create` and `apps.update`: the app has no address, for a worker, a bot or a database. Its `url`
  is then an empty string.
- `browsers.handoff.start(id, { mode: 'drive' })`: the person's live page also has an address bar and opens and closes tabs.
  The default stays `control`.
- `apps.logs` answers `truncated`: the app printed more than the lines returned.
- `apps.logsSearch` and `apps.logsSummary`: find and count an app's saved lines, also of VMs that are gone. `apps.requests`:
  its visits, how they were answered and how long they waited. `apps.traces` and `apps.trace`: the requests it sent traces of,
  and one step by step. `apps.telemetry`: how long that is kept and how much of the day's room is used.
- `vm` on `apps.logs` and `apps.exec`: which of the app's VMs. Both answers say the VM they are of, and how many more there are.
- `apps.previews`: list the pull requests that have a preview of an app or wait for one (`list`), and deploy one by its
  number (`deploy`). `apps.get` of a preview says which app and pull request it is of (`preview_of`).
- `apps.alerts`: what an app's owner is alerted about and what set an alert off (`list`), change one (`set`), and put one
  back to its default (`reset`).
- `apps.domains.update(id, domainId, { redirect_to })` sends visitors of one hostname of an app to another, `null` ends it;
  `apps.domains.list` shows it.
- `apps.logTargets`: send the log lines of your apps, or of one, to a service of yours (`create`, `update`, `delete`), see how that
  goes (`list`), and send one line now (`test`). The address and the headers can hold a token, so no answer has them.
- `start_cmd` on `apps.create` and `apps.update`: the program an app starts with and its arguments, in place of its image's
  command; `null` goes back to the image's. `apps.get` shows it. An API that cannot set it yet refuses it with a 400, `not available yet`.
- `replicas` on `apps.create` and `apps.update`: how many VMs run an app, 1 to 10. `apps.get` shows it.
- `size` in an app's answer: the CPU, memory and disk each of its VMs gets, also where its owner set none.
- `apps.get` types `vms`, the VMs that serve an app. Each says why it is unhealthy (`detail`).
- `watch_paths` on `apps.create` and `apps.update`: the folders and files that a push has to change to be deployed. `apps.get`
  shows them, and in `skipped_push` the last push that was left out.
- `apps.deployHook`: make the secret address that deploys an app (`create`, which shows its key this once), and remove it
  (`remove`). `apps.get` says when it was made.
- `apps.create` needs no `port` for an app from a git repository: it takes the one its Dockerfile exposes, else 3000.
- `ports` on `apps.create` and `apps.update`: a port beside the main one, by name (`{ admin: 9000 }`). The app answers on it at
  an address of its own, which `apps.get` shows in `port_urls`. `null` takes it off. An API that cannot set it yet refuses it with a 400.
- `autoscale` on `apps.create` and `apps.update`: a range (`{ min, max, cpu }`) in which the platform chooses `replicas` by the app's
  CPU load. `apps.get` shows it, the last change and its reason (`autoscale_last`), and what is in its way now (`autoscale_waits`).
- `username` and `token` on an `image` source of `apps.create`, `apps.update` and `apps.deploy`: the login of a registry that
  asks for one. It is kept while the image stays in its repository, and `token: null` removes it: on `apps.update` also without
  an `image`, which keeps the one the app has and deploys nothing. `apps.get` shows `username`
  and `has_token`, never the token.
- `apps.projects`: `list`, `create`, `get`, `update`, `delete` and `deploy` for apps that belong together. `deploy`
  deploys those that run without a saved edit. `project_id` on `apps.create` and `apps.update` puts an app in a project, and `null` takes it out.
- `start_timeout_minutes` (1 to 15, usually 3) and `release_timeout_minutes` (1 to 30, usually 5) on `apps.create` and `apps.update`:
  how long an app may take to start, and its release command to run. `null` goes back to the usual time. A change deploys nothing: the
  next deploy has it. `waitForLive` waits as long as the release it queued may take, which `wait_ms` of a release says.
- `signal` beside `waitForLive`: ends the wait. The release goes on.

### Changed
- `waitForLive` sends the change once, without waiting, and then asks for its release until that has ended. It held one request
  open for as long as the release took, which a proxy or the client's own fetch ends after a few minutes. What it answers and throws
  is as before, but that an answer with no usable body throws `AppDeploymentNotLiveError` and no longer counts as "nothing queued".

### Fixed
- `apps.list` gives all apps of an organization that has more than 200. It gave the newest 200 and did not say so.
- `apps.metrics` refuses an empty `vm`. It was dropped, and the answer was of all the app's VMs.
- `process.stream()` on a sandbox whose runtime has no processes throws the API's `runtime_capability_unsupported` (501) at
  once. It used to reconnect five times and then say that the stream kept dropping. Other 5xx answers are still retried.

## 0.14.0

### Added
- `client.apps`: create, list, edit, deploy, roll back, stop, start, restart and delete apps (`/v1/apps`), run a command
  in one (`exec`), read their releases, build logs (`deploymentLogs`, by cursor), runtime logs and metrics, cancel a
  release, list the organization's latest releases (`listDeployments`), and manage saved git credentials
  (`apps.connections`, `githubInstall`). An app can sleep when idle (`sleep_after_minutes`) and ask for a password or
  token (`access_mode`, `access_secret`).
  `waitForLive` on create, update, deploy and rollback answers once the queued release has ended
  (`?wait_for_state=live`); one that does not go live (failed, cancelled, superseded, or still under way when the API
  stopped waiting) throws `AppDeploymentNotLiveError` (`release_not_live`).
  An environment value may be a bare string or `{ value, secret }`; an edit also takes `{ keep: true }` and `null`
  (remove), and with `env_mode: 'merge'` changes only the keys it names. Every id is checked before the request is sent,
  as are the env maps (plain objects only: a `Map` would arrive as `{}`, which removes every plain variable). An edit
  that names nothing is refused. A change is sent once and never resent on its own, and no Apps request follows a
  redirect.
- Apps can mount shared volumes (`volumes`), run a command before each release serves (`release_cmd`; an answer that ended
  one says `release_cmd_may_have_run`) and serve hostnames of your own (`apps.domains`).
- `RequestOptions.redirect`: Fetch's redirect mode for one request.

## 0.13.7

### Changed
- A sandbox create from an `image` object that names no region and no template (and nothing else that places it:
  no volume, pool, runtime, Idempotency-Key…) is now a learned create of its own, and it reads `image_create_region`
  from the `GET /v1/me` read the client already makes for template creates (one per token every 10 minutes; the first
  image create waits for it, as a template create does). The API names that field only while it moves such creates
  to the region of the organization's default template (`flags.image_creates_follow_placement`, per organization);
  the client then sends the create itself straight to that region's API host, naming the region, instead of through
  `https://api.platinum.dev` (its exec and delete already followed the sandbox's `api_url`). On Prod from a US-East
  client, create plus first exec took 539 ms with the image sandbox in eu-west, 476 ms when the API forwarded it to
  us-east, and 258 ms when sent straight to us-east (5 rounds each, 2026-12-15). Without the field (the flag off, or
  an API before it) the first image create goes to the default host as before; when its answer shows it landed in
  another region, later ones go there directly. A region learned this way steers for 10 minutes (1 minute for a
  session token), so turning the flag off reaches a client within that time. Off with `PLATINUM_REGIONAL_CREATES=0`,
  `PLATINUM_REGIONAL_ROUTING=0`, `regionalRouting: false`, another `apiUrl`, or a create that names its region.

## 0.13.6

### Changed
- In Node.js 20.16+ / 22.3+, every call of the process goes through one connection pool whose new connections share
  one DNS lookup per host name (kept 30 s), and each call waits one event-loop turn first, so a call made as another
  call's answer arrives goes out on the connection that answer freed. Before, Node's fetch resolved the host name once
  per new connection, through getaddrinfo on libuv's 4-thread pool: a fresh process creating 100 sandboxes at once
  made 102-104 lookups of the same name. On Prod from a US-East client whose resolver keeps no cache, the creates
  reached the API 127-200 ms (p50) after they were released; with this change it is 82-86 ms, with 2 lookups
  (3 runs each, 2026-12-15). A sandbox's first exec after its create also opened a second connection: undici frees a
  connection one event-loop turn after its answer. Through `https://api.platinum.dev`, whose CDN path to the API is
  cold on about half of new connections (390-455 ms to the first byte, against 99-127 ms on a kept one), that first
  exec took 163-415 ms. With this change it is 145-153 ms, on the create's connection.
  - Only where Node's fetch uses undici's default dispatcher: an `Agent` with no options, or undici 8's wrapper of
    one. A proxy, an Agent with options or its own factory, one composed with interceptors, and a dispatcher
    installed later are left alone, as are Bun, Deno and a client given `fetch`.
  - `PLATINUM_HTTP_POOL=0` turns it off.

### Fixed
- `browsers.create({ mode: 'auto' })` sends `mode`. Before, the option was typed but never put in the request body,
  so auto mode stayed off from TypeScript.

## 0.13.5

### Changed
- The `GET /v1/me` read before a fresh client's first region-less create asks every host of the region map at once
  (`https://api.platinum.dev` and `https://us-east.api.platinum.dev` for the hosted API, else the hosts
  `GET /v1/regions` names that the client accepts; no other host gets the token), and the first answer that names
  `create_region` or `browser_create_region` releases the waiting creates. Before, it asked only the default host,
  and from a US-East client that cold read took 227-543 ms where `https://us-east.api.platinum.dev` answers the same
  read in 74 ms (Prod, 2026-12-14), while every create of the burst waited for it. The default host's read is never
  aborted for a regional answer: when it names a region, its answer (what the SDK learned before) replaces what a
  regional host said for the creates after it, since a regional control plane reads a replica that can lag. A failed
  or field-less answer from one host decides nothing; a regional host the read cannot connect to is skipped by the
  creates too; when none answers in time the creates go exactly as before. Still one round of reads per token however
  many creates wait, and off wherever learned creates are off.

## 0.13.4

### Deprecated
- `syncMode` on `volumes.open/create` and `volumes.setSyncMode()`: the API accepts and ignores them. Every new
  volume of that type takes in other mounts' commits on its own.

### Changed
- A fresh client's first burst of creates that name no region goes straight to the region they land in. Before the
  first such create (a browser, or a sandbox naming no template or `pt-base`) the client reads `GET /v1/me` once per
  token, however many creates are waiting, and follows its `create_region` / `browser_create_region` the way learned
  creates follow a create's answer. Before, every create of a burst left before any answer and went through
  `https://api.platinum.dev`: on Prod, 100 concurrent creates of an organization whose sandboxes land in us-east
  waited 2,721 ms at p50 for a control-plane create of 1,241 ms. The read is made once per token every 10 minutes (1
  minute for a session token). The creates wait for it at most 2 s and at most their own timeout, and the wait does not
  use up their retries; a failed or late read, or an API without the fields, leaves them as before. Off with learned
  creates (`PLATINUM_REGIONAL_CREATES=0`, `regionalRouting: false`). Needs the API release that adds the fields.
- `files.write()` of a body over one request (64 MiB, or the `max_bytes` an API's 413 states) sends each part with
  `stream=true`. An API that has it writes the part into the sandbox while it uploads, instead of after the whole
  part arrived: on Dev a 179 MB write's parts took 2.2 s instead of 4.1 s (83 instead of 44 MB/s). An API without it
  ignores the parameter and writes as before. A part is a hidden scratch file that a failed write removes, so a
  part left partly written by a failed upload changes nothing.

## 0.13.3

- Large file writes stream to the sandbox while uploading (`PUT /files?stream=true`), ~1.5x faster for 128 MiB+.

## 0.13.2

A create the API saved and then answered 503 is no longer sent again (#4377): such a create made a second sandbox or
browser, up to `retries` times. A create's 503 is now re-sent only on an explicit retry signal or a code the API
answers before anything is made. Needs the API release that carries #4377: its server half marks a database failure
before a sandbox or browser create's COMMIT retryable, so those creates are still re-sent. (A learned create's 5xx
that may have made something already stood in 0.13.1.) The 0.10 line gets the same change as 0.10.4.

### Fixed
- A create that the API answered with a 503 after it had saved the sandbox or browser was sent again, up to `retries`
  times, each making another one: `sandboxes.create({ expose })` answered `tcp_ports_exhausted` (created without its
  exposures), any create answered `unavailable` after a lost database commit acknowledgement, a browser create
  answered `browser_not_ready`. A create POST (sandboxes, browsers, volumes, templates, forks, clones, snapshots,
  backups, keys, webhooks, secrets, browser profiles, signing keys, extensions, credentials, worker versions) now
  sends a 503 again only when the server marked it retryable or its code is one the API answers before a create makes
  anything (`REFUSED_BEFORE_CREATE`: `capacity`, `spawn_busy`, `creation_disabled`, `overloaded`…). The API now marks
  a database failure that came before a sandbox or browser create's COMMIT as retryable (`retryable: true`,
  `Should-Retry: true`), so those creates are still sent again and succeed; an unmarked `unavailable` on them (a
  COMMIT whose acknowledgement was lost) is not. Other create routes keep re-sending `unavailable` until the API marks
  theirs. Every other request keeps the old rule.

## 0.13.1

Learned creates (#4371): a US caller's `browsers.create()` or `sandboxes.create()` that names no region goes straight
to the region such creates land in, once the client has seen one land, instead of through `https://api.platinum.dev`,
which forwards it. Also the volume S3 credentials and bucket configuration (#4322), resumable and verifiable volume
source syncs (#4325), and the API types of the releases since 0.13.0. The 0.10 line gets learned creates as 0.10.3.

### Added
- Learned creates: with the default URL, a `browsers.create()` or `sandboxes.create()` that names no region goes to
  `https://api.platinum.dev` until one such create has answered where they land; later ones (same token, any client in
  the process) go straight to that region's host with the region named, which is where the default host would have
  forwarded them, so the answer is the same. A browser lands in its organization's default browser region, a sandbox
  in its template's (learned per template); sandbox creates with an image, volumes, a pool, a runner, GPUs, a parent
  or an `Idempotency-Key` always go as written. Learned for 10 minutes (1 minute for a token that is not a `pt_live_`
  key). A regional refusal of the region or a connection that never opened sends the create, as written, to the
  default host once; so does a refusal made before anything was created (a 503 `capacity`, `spawn_busy`,
  `creation_disabled`, `overloaded`…, or a 5xx marked retryable), unless `retries: 0`. Any other 5xx stands with no
  retry anywhere, since the create may have been made. Measured on Prod from a us-east caller: a region-less
  `sandboxes.create()` from a us-east template 265.0 → 42.4 ms p50 (n=10); a browser create whose default region is
  us-east costs 443.2 ms p50 through the default host and 80.6 ms sent to us-east as a learned create sends it (n=12
  each). `PLATINUM_REGIONAL_CREATES=0` turns it off.
- `volumes.s3Credentials({ volume?, prefix?, access?, ttlSeconds?, maxObjectBytes?, contentTypes? })`: credentials for
  the volume S3 API (volumes are buckets, file paths are keys): this API key's own credential for every volume it may
  reach, or, with `volume`, a scoped one for that bucket and `prefix`, `read` or `read-write`, expiring after
  `ttlSeconds` (default 3600, at most 604800). `volumes.s3Config(nameOrId)` / `volumes.setS3Config(nameOrId, config |
  null)` read and replace a volume's bucket configuration: CORS rules, lifecycle rules, upload limits
  (`VolumeS3Config`). (#4322)
- Volume sources (#4325): `vol.syncSource('verify')` compares the volume with its bucket (count, size, MD5 or SHA-256)
  and writes neither; `vol.syncSource('import', { resume: true })` continues the last failed or cancelled import where
  it stopped; `vol.cancelSourceSync()` stops the running sync. A source's credentials take a `sessionToken` (temporary
  credentials), and a `custom` endpoint may carry the path its S3 API is served under. `VolumeSourceRun` gains
  `scanned` / `scanned_bytes`, `resumable` and a verify run's `summary`; its `state` can be `canceled`, a source's
  `verifying`.

### Changed
- API types (`src/generated/schema.d.ts`): `cdp_url_direct` on a browser's CDP URL and `url_direct` on a sandbox's
  exposures, for an organization with direct routing (#4313); the ptfs symlink and chmod/mtime routes and versions in
  shared-volume file listings (#4318); request and response schemas for the public endpoints that lacked them (#4359).

## 0.13.0

Regional routing (#4266): a call about a us-east sandbox or browser goes straight to `https://us-east.api.platinum.dev`
instead of through `https://api.platinum.dev`, which forwards it. Measured on Prod from a us-east caller, p50 with a
client made per call (0.12.0 → 0.13.0): `sandboxes.get(id)` 356 → 20 ms, `sandboxes.delete(id)` 299 → 88 ms,
`sandboxes.create({ region: 'us-east' })` 800 → 566 ms, `browsers.delete(id)` 230 → 18 ms. It reads each region's host
from `GET /v1/regions` (`api_url`, served from the release that carries #4266) and starts from `KNOWN_REGIONAL_HOSTS`.
The 0.10 line gets the same change as 0.10.2. Also in this release: CI runners, the OIDC key exchange, hard lifetimes,
volume retention and redaction, sandboxes from snapshots, and the two fixes below.

### Added
- Regional routing: with the default URL (`https://api.platinum.dev`), a create that names a region with its own API
  host goes to that host (`us-east` → `https://us-east.api.platinum.dev`), and every later call about that sandbox or
  browser, by handle or by bare id, from any client in the process, goes to the host of the region it lives in
  instead of through the default host, which forwards it. A call that host cannot serve goes to the default host once.
  Off for any other `apiUrl`; `regionalRouting: false` or `PLATINUM_REGIONAL_ROUTING=0` turns it off,
  `regionalRouting: true` turns it on for another URL. `RegionInfo.api_url` (from `GET /v1/regions`) names each
  region's host; `KNOWN_REGIONAL_HOSTS` is the map the client starts from.
- `runners.create({ size, image?, caches?, ttl_seconds? })` creates a CI runner VM and returns its id, deadline, cache
  forks and a sandbox handle to run commands with; `{ idempotencyKey }` makes a retried create return the first runner
  (`replayed: true`). `runners.finish(id, { success })` keeps or drops its cache writes, deletes it and returns each
  cache's `outcome`; a finish whose only failure was the delete returns `deleted: false` instead of throwing.
  `runners.delete(id)`; `runners.caches.list()` / `runners.caches.delete(tag)`. Cache tags, cache counts, `size_gb` and
  `ttl_seconds` are checked against the API's own limits (`CACHE_TAG_PATTERN`, `MAX_CACHES_PER_RUNNER`,
  `CACHE_SIZE_GB_MAX`, `TTL_MIN_SECONDS`/`TTL_MAX_SECONDS`) before a request is sent.
- `auth.oidcExchange(jwt, { org_id? })` trades a CI job's OIDC token for a short-lived key (sent without the client's
  key), and `Platinum.fromOidc(jwt, { org_id? })` returns a client holding it. `org_id` picks the organization when the
  token matches trusts of more than one.
- `SandboxState.expires_at`: the deadline of a sandbox with a hard lifetime.
- `sandboxes.create({ ttl_seconds })` and `sandboxes.update(id, { ttl_seconds })`: a hard lifetime, after which the
  sandbox is deleted.
- `VolumeData.retention` and `VolumeRetention`: a block volume's own history retention, `{ mode: 'never_expire' }` (optional
  `max_stored_bytes`) or `{ mode: 'window', days, keep_last }`, null for the default policy. `volumes.create(name, { retention })`
  and `volumes.open(name, { retention })` set it on a new volume (an open of an existing volume with another one is a 409
  `retention_mismatch`); `volumes.setRetention(nameOrId, retention | null)` changes it. A `403 quota_exceeded` with
  `limit: "stored_bytes"` on a `never_expire` volume names the way out; when its `max_stored_bytes` holds the budget
  down and the budget without it takes the write, `QuotaExceededError.maxWithoutMaxStoredBytes` (the body's
  `max_without_max_stored_bytes`) is that budget.
- `files.upload(fill, { base_id })` lands the upload only with that commit as its parent, on the volume's head: another
  write that landed first raises a `ConflictError` (`head_moved`) and nothing changes. It is never merged. An API that does
  not echo `base_id` in its plan answer is refused with `base_id_unsupported` and the plan is cancelled. It needs an
  upload of one plan (10,000 files).
- `volume.redact(commits, { reason, dryRun?, confirmDataLoss? })` removes, for good, the content block volume versions added
  or changed; every other version reads as before. `dryRun: true` returns the plan and changes nothing. A kept version that
  still serves the content is a 409 `content_still_live` naming it and the path. A named version that changed only content
  its base already serves is a 422 `nothing_to_redact` naming `added_by`, the version to add. `volume.redaction(id)` reads a
  redaction back (`VolumeRedaction`). `VolumeCommit.redacted_at` marks a redacted version's tombstone; every other read of it is a
  410 `version_redacted`.
- `client.sandboxes.fromSnapshot(snapshotId, { waitForRunning })`: a new sandbox from one of your organization's
  snapshots (`POST /v1/sandboxes/from-snapshot`). With durable snapshots on for the organization it also works after the
  snapshot's sandbox was deleted. `client.snapshots.get(id)` and `client.snapshots.delete(id)` find and delete a
  snapshot by its id alone. Needs an API with these routes.

### Fixed
- `sbx.files.write()` writes a file of any size. A body over 64 MiB (`FILE_WRITE_PART_BYTES`) failed on the hosted API
  with an HTML 413 from the edge, which refuses a request over 100 MB, and a body over a control plane's own per-write
  limit failed with a JSON 413. Such a body now goes up in parts, up to four at a time, to hidden files next to the path,
  and one exec joins them: in place for a plain write (the file keeps its inode and mode), or into a temp file that is
  flushed and renamed for `atomic: true`. The parts are removed on failure.
- `sandbox.resume()` returns once the sandbox is `running` (default wait 30 s, `{ waitTimeoutMs }` to change it), as
  `pause()` returns once it is `stopped`. It used to return as soon as the API accepted the resume, so a command sent
  right after it got `409 sandbox_not_running`. Restoring an archived sandbox can take longer than 30 s: pass a
  larger `{ waitTimeoutMs }`.

## 0.12.0

The client for the API as main serves it from b1cc11a2c (2026-12-06), the release that follows 2fbe8a4ff. 0.11.0 lacked everything below: it drops `start_url`, `captcha` and the `saveProfile` options without a word.

### Added
- `browsers.create({ captcha: { solve: 'auto' | 'manual' | 'off', max_solves, max_spend_usd } })`: the browser solves
  CAPTCHAs (each success billed, failures free); `browsers.captcha.solve(id, { type, action })` solves what is open now and
  `browsers.captcha.get(id)` reports what it solved, passed and spent. Granted per organization. `solve_captchas: true`
  clicks Cloudflare Turnstile checkboxes.
- `browsers.create({ mode: 'auto' })`: the browser picks what the create leaves out (its egress, CAPTCHA solving) and
  moves to the residential exit when a site blocks it; a browser carries `mode` and `auto`. Granted per organization.
- The managed proxy takes a `state`, `city`, `asn`, `network: 'residential' | 'mobile'` and `strict_target`; a browser's
  `proxy` reads `exit_city`, `exit_region`, `exit_asn` and `exit_in_target`.
- `browsers.credentials.create|list|get|update|delete` (write-only usernames, passwords and TOTP secrets),
  `browsers.create({ credentials })`, `browsers.login(id, { credential })`, `browsers.attachCredentials(id, names)` and
  `browsers.detachCredential(id, credential)`.
- `browsers.extensions.upload|list|get|delete` (a CRX or a zip, manifest_version 3) and `browsers.create({ extensions })`.
- `browsers.liveUrl(id, { mode: 'drive' })` also opens, closes and moves tabs; `allowed_origins` and `allow_subdomains`
  keep the pages on those origins while the link is connected.
- `browsers.events(id)` and `browsers.allEvents()`: browser lifecycle events of the last 7 days.
- Full profiles: `browsers.profiles.versions(id)`, `rollback`, `releaseLease`, the archive download and upload, and
  `saveProfile(id, profileId, { format: 'full', serviceWorkerCache })`, which saves the whole profile directory.
- `browsers.create({ profile_id, persist: true })` makes the browser save itself into the profile at every stop (pause,
  delete, the idle timeout, `max_duration_minutes`), holding the profile as `exclusive` does. A browser carries `profile_id`, `persist`,
  `last_persist_at` and `last_persist_error`. `browsers.loadProfile(id, profileId)` loads a profile into a running browser,
  replacing what it stores. `browsers.delete` waits as long as `pause`, since a persist browser saves first.
- `browsers.profiles.create(name | null, { external_id })`: your own id for a profile, unique in the organization. A create
  that names one the organization already has returns that profile as it is (`created: false`), so a retry never makes a
  second one. `profiles.list({ external_id })`, `profiles.findByExternalId(id)` and `profiles.update(id, { external_id })`
  (`null` clears it). `BrowserProfile` gains `external_id` and, on a create that named one, `created`. Needs the
  organization's browserAccounts grant (403 `browser_accounts_not_enabled` without it).
- `browsers.create({ profile_id, exclusive: true })`: the browser holds the profile until it is deleted; any other
  create from it answers 409 `profile_in_use` with the holder's `browser_id`. `BrowserProfile.exclusive_browser_id`
  names the holder, and `BrowserUsage.final` says a deleted browser's usage no longer changes. Same grant.
- `browsers.profiles.usage(id)`: what the browsers started from a profile sent (`BrowserProfileUsage`: `browsers`,
  `egress_bytes`, `residential_bytes`, `estimated_cost_usd`), this region's, deleted ones included. Same grant.
- `browsers.create({ start_url })`: the start tab opens an http(s) URL before `create` resolves, which it does once the
  navigation committed. A navigation that fails fails the create (422 `start_url_failed`).
- `browsers.saveProfile(id, profileId, { requireOrigins, minCookies })`: a guarded save. A browser whose cookie jar is
  short of them is refused with a `ConflictError` (`profile_save_refused`, `missing_origins` on its body) and the
  profile keeps what it had.
- `browsers.downloads.list|read|delete` reach the files a browser's pages downloaded (kept by the browser itself, through
  pause and resume); `browsers.uploads.create|list|delete` put files into a browser for a page to upload, each with its
  `path` there; `browsers.setFileInput(cdp, selector, paths)` sets those paths on a file input over a CDP session you hold.
- `browsers.create({ record: true })` records the tab the agent is on as an H.264 MP4 while the browser runs;
  `browsers.recordings.list|get|delete` list a browser's recordings, give one with its MP4 `url`, and delete one.
  `browsers.create({ viewport: { width, height } })` sets a headless browser's page viewport.
- `browsers.extensions.upload|list|get|delete` manage your organization's Chrome extensions (a CRX or a zip, manifest_version 3,
  at most 10 MiB), and `browsers.create({ extensions: [id] })` loads up to 5 into a browser. A browser carries `extensions`.

## 0.11.0

The client as the API on api.platinum.dev serves it on 2026-12-04 (commit 448caa576). 0.10.1 lacked everything below.

### Added
- A live link of a headful browser carries `screen_url`: its whole screen as RFB (VNC) in a WebSocket, for noVNC or any
  RFB 3.8 client, pixels only. `null` for a headless browser, for a drive link, and while display streaming
  (early access) is off for the organization.
- A saved profile carries `fingerprint` (`{ platform }`, or null until a browser saves into it): the machine it is pinned to,
  which every browser started from it presents unless `create({ fingerprint: { platform } })` names another.
  `browsers.limits()` carries `default_platform`, what a create presents when neither it nor its profile names a platform.
- `volumes.open(name, { type })` opens or creates a volume of the given type (`'sharedfs'` or `'block'`), sent as `create`
  sends it. An existing volume opens as it is: `type` is ignored, so check `volume.type`.
- `files.upload()` takes `up.remove(path)`: the upload's commit removes the path before it writes the upload's files and
  folders, so a rename plus an edit is one commit. A folder goes with its contents. A path the volume lacks refuses the
  commit (`409 path_not_found`) and nothing changes. An API that does not confirm the removes in its plan answer is
  refused with a `ConflictError` (`removes_unsupported`) and the plan is cancelled.
- Browsers: console events are off by default. Pages cannot tell a CDP client is attached, and the page's console calls and
  uncaught errors no longer reach Playwright's and Puppeteer's `page.on('console')` and `page.on('pageerror')`.
  `browsers.create({ console_events: true })` turns them on; pages can then tell a client is attached. The create's answer
  carries `console_events`.
- `browsers.create({ proxy: { type: 'managed', state, city, asn, network } })` targets the residential exit by ISO 3166-2
  state, city, autonomous system number, or the mobile pool, where the deployment's providers serve it (400
  `residential_targeting_unsupported` otherwise). A targeted proxy's read carries `exit_city`, `exit_region`,
  `exit_asn` and `exit_in_target`. An exit in another network than `asn` fails the create (502
  `proxy_exit_asn_mismatch`); `strict_target: true` fails one outside the state or city (502 `proxy_exit_outside_target`).
- `browsers.profiles.create|list|get|update|delete|upload|download` (a Playwright `storageState`), `browsers.saveProfile(id,
  profileId)` and `browsers.create({ profile_id })`: saved cookies and localStorage that a new browser starts with.
  `BrowserStatus` gains `unresponsive`.
- `browsers.create({ fingerprint, proxy })`: `fingerprint` sets `country`, `timezone`, `locale` and `platform` (or `false`
  for none); `proxy` is your own (`{ server, username, password }`) or the managed residential one
  (`{ type: 'managed', country }`). A browser carries `proxy` (exit IP, country, timezone, locale; never the credentials).
  `web_bot_auth: true` signs every request under the platform key.
- `browsers.limits()`: running browsers against what the organization's pool fits, the default idle timeout and the
  longest `max_duration_minutes`. `browsers.get(id)` carries `usage`: running time, bytes and an estimated cost so far.
- `client.volumes.create(name, { type: 'block' | 'sharedfs', source })`, `volume.type`, and a connected bucket per
  volume: `connectSource`, `source`, `testSource`, `syncSource`, `sourceRuns`, `disconnectSource`
  (`client.volumes.testSource(source)` checks one before a create).
- Secrets placeholder mode: `client.secrets.create({ name, value, allow, mode: 'placeholder' })`; `env` on an attach entry
  names the variable that holds the `pt_secret_…` placeholder.
- `sandbox.createKey|listKeys|revokeKey`: an API key confined to the sandbox and its direct children, so each level of
  an agent tree gets its own, narrower key.
- `sandbox.runCode(code, { context, reset })` runs in a named Python interpreter that keeps its state between calls; the
  result carries `results` and `exception`.
- `exec`, `sh` and `runCode` take `resume: true`, which starts a stopped or archived sandbox first instead of a 409
  `sandbox_not_running`.
- `sandbox.stop({ memory: 'discard' })` stops without a memory image, so the next start cold-boots the kept disk. A
  waited stop carries `memory_saved`.
- `sandbox.getBlockedConnections()` lists the egress the sandbox's policy denied. An egress policy set on a stopped
  sandbox answers `pending: true` and applies at its next start (`applied_at`).
- `Template.stateful(when?, env?)` builds a stateful template from code.
- `client.health.check()` reports the API's `version` and `commit`.
- A Worker's Wrangler config may set `limits` (`cpu_ms` up to 300000, `subrequests` up to 10000000) and
  `compatibility_flags`; the deploy writes them into the manifest and refuses values out of range.
- A browser carries `started_in_ms`: how long its create took, from the request to taking CDP connections (null while it
  starts, or when it never became ready).
- `browsers.liveUrl(id, { mode: 'drive' })`: a live link that also opens, closes and moves tabs on the public web (an
  address, back, forward, stop). `view` and `control` are unchanged.
- `POST /v1/browsers/{id}/handoff/complete` takes `handoff_id` (in the generated types): it ends only that handoff.
- `browsers.signingKeys.create|list|get|rotate|delete` manage your organization's own Web Bot Auth keys (Ed25519, generated or
  uploaded, never returned), and `browsers.create({ web_bot_auth: { key_id } })` signs with one. A browser carries
  `web_bot_auth_key_id`.
- `browsers.create({ cdp_access: 'restricted' })` creates a browser whose CDP clients can drive pages but cannot read its
  cookies, request bodies or files. The create's answer carries `cdp_access`.
- `browsers.liveUrl(id, { mode })` mints a live link (`url` to show or embed, `cdp_url` for your own viewer) that only
  watches (`view`) or also sends input (`control`); `browsers.revokeLiveUrl` cuts one off. `browsers.handoff.start|get|complete`
  hands the browser to a person and holds the agent's input until it ends.
- `browsers.create({ headful: true })` creates a headful browser: a real Chromium window on a virtual 1920x1080 display, with a
  desktop font set and WebGL, instead of headless Chromium. A browser carries `headful`.
- `VolumeCommit` carries `on_behalf_of` (`{ kind, id, label }`) and `message`: who a REST write, upload, copy, move,
  removal, new folder or restore was made for and why, as the request named them (null otherwise). The SDK's own file
  and restore calls do not send them yet.
- `browsers.create({ metadata })` and `browsers.profiles.create(name, { metadata })` tag a browser or a saved profile with
  string pairs that reads return; `browsers.list({ metadata })` and `browsers.profiles.list({ metadata })` keep the rows that
  carry every pair. A browser and a profile carry `metadata`.
- `browsers.profiles.create(name, { exportable: false })` and `browsers.profiles.update(id, { exportable: false })` make a
  sealed profile: it loads and saves, and `download` is refused with 403 `profile_sealed`. A profile carries `exportable`.
  `browsers.profiles.update(id, { metadata })` replaces a profile's metadata.
- Full browser profiles: `browsers.profiles.create(name, { format: 'full' })` and
  `browsers.saveProfile(id, profileId, { format: 'full' })` keep a browser's whole Chromium profile directory as versions
  (the save restarts its Chromium: `chromium_restarted`). `browsers.profiles.uploadArchive`, `downloadArchive`, `versions` and
  `rollback`. A profile carries `format` and `archive`.
- `browsers.create({ max_duration_minutes: 60, on_expire: 'delete' })` caps how long a browser runs in one go: at
  `expires_at` the server pauses it, or deletes it with `on_expire: 'delete'`. A browser carries `max_duration_minutes`,
  `on_expire` and `expires_at`.
- `browsers.limits()` carries `prices`: the dollars per GiB the managed (residential) proxy bills now,
  `residential_gib_usd`, and egress, `egress_gib_usd`, which the proxy's bytes pay on top.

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

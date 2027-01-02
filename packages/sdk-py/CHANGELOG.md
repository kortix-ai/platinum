# platinum-sdk changelog

## Unreleased

### Added
- `browsers.handoff.start(id, mode="drive")`: the person's live page also has an address bar and opens and closes tabs.
  The default stays `control`.
- `client.apps` (sync and `platinum.aio`), the names of the TypeScript SDK: `list`, `get`, `create`, `update`, `delete`,
  `deploy`, `rollback`, `stop`, `start`, `restart`, `list_deployments`, `deployments`, `get_deployment`,
  `deployment_logs`, `cancel_deployment`. `wait_for_live=True` answers once the release has ended, and raises
  `AppDeploymentNotLiveError` with the release when it did not go live. Apps are in preview, turned on per organization.
- `client.apps.exec`, `logs` and `metrics`: run a command in an app's live VM, and read its output, CPU, memory and disk.
- `client.apps.logs_search` and `logs_summary`: find and count an app's saved lines, also of VMs that are gone. `requests`: its
  visits, how they were answered and how long they waited. `traces` and `trace`: the requests it sent traces of, and one step
  by step. `telemetry`: how long that is kept and how much of the day's room is used. `exec` and `logs` take `vm`: which VM.
- `client.apps.domains` (`list`, `add`, `verify`, `remove`), `client.apps.connections` (`list`, `create`, `delete`, `repos`) and
  `client.apps.github_install`: hostnames of your own, and saved git credentials.
- `client.apps.previews` (`list`, `deploy`): the previews of an app's pull requests.
- `client.apps.alerts` (`list`, `set`, `reset`): what an app's owner is alerted about, from which value on and how they are told.
- `client.apps.log_targets` (`list`, `create`, `update`, `delete`, `test`): send the log lines of your apps, or of one, to a service of
  yours, and see how that goes. The address and the headers can hold a token, so no answer has them.
- `ports` on `client.apps.create` and `update`: a port beside the main one, by name (`{"admin": 9000}`). The app answers on it at
  an address of its own, which `get` shows in `port_urls`. `None` takes it off. An API that cannot set it yet refuses it with a 400.

### Fixed
- `volumes.detach` on a sandbox (sync and `platinum.aio`) returns once the volume is out of it. A detach that took longer
  than 20 s, as with much left to save, returned `{"commit": None}` while it was still running, also when it failed later.
  It now waits for up to 15 minutes (`timeout`), names the commit the detach made (`None` when that cannot be told), and
  raises what a failed detach answers (`VolumeBusyError`). If the sandbox started again meanwhile it raises a
  `ConflictError` (`detach_interrupted`) and leaves the new mount alone. While the mount is `lost` (its host does not
  answer) it waits and sends nothing. The answer carries the API's `note` when it has one.
- `platinum.inspect_ai`: a command that ended right after its start could be reported as timed out, once its whole
  `timeout` had passed.

## 0.12.0

Framework integrations for Inspect AI, smolagents and the Deep Agents CLI (#4849), plus the API models of the releases since 0.11.1 (GPU types, coding agents in a sandbox, the public volume API). Every server feature this release calls is in Production at c5eb5e300.

### Added
- `platinum.inspect_ai`: the `platinum` sandbox environment for Inspect AI (extra `inspect-ai`), registered through
  Inspect's `inspect_ai` entry point. One sandbox per sample, from `pt-base`, a template, an inline image or a
  one-service compose file (its Dockerfile translated into template steps); `network_mode: none` or
  `allow_internet_access=False` cuts egress; `inspect sandbox cleanup platinum` deletes what it made. Passes Inspect's
  provider self-check as root and as a non-root user.
- `platinum.smolagents.PlatinumExecutor`: a remote Python executor for smolagents' `CodeAgent`
  (`CodeAgent(..., executor=PlatinumExecutor())`, extra `smolagents`), running the agent's code in a code context
  of one sandbox; also declared under the `smolagents.executors` entry point proposed in huggingface/smolagents#2722.
- `platinum.deepagents.PlatinumSandboxProvider`: the `platinum` provider of the Deep Agents CLI, registered under the
  `deepagents_code.sandbox_providers` entry point (`dcode --sandbox platinum`).

### Deprecated
- `sync_mode` on `volumes.open/create` and `volumes.set_sync_mode()`: the API accepts and ignores them. Every new
  volume of that type takes in other mounts' commits on its own.

## 0.11.1

A create the API saved and then answered 503 is no longer sent again (#4377), as in the TypeScript SDK 0.13.2. Needs
the API release that carries #4377 (its server half marks a database failure before a create's COMMIT retryable, so
those creates are still re-sent). Also the volume S3 credentials and bucket configuration (#4322) and the API models
of the releases since 0.11.0.

### Added
- `volumes.s3_credentials(volume=, prefix=, access=, ttl_seconds=, max_object_bytes=, content_types=)`: credentials
  for the volume S3 API (volumes are buckets, file paths are keys): this API key's own credential, or, with `volume`,
  a scoped one for that bucket and `prefix`; `volumes.s3_config(name_or_id)` / `volumes.set_s3_config(name_or_id,
  config)` read and replace a volume's CORS, lifecycle and upload limits. In `platinum` and `platinum.aio`. (#4322)

### Changed
- API models (`platinum._generated.models`): volume source runs `verify` / `canceled`, `scanned`, `scanned_bytes`,
  `resumable`, `summary`, a source's `verifying` state, `session_token` and a `custom` endpoint's path (#4325);
  `cdp_url_direct` / `url_direct` for an organization with direct routing (#4313); file `version` and the ptfs symlink
  and attribute answers of shared volumes (#4318).

### Fixed
- A create that the API answered with a 503 after it had saved the sandbox or browser was sent again, up to `retries`
  times, each making another one: `sandboxes.create(expose=...)` answered `tcp_ports_exhausted` (created without its
  exposures), any create answered `unavailable` after a lost database commit acknowledgement, a browser create
  answered `browser_not_ready`. A create POST (sandboxes, browsers, volumes, templates, forks, clones, snapshots,
  backups, keys, webhooks, secrets, browser profiles, signing keys, extensions, credentials, worker versions) now
  sends a 503 again only when the server marked it retryable or its code is one the API answers before a create makes
  anything (`platinum._retry.REFUSED_BEFORE_CREATE`: `capacity`, `spawn_busy`, `creation_disabled`, `overloaded`…).
  The API now marks a database failure that came before a sandbox or browser create's COMMIT as retryable (`retryable:
  true`, `Should-Retry: true`), so those creates are still sent again and succeed; an unmarked `unavailable` on them
  (a COMMIT whose acknowledgement was lost) is not. Other create routes keep re-sending `unavailable` until the API
  marks theirs. Every other request keeps the old rule.

## 0.11.0

Regional routing (#4266), in `platinum` and `platinum.aio`: a call about a us-east sandbox or browser goes straight to
`https://us-east.api.platinum.dev` instead of through `https://api.platinum.dev`, which forwards it (on Prod from a
us-east caller the TypeScript twin measured `get` by id 356 → 20 ms, `delete` by id 299 → 88 ms, a us-east create
800 → 566 ms, p50). It reads each region's host from `regions.list()` (`api_url`, served from the release that carries
#4266) and starts from `KNOWN_REGIONAL_HOSTS`. Also in this release: CI runners, the OIDC key exchange, hard lifetimes,
volume retention and redaction, sandboxes from snapshots, and the two fixes below.

### Added
- Regional routing: with the default `api_url` (`https://api.platinum.dev`), a create that names a region with its own
  API host (`us-east`) goes straight to it, and every later call about that sandbox or browser by id goes there too,
  instead of through the default host, which forwards it (+180 ms per create, +390 ms per delete, ~70 ms per other
  call for a US caller). Hosts come from the API (`api_url` on `regions.list()` rows and on sandbox rows), seeded with
  `KNOWN_REGIONAL_HOSTS`; resources are remembered per process (from creates, lists and GET/PATCH of the resource),
  so a client made per call routes them too. A regional host that cannot be reached, an edge 5xx on an idempotent
  call, or a 404 for the resource sends the call to the default host once. `regional_routing=False` or `PLATINUM_REGIONAL_ROUTING=0` turns it off; a custom `api_url` turns it off
  unless `regional_routing=True`. `Platinum` and `AsyncPlatinum`.
- `runners.create(size=, image=, caches=, ttl_seconds=)` creates a CI runner VM and returns a `Runner` (id, deadline,
  cache forks and a sandbox handle); `idempotency_key=` makes a retried create return the first runner (`replayed`
  True). `runners.finish(id, success=)` keeps or drops its cache writes, deletes it and returns each cache's `outcome`;
  a finish whose only failure was the delete returns `deleted` False instead of raising. `runners.delete(id)`;
  `runners.caches.list()` / `runners.caches.delete(tag)`. Cache tags, cache counts, `size_gb` and `ttl_seconds` are
  checked against the API's own limits (`CACHE_TAG_PATTERN`, `MAX_CACHES_PER_RUNNER`, `CACHE_SIZE_GB_MAX`,
  `TTL_MIN_SECONDS`/`TTL_MAX_SECONDS`) before a request is sent. The async client has the same methods.
- `auth.oidc_exchange(jwt, org_id=None)` trades a CI job's OIDC token for a short-lived key (sent without the client's
  key), and `Platinum.from_oidc(jwt, org_id=None)` / `AsyncPlatinum.from_oidc(...)` return a client holding it.
  `org_id` picks the organization when the token matches trusts of more than one.
- `sandboxes.create(ttl_seconds=)` and `sandboxes.update(id, ttl_seconds=)`: a hard lifetime, after which the sandbox is
  deleted.
- `Volume.retention`: a block volume's own history retention, `{"mode": "never_expire"}` (optional `max_stored_bytes`)
  or `{"mode": "window", "days": D, "keep_last": K}`, `None` for the default policy. `volumes.create(name, retention=...)`
  and `volumes.open(name, retention=...)` set it on a new volume (an open of an existing volume with another one is a
  409 `retention_mismatch`); `volumes.set_retention(name_or_id, retention)` changes it, `None` included. The same on
  `AsyncPlatinum`. A `403 quota_exceeded` with `limit: "stored_bytes"` on a `never_expire` volume names the way out;
  when its `max_stored_bytes` holds the budget down and the budget without it takes the write, the error body's
  `max_without_max_stored_bytes` is that budget.
- `files.upload(..., base_id=...)` lands the upload only with that commit as its parent, on the volume's head: another
  write that landed first raises a `ConflictError` (`head_moved`) and nothing changes. It is never merged. An API that does
  not echo `base_id` in its plan answer is refused with `base_id_unsupported` and the plan is cancelled. It needs an
  upload of one plan (10,000 files). The async client takes it too.
- `Volume.redact(commits, reason=..., dry_run=False, confirm_data_loss=False)` removes, for good, the content block volume
  versions added or changed; every other version reads as before. `dry_run=True` returns the plan and changes nothing. A
  kept version that still serves the content raises a 409 `content_still_live` naming it and the path. A named version
  that changed only content its base already serves raises a 422 `nothing_to_redact` naming `added_by`, the version to
  add. `Volume.redaction(id)` reads a redaction back. A commit carries `redacted_at` on a redacted version's tombstone; every
  other read of it is a 410 `version_redacted`. The async client has the same.
- `client.sandboxes.from_snapshot(snapshot_id, wait_for_running=True)`: a new sandbox from one of your organization's
  snapshots (`POST /v1/sandboxes/from-snapshot`). With durable snapshots on for the organization it also works after the
  snapshot's sandbox was deleted. `client.snapshots.get(id)` and `client.snapshots.delete(id)` find and delete a
  snapshot by its id alone, in `platinum` and `platinum.aio`. Needs an API with these routes.

### Fixed
- `sbx.files.write()` writes a file of any size, in `platinum` and `platinum.aio`. A body over 64 MiB
  (`FILE_WRITE_PART_BYTES`) failed on the hosted API with an HTML 413 from the edge, which refuses a request over 100 MB,
  and a body over a control plane's own per-write limit failed with a JSON 413. Such a body now goes up in parts, up to
  four at a time, to hidden files next to the path, and one exec joins them: in place for a plain write (the file keeps its
  inode and mode), or into a temp file that is flushed and renamed for `atomic=True`. The parts are removed on failure.
- `sandbox.resume()` returns once the sandbox is `running` (default wait 30 s, `wait_timeout_ms=` to change it), as
  `pause()` returns once it is `stopped`, in `platinum` and `platinum.aio`. It used to return as soon as the API accepted
  the resume, so a command sent right after it got `409 sandbox_not_running`. Restoring an archived sandbox can take
  longer than 30 s: pass a larger `wait_timeout_ms`.

## 0.10.0

The client for the API as main serves it from b1cc11a2c (2026-12-06), the release that follows 2fbe8a4ff. 0.9.0 lacked everything below: it raises TypeError on `start_url`, `captcha` and the `save_profile` options.

### Added
- `browsers.create(captcha={"solve": "auto" | "manual" | "off", "max_solves": n, "max_spend_usd": x})`: the browser
  solves CAPTCHAs (each success billed, failures free); `browsers.captcha_solve(browser_id)` solves what is open now and
  `browsers.captcha(browser_id)` reports what it solved, passed and spent. Granted per organization.
  `solve_captchas=True` clicks Cloudflare Turnstile checkboxes.
- `browsers.create(mode="auto")`: the browser picks what the create leaves out (its egress, CAPTCHA solving) and moves to
  the residential exit when a site blocks it. Granted per organization.
- The managed proxy takes a `state`, `city`, `asn`, `network` (`residential` or `mobile`) and `strict_target`.
- `browsers.credentials.create|list|get|update|delete`, `browsers.create(credentials=[...])`, `browsers.login`,
  `browsers.attach_credentials` and `browsers.detach_credential`.
- `browsers.extensions.upload|list|get|delete` and `browsers.create(extensions=[...])`.
- `browsers.events(browser_id)` and `browsers.all_events()`: browser lifecycle events of the last 7 days.
- Full profiles: `browsers.profiles.versions`, `rollback`, `release_lease`, `download_archive` and `upload_archive`.
  The async client has all of these.
- `browsers.create(profile_id=..., persist=True)` makes the browser save itself into the profile at every stop (pause,
  delete, the idle timeout, `max_duration_minutes`), holding the profile as `exclusive` does. `browsers.load_profile(browser_id,
  profile_id)` loads a profile into a running browser, replacing what it stores. `browsers.delete` waits as long as
  `pause`, since a persist browser saves first. The async client has the same.
- `browsers.profiles.create(external_id=...)`: your own id for a profile, unique in the organization. A create that names
  one the organization already has returns that profile as it is (`created: False`), so a retry never makes a second one;
  `name` is then optional. `profiles.list(external_id=...)`, `profiles.find_by_external_id(id)` and
  `profiles.update(id, external_id=...)` (`clear_external_id=True` removes it). Profiles read `external_id`. Needs the
  organization's browserAccounts grant (403 `browser_accounts_not_enabled` without it). The async client has each of these.
- `browsers.create(profile_id=..., exclusive=True)`: the browser holds the profile until it is deleted; any other
  create from it answers 409 `profile_in_use` with the holder's `browser_id`. Profiles read `exclusive_browser_id`, and
  a deleted browser's `usage` reads `final`. Same grant; the async client has it too.
- `browsers.profiles.usage(profile_id)`: what the browsers started from a profile sent (`browsers`, `egress_bytes`,
  `residential_bytes`, `estimated_cost_usd`), this region's, deleted ones included. Same grant; the async client has it too.
- `browsers.create(start_url=...)`: the start tab opens an http(s) URL before `create` returns, which it does once the
  navigation committed. A navigation that fails fails the create (422 `start_url_failed`).
- `browsers.save_profile(browser_id, profile_id, require_origins=[...], min_cookies=n)`: a guarded save. A browser whose
  cookie jar is short of them is refused with `ConflictError` (`profile_save_refused`) and the profile keeps what it had.
- `platinum.browser_use.PlatinumBrowser(save_profile=True, save_require_origins=[...], save_min_cookies=n)` guards the
  save it makes on exit the same way. The async client takes all of these too.
- `browsers.downloads.list|read|delete` reach the files a browser's pages downloaded (kept by the browser itself, through
  pause and resume); `browsers.uploads.create|list|delete` put files into a browser for a page to upload, each with its
  `path` there; `browsers.set_file_input(cdp, selector, paths)` sets those paths on a file input over a CDP session you
  hold. The async client has the same methods.
- `browsers.create(record=True)` records the tab the agent is on as an H.264 MP4 while the browser runs;
  `browsers.recordings.list|get|delete` list a browser's recordings, give one with its MP4 `url`, and delete one.
  `browsers.create(viewport={"width": ..., "height": ...})` sets a headless browser's page viewport. The async client has
  the same.
- `browsers.extensions.upload|list|get|delete` manage your organization's Chrome extensions (a CRX or a zip, manifest_version 3,
  at most 10 MiB), and `browsers.create(extensions=[id])` loads up to 5 into a browser. The async client has the same.

## 0.9.0

The client as the API on api.platinum.dev serves it on 2026-12-04 (commit 448caa576). 0.8.0 lacked everything below.
The async client (`platinum.aio`) has each of these too.

### Added
- A live link of a headful browser carries `screen_url`: its whole screen as RFB (VNC) in a WebSocket, for noVNC or any
  RFB 3.8 client, pixels only. `None` for a headless browser, for a drive link, and while display streaming
  (early access) is off for the organization.
- A saved profile carries `fingerprint` (`{"platform": ...}`, or None until a browser saves into it): the machine it is
  pinned to, which every browser started from it presents unless `create(fingerprint={"platform": ...})` names another.
  `browsers.limits()` carries `default_platform`, what a create presents when neither it nor its profile names a platform.
- `volumes.open(name, type=...)` opens or creates a volume of the given type (`"sharedfs"` or `"block"`), sent as `create`
  sends it. An existing volume opens as it is: `type` is ignored, so check `volume.type`. The async client takes it too.
- `files.upload()` takes `up.remove(path)`: the upload's commit removes the path before it writes the upload's files and
  folders, so a rename plus an edit is one commit. A folder goes with its contents. A path the volume lacks refuses the
  commit (409 `path_not_found`) and nothing changes. An API that does not confirm the removes in its plan answer is
  refused with a `ConflictError` (`removes_unsupported`) and the plan is cancelled. The async client takes it too.
- Browsers: console events are off by default. Pages cannot tell a CDP client is attached, and the page's console calls and
  uncaught errors no longer reach Playwright's and Puppeteer's `page.on("console")` and `page.on("pageerror")`.
  `browsers.create(console_events=True)` turns them on; pages can then tell a client is attached. The async client takes it
  too.
- `browsers.create(proxy={"type": "managed", "state": ..., "city": ..., "asn": ..., "network": "mobile"})` targets the
  residential exit by ISO 3166-2 state, city, autonomous system number, or the mobile pool, where the deployment's
  providers serve it (400 `residential_targeting_unsupported` otherwise). A targeted proxy's read carries `exit_city`,
  `exit_region`, `exit_asn` and `exit_in_target`. An exit in another network than `asn` fails the create (502
  `proxy_exit_asn_mismatch`); `"strict_target": True` fails one outside the state or city (502
  `proxy_exit_outside_target`). The async client takes it too.
- `browsers.create(fingerprint=..., proxy=...)`: `fingerprint` sets `country`, `timezone`, `locale` and `platform` (or
  `False` for none); `proxy` is your own (`{"server": ..., "username": ..., "password": ...}`) or the managed residential
  one (`{"type": "managed", "country": "US"}`). A browser carries `proxy` (exit IP, country, timezone, locale; never the
  credentials). `web_bot_auth=True` signs every request under the platform key.
- `browsers.limits()`: running browsers against what the organization's pool fits, the default idle timeout and the
  longest `max_duration_minutes`. `browsers.get(id)` carries `usage`: running time, bytes and an estimated cost so far.
- `client.volumes.create(name, type="block" | "sharedfs")` and `Volume.type`.
- Secrets placeholder mode: `client.secrets.create(name, value, allow=[...], mode="placeholder")`: the sandbox env holds a
  `pt_secret_…` placeholder that the egress proxy swaps for the value inside the header the client put it in. `headers`
  is optional in placeholder mode (default `["authorization", "x-api-key"]`).
- `Sandbox.create_key|list_keys|revoke_key`: an API key confined to the sandbox and its direct children, so each level of
  an agent tree gets its own, narrower key.
- `Sandbox.run_code(code, context=..., reset=...)` runs in a named Python interpreter that keeps its state between calls;
  the result carries `results` and `exception`.
- `exec`, `sh` and `run_code` take `resume=True`, which starts a stopped or archived sandbox first instead of a 409
  `sandbox_not_running`.
- `Sandbox.stop(memory="discard")` stops without a memory image, so the next start cold-boots the kept disk.
- `Sandbox.get_blocked_connections()` lists the egress the sandbox's policy denied.
- `Template.stateful(when=None, env=None)` builds a stateful template from code: the builder is captured, memory
  included, once `when` passes.
- `client.health.check()` reports the API's `version` and `commit`.
- A browser carries `started_in_ms`: how long its create took, from the request to taking CDP connections (None while it
  starts, or when it never became ready).
- `browsers.live_url(id, mode="drive")`: a live link that also opens, closes and moves tabs on the public web (an
  address, back, forward, stop). `view` and `control` are unchanged. The async client takes it too.
- `browsers.signing_keys.create|list|get|rotate|delete` manage your organization's own Web Bot Auth keys (Ed25519, generated
  or uploaded, never returned), and `browsers.create(web_bot_auth={"key_id": ...})` signs with one. The async client has the
  same methods.
- `browsers.create(cdp_access="restricted")` creates a browser whose CDP clients can drive pages but cannot read its
  cookies, request bodies or files. The create's answer carries `cdp_access`. The async client takes it too.
- `browsers.live_url(id, mode=...)` mints a live link (`url` to show or embed, `cdp_url` for your own viewer) that only
  watches (`view`) or also sends input (`control`); `browsers.revoke_live_url` cuts one off. `browsers.handoff.start|get|complete`
  hands the browser to a person and holds the agent's input until it ends. The async client has the same.
- `browsers.create(headful=True)` creates a headful browser: a real Chromium window on a virtual 1920x1080 display, with a
  desktop font set and WebGL, instead of headless Chromium. A browser carries `headful`.
- `browsers.create(metadata=...)` and `browsers.profiles.create(name, metadata=...)` tag a browser or a saved profile with
  string pairs that reads return; `browsers.list(metadata=...)` and `browsers.profiles.list(metadata=...)` keep the rows that
  carry every pair. A browser and a profile carry `metadata`.
- `browsers.profiles.create(name, exportable=False)` and `browsers.profiles.update(profile_id, exportable=False)` make a
  sealed profile: it loads and saves, and `download` is refused with 403 `profile_sealed`. A profile carries `exportable`.
  `browsers.profiles.update(profile_id, metadata=...)` replaces a profile's metadata. The async client has the same methods.
- Full browser profiles: `browsers.profiles.create(name, format="full")` and
  `browsers.save_profile(browser_id, profile_id, format="full")` keep a browser's whole Chromium profile directory as versions
  (the save restarts its Chromium: `chromium_restarted`). `browsers.profiles.upload_archive`, `download_archive`, `versions` and
  `rollback`, sync and async. A profile carries `format` and `archive`.
- `browsers.create(max_duration_minutes=60, on_expire="delete")` caps how long a browser runs in one go: at
  `expires_at` the server pauses it, or deletes it with `on_expire="delete"`. The async client takes both too.
- `platinum.browser_use` (extra `browser-use`, browser-use 1.0.9, Python 3.11+): `PlatinumBrowser` creates a Platinum
  browser, returns a `browser_use.Browser` on a CDP URL that lives `ttl_seconds` (minted with `rotate=True`, so the
  create's own URL stops working), and on exit, also after an error or a cancel, deletes the browser or rotates its CDP
  URL and pauses it. `save_profile=True` saves the profile first, only after a block that ended without an exception.
  A failed or cancelled start deletes the browser, a create still in flight or timed out included: the create carries
  an Idempotency-Key and a `platinum_browser_use` metadata tag the cleanup finds it by. The browser is created with
  `max_duration_minutes` (default `ttl_seconds` plus 10 minutes) and `on_expire` as `on_exit`, so the server ends it
  when the process cannot. A browser from a saved profile is restricted by default. `import platinum` does not import
  `browser_use`.
- `browsers.limits()` carries `prices`: the dollars per GiB the managed (residential) proxy bills now,
  `residential_gib_usd`, and egress, `egress_gib_usd`, which the proxy's bytes pay on top.

## 0.8.0

### Added
- `platinum.adk`: Google Agent Development Kit (`google-adk` 2.14 or later 2.x) tools that run in a Platinum sandbox,
  installed with the `adk` extra. `PlatinumPlugin` is an ADK plugin whose `get_tools()` returns
  `execute_command_in_platinum`, `execute_code_in_platinum`, `write_file_to_platinum`, `read_file_from_platinum`,
  `list_files_in_platinum` and `delete_platinum_sandbox`, sharing one sandbox created on the first tool call; closing
  the runner of an `App(plugins=[plugin])` deletes it. `PlatinumEnvironment` implements ADK's `BaseEnvironment`, so
  ADK's `EnvironmentToolset` runs in a sandbox too. Commands: one `POST /exec` up to 80 s, a managed process beyond
  that or without a timeout. `import platinum` does not import it. Guide: https://platinum.dev/docs/sdk/adk
- `platinum.openai_agents`: a sandbox provider for the OpenAI Agents SDK (`openai-agents` 0.25.x), installed with
  the `openai-agents` extra. `PlatinumSandboxClient`, `PlatinumSandboxClientOptions`, `PlatinumSandboxSession` and
  `PlatinumSandboxSessionState` run `SandboxAgent`s on Platinum's own API: exec (one `POST /exec` up to 80 s, a
  managed process beyond that or without a timeout), file read/write, tar workspace persist/hydrate, PTY sessions on
  managed processes, exposed ports, and `resume`, which starts a stopped sandbox again. `secrets=[...]` attaches org
  secrets, so tools call APIs with keys the sandbox never holds; `pause_on_exit=True` stops instead of deleting.
  `import platinum` does not import it. Guide: https://platinum.dev/docs/sdk/openai-agents
- `platinum.deepagents`: a sandbox backend for LangChain Deep Agents (`deepagents` 0.7.x), installed with the
  `deepagents` extra. `PlatinumSandbox` subclasses `BaseSandbox`, so a deep agent's `execute`, `ls`, `read_file`,
  `write_file`, `edit_file`, `glob` and `grep` tools run in a Platinum sandbox: `execute` (one `POST /exec` up to
  80 s, a managed process beyond that or with `timeout=0`; exit code 124 on a timeout; output cut at
  `max_output_bytes`, 1 MiB by default) and `upload_files`/`download_files` on the filesystem API.
  `PlatinumSandbox.create()` makes a sandbox that `close()` (or leaving a `with` block) deletes;
  `PlatinumSandbox(sandbox=...)` and `.connect(id)` wrap one that stays. A stopped sandbox is started again on the
  next call. It passes LangChain's sandbox standard suite (`langchain-tests` 1.1.9) against Platinum Dev, apart from
  seven tests that assert contracts `deepagents` 0.7 changed. `import platinum` does not import it.
- `platinum.pydantic_ai`: a workspace for Pydantic AI (`pydantic-ai` 2.71 or later 2.x), installed with the `pydantic-ai` extra.
  `PlatinumSandbox` is a capability whose `get_workspace` supplies a `PlatinumSandboxBackend`, which implements
  `WorkspaceBackend` with `SupportsCommands`, `SupportsFilesystem` and `SupportsRealpath`, so the harness's `Coder`,
  `Shell` and `FileSystem` tools run in a Platinum sandbox: commands (one `POST /exec` up to 80 s, a managed process
  beyond that or without a timeout; `WorkspaceTimeoutError` with the output so far; a cancelled command is stopped),
  the filesystem API with the builtin file errors, and attach by `WorkspaceRef`, which starts a stopped sandbox.
  `PlatinumSandbox.destroy(ref)` deletes it. It passes Pydantic AI's `WorkspaceBackendSuite` against Platinum Dev.
  `import platinum` does not import it.

## 0.7.1

### Fixed
- The PyPI page's "Homepage" pointed at the source repository, which is private, so it returned 404 for every
  visitor. It now points at platinum.dev, with a "Documentation" link to platinum.dev/docs/sdk/python.
- The README gave the default `api_url` as `http://127.0.0.1:3000`; the client defaults to `https://api.platinum.dev`.
  Its method table now lists `browsers`, `volumes`, `secrets` and `sandbox.events`.

## 0.7.0

Released 2026-11-14, the first release on PyPI since 0.5.0. It carries everything in 0.6.0 below, which was tagged
on 2026-10-03 but never reached PyPI.

### Changed
- The client retries a request the server refused before doing any work or asked to be
  retried (429, 503, an answer with `Should-Retry: true` or `retryable: true`), with exponential
  backoff and jitter within the request's timeout. `retries` (default 3, `0` disables) is the only knob.

### Added
- `residential_proxy` in the network config (create and `update_network`): `True`, or
  `{"country": "us", "bypass": [...]}`. The sandbox's web traffic exits through a residential IP
  of its own, kept while that residential device stays online.
- `share_fallback` for a share `node` mount: `vol.share("node", "refuse" | "private")` and
  `sbx.volumes.attach(path, vol, share="node", share_fallback=...)`. `"refuse"` makes the API answer
  409 `share_unavailable` instead of mounting a private copy.
- Mount reads carry `stale` (the volume has a commit the mount did not write and does not show) and
  `durability` (`"commit"` today).

### Changed
- `Process.stream()` (sync and async) raises `PlatinumError` with code `process_stream_error` on
  the control plane's `error` frame, as the TS SDK does, instead of reconnecting: the control
  plane already retried its guest before sending it. A spent reconnect budget still raises
  `PlatinumConnectionError`.

### Fixed
- A sandbox handle pins itself, and your token, to the server-supplied `api_url` only when it is
  https (http only for loopback or an `http://` API you configured), carries no credentials, and
  sits under the configured API host's parent domain (`api.platinum.dev` <-> `us-east.api.platinum.dev`).
  Any other value keeps the handle on the configured API, which forwards the call to the owning region.
  Before, a control plane without `PT_PUBLIC_API_URL` made a `http://localhost` client send its token to
  `https://api.platinum.dev`. Same on `AsyncPlatinum`.
- `sandboxes.create(..., wait_for_running=True, wait_timeout_ms=...)` no longer returns
  a sandbox that is not `running`. The API holds a wait for at most 60 s; past that
  the SDK now polls until `running` or `wait_timeout_ms` elapses. On the deadline it
  raises `PlatinumTimeoutError` naming the sandbox and its last state; on a failed,
  lost or deleted sandbox it raises `PlatinumError` (code `terminal_state`) with the
  server's error message. `start(wait_for_running=True)` and
  `stop(wait_for_stopped=True)` behave the same way. Same on `AsyncSandbox`.
- A waited create/start/stop (and `wait_state`) is bounded by its timeout in total:
  each poll's request timeout is the time left, and on `AsyncSandbox` the poll is
  cancelled at the deadline.

### Added
- `sandbox.expose(port, protocol="tcp")` publishes a raw TCP port (a game server,
  a database, SSH) at `host:public_port`; the result carries `protocol`, `host` and
  `public_port`. A tcp exposure is always public. `proxy_protocol=True` hands the guest a
  PROXY v1 line with the client address. Same on `AsyncSandbox`.
- `sandbox.expose(port, protocol="tcp", direct=True)` also opens the port on the
  sandbox's host and returns `direct_host` / `direct_url`: one hop, no control plane
  in the path. The direct address changes if the sandbox moves to another host.

## 0.6.0 (tagged 2026-10-03, never published to PyPI; shipped in 0.7.0)

### Changed
- The default `api_url` is `https://api.platinum.dev` (was `http://127.0.0.1:3000`).
  `PLATINUM_API_URL` or `PT_API_URL` still override it.
- `sandbox.pause()` returns once the pause has settled (state `stopped`), so a
  `resume()` straight after it no longer 409s. `pause(wait_timeout_ms=...)` bounds the wait.
  `wait_state("paused")` is accepted and waits for `stopped`.

### Added
- `sandboxes.update(id, auto_resume=...)` and `sandbox.set_auto_resume()`: whether a request
  to an exposed port may wake the sandbox while it is stopped.
- Volume uploads retry and pace themselves over slow links; `files.uploads()` and
  `files.cancel_upload()` list and cancel uploads in flight.
- `sync_mode` on `volumes.open/create` and `volumes.set_sync_mode()` (published 0.5.0 did not have them).
- `files.list_page()`: one page of a listing with its cursor and commit id.
- `sandboxes.update(id, name=...)`: rename through the same call as `auto_resume`, as in TS.

### Fixed
- `files.write` takes `str` or bytes-like data and raises `TypeError` for anything else
  (an int used to be written as that many NUL bytes).
- `head_commit_id` follows `files.write/copy/move/remove`.
- `files.list` reads every page at the first page's commit.
- `volumes.open("vol_…")` of a missing id raises `VolumeNotFoundError`.
- A bad `sync_mode` is the server's `ValidationError` (was a client-side `ValueError`), as in TS.
- A truncated volume download is detected and resumed instead of returning short data.
- Tags and refs are limited to 63 characters, as on the server.

## 0.5.0

### Added
- **Volumes**, sync and async. `client.volumes.open/create/get/list/delete/rename/temp/limits`
  return a `Volume` with `files.list/stat/read/read_text/write/upload/copy/move/remove`
  (no sandbox needed), `history`, `tag`, `untag`, `tags`, `restore`, `fork` and `mounts`.
  `with client.volumes.temp() as vol:` / `async with dn.volumes.temp() as vol:`.
  Mount with `sandboxes.create(volumes={"/data": vol.subdir("/u").read_only()})` or
  `sbx.volumes.attach()`; commit and pull with `sbx.volumes.get("/data").commit()`.
  Typed errors: `VolumeNotFoundError`, `VolumeExistsError`, `VolumeBusyError`,
  `QuotaExceededError`, `ReadOnlyMountError`, `CommitFailedError`.

### Removed
- **`client.volumes`** (sync and async), its Git workspace helpers,
  `JuicefsManualRecoveryRequiredError`, the `VOLUME_GIB_BYTES` / `volume_gib_to_bytes` /
  `volume_size_gib` helpers, the `volume_ids` / `volumes` create arguments, and the
  `volume_policy` argument on `fork()` / `clone()`. The volume API they wrapped is gone;
  a new volumes surface replaces it in a later release.

## 0.4.0

### Added
- **Atomic file replace** — `sandbox.files.replace_file(path, body)`, sync and
  async, writes a temporary file in the same directory, fsyncs it, then renames it over the
  target, so readers never see a partial write. An older control plane raises
  `AtomicReplaceUnsupportedError` instead of silently doing an ordinary write.
- **Volumes** — `client.volumes`, sync and async. Lifecycle (`create`, `limits`, `list`,
  `get`, `get_by_name`, `rename`, `resize`, `delete`), attachment (`attachments`,
  `attach`, `detach`), snapshots (`create_snapshot`, `list_snapshots`,
  `restore_snapshot`, `delete_snapshot`), durability (`sync_status`, `barrier`,
  `get_barrier`), `reconcile_usage`, and file access (`upload`, `download`,
  `download_stream`, `stat`, `list_files`, `mkdir`, `delete_file`, `copy`, `move`,
  `presign`).
  - JuiceFS lifecycle mutations are **durable asynchronous operations**: they return an
    operation to poll with `wait_operation` / `get_operation` rather than completing
    inline.
  - **No idempotency key needed from the caller.** The client generates one per call when
    none is supplied and never retries a request itself. The key a call used is on a failed
    request's error as `err.idempotency_key`, and on a durability barrier's receipt; pass
    it back to recover that same request. Supply your own only when a retry must survive a
    process restart.
  - `get_or_create(name, ...)` returns the volume with that name, or creates it and waits
    for the create to finish.
  - An operation fenced as `manual_required` raises
    `JuicefsManualRecoveryRequiredError` instead of being polled forever.
  - `limits()` reports the organization's effective capacity policy. Read it rather than
    hardcoding a maximum, which drifts the moment an operator moves the limit.

### Added
- **Managed processes** — `sandbox.process`, sync and async. A process started here is
  owned by the in-VM agent's registry instead of the call that started it, so it keeps
  running after the request returns (`exec` SIGKILLs its process group on return).
  `start(cmd, cwd=, env=, pty=, cols=, rows=, timeout_ms=)` → a `Process` handle with
  `logs()`, `stream()`, `stdin()`, `close_stdin()`, `signal()`, `kill()`, `resize()`,
  `wait()`, `refresh()`; plus `process.list()` and `process.get(handle)`.
  - Reads are addressed by **absolute byte offset**, so `stream()` resumes at the exact
    byte it stopped at when a connection drops, and `ProcessLogs`/`ProcessEvent` expose
    `*_dropped` when the guest's ring buffer evicted bytes before the reader got there.
  - `encoding="base64"` returns `bytes` instead of `str` — binary output survives
    intact rather than being mangled into U+FFFD.
  - **Text is decoded client-side.** `logs()` and `stream()` always ask the API for
    base64 and decode here, incrementally, with the decoder carried across chunk
    boundaries and reconnects — so a multi-byte character split by a poll boundary
    (or by the server's per-poll limit) arrives whole instead of as two U+FFFD. The
    default still hands back `str`; only the transport changed.
  - **`stream()` survives the server's 30-minute cap.** The connection cap is a
    `reconnect` event (`reason="max_duration"`) and the loop reopens at the offsets
    the server sent, spending no retry budget — tailing a multi-hour build is one
    `for` loop. `exit` is the only terminal event; the server's `end` frame no longer
    reaches the caller.
  - **`exit_signal`** — which signal killed the process, on `Process`/`AsyncProcess`,
    `ProcessLogs` and the stream's `exit` frame. `None` unless the process was
    signal-terminated (0 is not a killable signal, so `None` and 0 would mean the same
    thing). It exists because `exit_code` alone is ambiguous: a SIGTERMed process and
    one that calls `exit(143)` both report 143, and only `exit_signal` separates them.
    Named apart from the `signal()` method, which sends one.
  - A guest whose agent predates the feature answers 409 `managed_procs_unsupported`;
    `exec` is unaffected on such a sandbox.

## 0.3.0

### Added
- `Template.container_runtime()` includes the complete guest kernel module tree
  for templates that run dockerd or Podman inside a sandbox.

### Fixed
- `expose()` now keeps the local exposed-port cache in sync, so `exposed_url(port)`
  returns the URL for a port exposed **after** create (and `unexpose()` clears it).
  Sync and async. Previously `exposed_url()` only saw ports from the inline expose at
  create.

### Removed
- **`sandbox.share` (virtio-fs) dropped from the async client**, matching the sync
  client (share was already disabled there). The platform no longer attaches the
  virtio-fs mount and the API doesn't register `/share/*`, so `.share` is gone from
  both clients. Move bulk data over `files.*` (≤ 16 MiB) or fetch it via `exec`.

### Changed
- **`mypy --strict` clean** across the public modules (`platinum`, `platinum.aio`):
  full parameter/return annotations, no `Any` leaking through typed returns. A
  scoped `[tool.mypy]` strict block enforces it (the unshipped `_generated` scratch
  area is excluded). Annotations and `cast()`s only — no behavior change.

## 0.2.0

### Fixed
- **Inline images work**: `create(image=Template...)` and `Template.build()` no
  longer serialize unset optionals as JSON `null` (the API rejects null — every
  inline-image create 400'd, and builds required both `entrypoint` and
  `ready_cmd` to be set).
- Wheel ships `py.typed` (PEP 561) — annotations are now visible to mypy/pyright.
- The `platinum._generated` codegen scratch area is explicitly excluded from the
  wheel (it was silently dropped before, masking an undeclared pydantic dep).
- `Template.copy()` no longer leaks a file handle; build logs are fetched from the
  template detail endpoint (list rows strip them).

### Changed (behavior)
- All failures are now typed: HTTP errors raise `PlatinumError` subclasses
  (`NotFoundError`, `ConflictError`, `RateLimitError`, …) and transport failures
  raise `PlatinumTimeoutError`/`PlatinumConnectionError` instead of raw httpx
  exceptions. `except PlatinumError` still catches everything SDK-raised;
  bare `except httpx.HTTPError` handlers no longer fire.
- Redirects are followed (matching fetch in the TS SDK); previously any 3xx raised.
- `Template.build()` raises `PlatinumTimeoutError` when `wait_ms` expires instead of
  silently returning `{"state": "building"}` (the build continues server-side).
- `run_code` omits `lang` unless set, so the sandbox's create-time `language`
  applies (previously always ran python).
- `create(wait_timeout_ms=X)` alone now implies waiting (same rule as the TS SDK;
  it used to be silently ignored without `wait_for_running=True`).
- `exec` accepts a plain string command in addition to argv.
- `snapshot()` gains the real API options (`scrub_env`/`clear_tmp`/`clear_ssh_keys`);
  `name` is kept but the server ignores it.
- `Template` remains a dataclass (0.1.0 construction/equality/asdict all work).

### Added
- **Async client**: `AsyncPlatinum`/`AsyncSandbox` (`platinum.aio`) — full 1:1
  mirror of the sync surface, async context manager, async `iter`/`watch`.
- Lifecycle: `sandboxes.connect`, `stop`/`start` (server-side wait), `kill`,
  `resize`, `clone`, `list_snapshots`/`delete_snapshot`, `restore`,
  `restore_from_backup`, `wait_state`.
- Files: `exists`, `find`, `grep`, `replace`, `watch` (generator over SSE),
  `delete(recurse=)`, per-call timeouts on read/write.
- Networking: `expose(port, public=, ttl_seconds=)`, `revoke_expose_token`,
  `set_egress_policy`, `add_ssh_keys`.
- Observability: `metrics()`, `usage()`.
- Platform: `webhooks.*`, `volumes.*`, `templates.get/delete`,
  `sandboxes.iter()` auto-pagination.
- `transport=` injection for tests; offline pytest suite; live e2e gated behind
  `PT_E2E=1`.

## 0.1.0

Initial PyPI release.

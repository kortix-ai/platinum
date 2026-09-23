# platinum-sdk changelog

## Unreleased

### Changed (breaking)
- **Volumes use the `/v1/volumes` API.** A volume is addressed by id or name everywhere.
  `create(name, size_gib=, from_snapshot=, if_exists=)`, `get_or_create` (one request),
  `list(name=)` returns a list, `update(name=, size_gib=)` (with `rename` / `resize`),
  `delete`, `mount` / `unmount` / `mounts` (`attach` / `detach` / `attachments` are the
  same calls), `list_files(path, recursive=)`, `read_file` (range, `if_match`),
  `delete_file` / `remove`, `copy(src_paths, dst)`, `create_snapshot(name=)`,
  `list_snapshots`, `delete_snapshot`. Lifecycle calls wait until the server has
  finished unless `wait=False`; they no longer take `idempotency_key`.
- **Batch uploads**: `volumes.upload_files(volume, {path: bytes | local path})`, and the
  session calls under `volumes.uploads` (`open`, `entries`, `part`, `get`, `complete`,
  `abort`).
- **Sandbox volumes**: `sandboxes.create(volumes=[{"volume", "mount_path", "read_only",
  "sub_path"}])`; `volume_ids` is gone. `fork` / `clone` take `volumes="reattach" | "omit"`
  (was `volume_policy`).
- **Errors**: 413 raises `QuotaExceededError` (`limit`, `requested`); every error has
  `retry_after_seconds` (set on 429 and 503 `unavailable`); a 412 or 416 maps by its code.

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

# platinum-sdk changelog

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

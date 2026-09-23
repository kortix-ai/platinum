# platinum-sdk (Python)

Python client for [Platinum](https://github.com/kortix-ai/platinum) — hardware-isolated
sandbox microVMs (one Cloud Hypervisor VM per sandbox, sub-second boots via a warm pool).

```sh
pip install platinum-sdk     # import name: platinum
```

Python ≥ 3.9, typed (PEP 561 — ships py.typed; mypy --strict clean). Sync and async
clients. Server-side use only — never ship an API key into client-side code.

## Quickstart

```python
from platinum import Platinum

dn = Platinum(token="pt_live_...", api_url="https://api.platinum.dev")
# or: PT_TOKEN / PT_API_URL env vars

# Pick a template that exists on YOUR deployment first:
print(dn.templates.list())

sbx = dn.sandboxes.create(template="pt-base", wait_for_running=True)
r = sbx.exec(["uname", "-a"]).check()     # .check() raises on non-zero exit
print(r.stdout)
sbx.delete()
```

Async — a full 1:1 mirror of the sync surface:

```python
from platinum import AsyncPlatinum

async with AsyncPlatinum(token="pt_live_...", api_url="https://api.platinum.dev") as dn:
    sbx = await dn.sandboxes.create(template="pt-base", wait_for_running=True)
    r = await sbx.exec("uname -a")        # argv list or plain string
    print(r.stdout)
    await sbx.delete()
```

Expose a port at create time (URL comes back in the same response):

```python
sbx = dn.sandboxes.create(
    template="pt-base",
    expose=[{"port": 8080, "public": True}],
    wait_for_running=True,
)
print(sbx.exposed_url(8080))
```

Build a custom image inline (cache-hit on repeat, built on first use):

```python
from platinum import Platinum, Template

dn = Platinum()
image = (Template.from_python_image("3.12-slim")
                 .pip_install(["fastapi", "uvicorn"])
                 .workdir("/app"))
sbx = dn.sandboxes.create(image=image, wait_for_running=True, wait_timeout_ms=600_000)
```

## Configuration

| Arg / env | Default | Meaning |
|---|---|---|
| `token` / `PT_TOKEN` | — (required) | API key `pt_live_…`, org-scoped bearer token |
| `api_url` / `PT_API_URL` | `http://127.0.0.1:3000` | Control-plane URL |
| `timeout` | `60.0` | Per-request timeout in seconds (file transfer calls override per call) |
| `transport` | — | httpx transport override (e.g. `httpx.MockTransport` in tests) |

## Errors

Everything the SDK raises extends `PlatinumError` (`.status`, `.body`, `.code` — the
API's machine-readable error code, also folded into `str(err)`):

```python
from platinum import NotFoundError, ConflictError, RateLimitError

try:
    sbx.exec("true")
except NotFoundError:            # sandbox gone
    ...
except ConflictError as e:       # e.g. e.code == "sandbox_not_running"
    ...
except RateLimitError as e:      # back off e.retry_after_seconds — the SDK never retries
    ...
```

Subclasses: `ValidationError` (400) · `AuthenticationError` (401) · `ForbiddenError` (403)
· `NotFoundError` (404) · `ConflictError` (409) · `RateLimitError` (429) · `ServerError`
(5xx) · `PlatinumTimeoutError` / `PlatinumConnectionError` (client-side, `status == 0`).
**No automatic retries, ever** — a 429 or a failed create is surfaced, never silently retried.

## Surface (at parity with the TypeScript SDK)

The two SDKs expose the same operations — enforced in CI by `verify/sdk-parity.sh`
(name-level) and the offline unit suites (behaviour). The async client mirrors the sync
surface 1:1 (enforced by `tests/test_unit.py::test_async_mirrors_sync_surface`).

| Area | Methods |
|---|---|
| Sandboxes | `sandboxes.create(...)` · `get` · `connect` · `list` · `iter` (auto-pagination) · `rename` · `delete` |
| Lifecycle | `stop`/`start` (optional server-side wait) · `pause`/`resume` · `kill` · `resize` · `fork` · `clone` · `snapshot` · `list_snapshots` · `delete_snapshot` · `restore` · `restore_from_backup` · `archive` · `backup` · `wait_running` · `wait_state` · `refresh` |
| Run | `exec(argv \| str)` · `sh(script)` · `run_code(code, lang=None)` — defaults to the sandbox's create-time `language` |
| Processes | `process.start(cmd, cwd=, env=, pty=, cols=, rows=, timeout_ms=)` · `process.list()` · `process.get(handle)` — the handle has `logs` · `stream` · `stdin`/`close_stdin` · `signal` · `kill` · `resize` · `wait` · `refresh` |
| Files (vsock) | `files.read/write/delete/list/stat/mkdir/exists` · `find` (glob) · `grep` (content) · `replace` (bulk sed) · `watch` (generator of change events) |
| Networking | `expose(port, public=, ttl_seconds=)` · `unexpose` · `exposed_url` · `revoke_expose_token` · `set_egress_policy` · `add_ssh_keys` |
| Observability | `metrics()` (live cpu/mem/disk) · `usage()` (billed usage) |
| Platform | `templates.list/get/delete` · `Template` builder · `webhooks.*` · `volumes.*` · `regions.list()` · `me()` · `health.check()` |
| Results | `ExecResult(stdout, stderr, exit_code, duration_ms, lang)` with `.check()` |

### Volumes

A volume is addressed by its id (`vol_...`) or its name:

```python
# Returns the volume named "data", creating it (and waiting until it is ready) if absent.
vol = dn.volumes.get_or_create("data", size_gib=20)
sbx = dn.sandboxes.create(template="pt-base", volumes=[{"volume": "data", "mount_path": "/mnt/data"}])
dn.volumes.mount("data", "sbx_123", "/mnt/data", read_only=True)  # into a running sandbox
dn.volumes.upload_files("data", {"config.json": b"{}", "model.bin": "/local/model.bin"})
print(dn.volumes.list_files("data", recursive=True))
dn.volumes.resize("data", 40)
```

Lifecycle calls (`create`, `update`/`rename`/`resize`, `delete`, `mount`/`unmount`,
`create_snapshot`/`delete_snapshot`) wait until the server has finished by default;
pass `wait=False` to get the resource back in its transitional status instead. Every
failure is a typed error with one of the API's codes on `.code` (`not_found`,
`in_use`, `quota_exceeded`, ...); `QuotaExceededError` carries `limit` and `requested`,
and a 503 `unavailable` carries `retry_after_seconds`. The SDK never retries on its own.

The durable-operation routes (`restore_snapshot`, `reconcile_usage`, `barrier`,
`volumes.git`) send an `Idempotency-Key`, minted per call when you pass none; after an
unknown outcome, resend `idempotency_key=err.idempotency_key` to recover the same
operation. `get_operation` and `wait_operation` only read it. When
`juicefsGitWorkspacesEnabled` is discovered, `volumes.git` exposes public
project/workspace lifecycle and project usage reconciliation; Git reads return either
content or `{"pending": True, "error": ...}` and never a host command id, path, remote,
gitdir, or credential.

Run something that outlives the call — `exec` kills its process group the moment it
returns, `process.start` does not:

```python
p = sbx.process.start(["python", "-m", "http.server", "8000"], cwd="/workspace")
print(p.handle, p.pid)

for chunk in p.stream():            # resumes at the last byte if the socket drops
    if chunk.type in ("stdout", "stderr"):
        if chunk.dropped:           # the ring buffer evicted bytes — a HOLE, not a stat
            print(f"[{chunk.dropped} bytes lost]")
        print(chunk.data, end="")   # str, decoded here — a split emoji arrives whole
    elif chunk.type == "reconnect":  # incl. the server's 30-min cap: it keeps going
        print(f"[resumed at {chunk.stdout_offset}: {chunk.reason}]")
    elif chunk.type == "exit":      # the only terminal event — the loop ends here
        print("exit", chunk.exit_code)

p.signal("SIGTERM")                 # or p.kill() — the record (logs + exit code) is kept
```

Reconnect to it later from anywhere — reads are by absolute byte offset, so nothing is
replayed and nothing is lost:

```python
p = sbx.process.get(handle)
out = p.logs(stdout_offset=my_last_offset)
print(out.stdout, out.stdout_offset, out.running, out.exit_code)

raw = p.logs(encoding="base64").stdout       # bytes, not str — binary-safe
```

Interactive PTY (`stdin` also delivers control characters), and a server-side wait:

```python
sh = sbx.process.start("bash -i", pty=True, cols=120, rows=40)
sh.stdin("ls -la\n")
sh.resize(100, 30)
sh.stdin(b"\x03")                   # ^C

done = sbx.process.start(["make", "build"]).wait(timeout_ms=600_000)
print(done.exit_code)
```

Async is the same surface with `await` / `async for` (`await sbx.process.start(...)`,
`async for chunk in p.stream()`). Managed processes need an in-VM agent that implements
them; an older guest answers 409 `managed_procs_unsupported` and `exec` still works.

Watch for file changes:

```python
for ev in sbx.files.watch("/workspace", max_seconds=60):
    if ev["event"] == "change":
        print(ev["data"]["type"], ev["data"]["path"])
```

Not wrapped yet: interactive terminal (WebSocket), cross-host `migrate` (admin-only),
API-key management, audit-log queries, billing.

## Limits worth knowing

- **`files.write` bodies must stay ≤ 16 MiB** — larger writes currently truncate and
  fail through the vsock path. Split big files into ≤ 16 MiB chunks, or fetch them
  directly inside the sandbox (`exec` with `wget`).
- **`exec`/`run_code` are buffered**, not streaming — output arrives after the command
  exits (default timeout 30 s via `timeout_ms`). `run_code` source is capped at 1 MiB.
- **Template names and minimums are per-deployment.** `pt-base` (busybox — no
  git/pip/node/`httpd` inside; `nc`/`wget` available) exists on default installs; hosted
  deployments may only offer other templates with higher cpu/ram minimums. Call
  `templates.list()` first; a below-minimum create fails with a clear 400.
- **Background processes are reaped when their `exec` call returns.** Use
  `sbx.process.start(...)` for anything that has to keep running — it is owned by the
  guest agent, not by the request, and its output and exit code stay readable. The old
  workaround (`setsid sh -c '<server loop>' >/dev/null 2>&1 < /dev/null &`, see
  `examples/02_expose_service.py`) still works but loses both.

## Testing

`pip install -e '.[test]' && pytest` runs the offline unit suite (httpx.MockTransport,
no network). The live e2e is opt-in: `PT_E2E=1 PT_API_URL=… PT_TOKEN=… pytest test_e2e.py`.

## Examples

Runnable scripts in [`examples/`](./examples):

```sh
pip install platinum-sdk
PT_API_URL=… PT_TOKEN=… python packages/sdk-py/examples/01_create_exec_delete.py
```

## License

MIT

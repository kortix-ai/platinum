---
icon: Braces
title: Python SDK
description: Install, sync and async clients, the full snake_case method reference, and typed errors for platinum-sdk.
---

## Install

```bash
pip install platinum-sdk
```

> **Warning:** `pip install platinum` (without `-sdk`) installs an unrelated
> third-party PyPI package. The distribution is `platinum-sdk`.

Python ≥ 3.9, fully typed (PEP 561), one dependency (`httpx`). Server-side use only — never ship an API key into client-side code.

## Client

```python
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

with Platinum() as client:
    ...
```

| Kwarg | Env fallback | Default | Notes |
|---|---|---|---|
| `token` | `PT_TOKEN` | — | Required — raises `ValueError` when absent |
| `api_url` | `PT_API_URL` | `http://127.0.0.1:3000` | Keyword is `api_url`, not `url` |
| `timeout` | — | `60.0` | Per-request seconds; waits and file I/O override per call |
| `transport` | — | — | `httpx` transport injection (e.g. `httpx.MockTransport` in tests) |

The SDK never auto-retries — a 429 or a failed create is surfaced to the caller. Back off yourself using `RateLimitError.retry_after_seconds`.

> **Warning:** with no `api_url` and no `PT_API_URL`, the client silently
> targets `http://127.0.0.1:3000`. Set the URL explicitly outside dev.

### Async client

`AsyncPlatinum` mirrors the sync surface 1:1 over `httpx.AsyncClient` — same method names and kwargs, awaited:

```python
from platinum import AsyncPlatinum

async with AsyncPlatinum() as client:
    sbx = await client.sandboxes.create(template="pt-base", wait_for_running=True)
    r = await sbx.exec(["uname", "-a"])
    print(r.stdout)
    await sbx.delete()

    async for row in client.sandboxes.iter(state="running"):
        print(row["id"])
```

One naming difference: `Template.build(client, …)` takes the sync client; async callers use `await client.templates.build(tpl, name, …)` instead. Close a standalone instance with `await client.aclose()`.

## Create → exec → expose → delete

```python
from platinum import Platinum

client = Platinum()
sbx = client.sandboxes.create(
    template="pt-base",
    expose=[{"port": 8000, "public": True}],
    wait_for_running=True,
)
print(sbx.exposed_url(8000))

r = sbx.exec(["python3", "-c", "print(2 + 2)"]).check()
print(r.stdout)

sbx.sh("echo $HOME && ls /")
sbx.delete()
```

## Method reference

### Client (`client`)

| Method | HTTP | Returns |
|---|---|---|
| `me()` | `GET /v1/me` | Identity + role of the bearer token |
| `health.check()` | `GET /health` | Control-plane health |
| `regions.list()` | `GET /v1/regions` | Regions with ≥ 1 ready host ([regions](../regions.md)) |
| `request(method, path, *, json=, query=, content=, raw=, timeout=)` | any | Escape hatch for unwrapped endpoints — parsed JSON, or `bytes` with `raw=True` |
| `close()` | — | Close the HTTP client (also a context manager) |

### `client.sandboxes`

| Method | Notes |
|---|---|
| `create(**kwargs)` | Returns a `Sandbox` handle |
| `get(id)` | Raw row as `dict` |
| `connect(id)` | Hydrated `Sandbox` handle; 404 → `NotFoundError` |
| `list(limit=50, offset=0, state=None)` | `{rows, total, has_more}` — server caps `limit` at 200 |
| `iter(state=None, page_size=100)` | Generator over all pages |
| `rename(id, name)` | `None` clears the label; 409 if the name is taken |
| `delete(id)` | Also `sbx.delete()` |

#### sandboxes.create

Full create kwargs: `template` **or** `image` (a `Template` builder — mutually exclusive), `type`, `region`, `name`, `cpu`, `ram_mb`, `disk_gb`, `gpus`, `env`, `env_vars`, `volume_ids`, `ssh_keys`, `language`, `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`, `metadata`, `expose`, plus `wait_for_running` / `wait_timeout_ms` (passing `wait_timeout_ms` alone implies the wait). Types, defaults, and validation ranges match the [TypeScript reference](typescript.md#sandboxescreate) field-for-field. Raising `wait_timeout_ms` only widens the client HTTP timeout — the server caps the running-wait at 60 s and holds inline-image builds up to 300 s; builds beyond that fail with 502.

### Sandbox handle (`sbx`)

Attributes: `id`, `name`, `host_id`, `warm` (reserved — the current API never sets it, so it is always `False`; warm-pool claims surface as `via: "restore"` in the raw create response), `exposed` (ports exposed at create time).

**Lifecycle** — see [sandboxes](../sandboxes.md), [snapshots](../snapshots.md):

| Method | Notes |
|---|---|
| `refresh()` | Re-fetch the row (`dict`, includes `state`) |
| `wait_running(timeout=30.0, interval=0.25)` | Poll until `running`; raises on a terminal state |
| `wait_state(target, timeout=30.0, interval=0.25)` | Poll until any target state |
| `stop(wait_for_stopped=False, wait_timeout_ms=None)` | Keep identity + disk; restart with `start()` |
| `start(wait_for_running=False, wait_timeout_ms=None)` | Start a stopped/archived sandbox |
| `pause()` / `resume()` | Suspend / resume the VM |
| `resize(cpu=, ram_mb=, disk_gb=)` | Stopped sandboxes only; `disk_gb` can only grow |
| `snapshot(scrub_env=, clear_tmp=, clear_ssh_keys=)` | Point-in-time disk snapshot; slow path returns `state='in_progress'` |
| `list_snapshots()` / `delete_snapshot(id)` | Snapshots of this sandbox |
| `restore(snapshot_id=None)` | Roll this sandbox back (latest when omitted) |
| `clone(snapshot_id=None)` | Boot a new sandbox from a snapshot; source keeps running |
| `fork()` | Snapshot + clone in one call |
| `archive()` / `backup()` / `restore_from_backup()` | Cold storage paths |
| `rename(name)` | `None` clears |
| `delete()` / `kill()` | `kill` is an alias of `delete` |

**Run** — see [exec](../exec.md):

| Method | Notes |
|---|---|
| `exec(cmd, timeout_ms=30_000)` | argv list (direct execve) or plain string (wrapped in `sh -c`) → `ExecResult` |
| `sh(script, timeout_ms=30_000)` | Sugar for `exec(["sh", "-c", script])` |
| `run_code(code, lang=None, timeout_ms=30_000)` | `lang`: `python` \| `bash` \| `node` \| `sh`; defaults to the create-time `language` (server default: python); source ≤ 1 MiB |

**Files** (`sbx.files`) — see [filesystem](../filesystem.md):

| Method | Notes |
|---|---|
| `read(path)` / `write(path, body)` | `read` returns `bytes`; keep `write` bodies ≤ 16 MiB |
| `delete(path, recurse=False)` | |
| `list(path)` / `stat(path)` / `exists(path)` / `mkdir(path)` | `exists` returns `False` instead of raising |
| `find(path, pattern, max=None)` | Filename glob → matched paths |
| `grep(path, pattern, max=None)` | Content search → `file:line:content` strings |
| `replace(path, find, replace, glob="*")` | In-place `sed -E` across files |
| `watch(path, interval_ms=None, max_seconds=300)` | Generator of change events (ends server-side after `max_seconds`) |

```python
for ev in sbx.files.watch("/workspace", max_seconds=60):
    if ev["event"] == "change":
        print(ev["data"]["type"], ev["data"]["path"])
```

**Networking** — see [networking](../networking.md):

| Method | Notes |
|---|---|
| `expose(port, public=None, ttl_seconds=None)` | Returns `{url, …}`; default is a private HMAC-token URL, `public=True` skips the token |
| `unexpose(port)` | Tear the port down |
| `exposed_url(port)` | URL of a create-time exposed port, else `None` |
| `revoke_expose_token(token, reason=None)` | Kill one leaked preview token; the port stays up |
| `set_egress_policy(mode, cidrs)` | `mode='allow'` → listed CIDRs blocked; `mode='deny'` → only listed CIDRs allowed |
| `add_ssh_keys(keys)` | Replaces `/root/.ssh/authorized_keys` |

**Observability:**

| Method | Notes |
|---|---|
| `metrics()` | Allocated resources + live cpu/mem/disk (live values `None` until the first heartbeat) |
| `usage(since_ms=None)` | Cumulative billed usage + live utilisation |

### Templates and `Template` builder

`client.templates.list()` · `get(id)` · `delete(id)` manage built templates ([templates](../templates.md)). `Template` builds custom images ([declarative builder](../declarative-builder.md)):

```python
from platinum import Platinum, Template

client = Platinum()
image = (Template.from_python_image("3.12-slim")
                 .pip_install(["fastapi", "uvicorn"])
                 .workdir("/app"))

sbx = client.sandboxes.create(image=image, wait_for_running=True, wait_timeout_ms=600_000)

result = image.build(client, name="my-agent")
```

Base factories: `from_image(ref)`, `from_python_image`, `from_node_image`, `from_bun_image`, `from_ubuntu_image`, `from_debian_image`, `from_alpine_image`. Chain ops: `env(key, value)` · `workdir(path)` · `user(user)` · `run_cmd(cmd)` · `pip_install(pkgs)` · `npm_install(pkgs)` · `apt_install(pkgs)` · `copy(src, dst, mode=None)` (inline, ≤ 256 KiB) · `entrypoint(cmd)` · `ready_cmd(cmd)`. `build(client, name, version="1.0.0", wait_ms=300_000)` polls until the build leaves `building` (`wait_ms=0` fires and forgets; an expired wait raises `PlatinumTimeoutError` while the build continues server-side).

### Webhooks and volumes

| Namespace | Methods |
|---|---|
| `client.webhooks` ([webhooks](../webhooks.md)) | `create(url, secret=None, events=None)` · `list` · `update(id, enabled=, url=, events=)` · `delete` · `test(id)` · `deliveries(id, status=, limit=, offset=)` · `retry_delivery(id, delivery_id)` |
| `client.volumes` ([volumes](../volumes.md)) | `create(size_gb=, mount_path=, sandbox_id=, host_id=)` · `list(include_deleted=False)` · `get` · `delete` · `attach(id, sandbox_id, mount_path=)` · `detach(id)` |

## `ExecResult`

Dataclass returned by `exec` / `sh` / `run_code`:

| Field | Notes |
|---|---|
| `stdout`, `stderr` | Always `str` (never `None`) |
| `exit_code` | `int` |
| `error` | Guest-side failure message, if any |
| `duration_ms`, `lang` | `run_code` only |
| `.check()` | Raises `PlatinumError` (`code="exec_nonzero_exit"`) when `exit_code != 0` |

## Errors

Everything raised extends `PlatinumError` — `.status`, `.body`, and `.code` (the API's machine-readable error code, also folded into `str(err)`):

| Class | Status | Trigger |
|---|---|---|
| `ValidationError` | 400/422 | Body/params failed validation; `.body` carries structured detail |
| `AuthenticationError` | 401 | Missing/invalid/revoked API key |
| `ForbiddenError` | 403 | Authenticated but not allowed (scope or role) |
| `NotFoundError` | 404 | Resource does not exist (or was deleted) |
| `ConflictError` | 409 | Wrong state — branch on `.code` (e.g. `sandbox_not_running`) |
| `RateLimitError` | 429 | Rate limited; `.retry_after_seconds` when the server sent it |
| `ServerError` | 5xx | API or data-plane failure |
| `PlatinumTimeoutError` | 0 | Client-side deadline or an expired wait helper |
| `PlatinumConnectionError` | 0 | Transport failure; `__cause__` carries the httpx error |

```python
import time

from platinum import ConflictError, NotFoundError, RateLimitError

try:
    sbx.exec("true")
except NotFoundError:
    ...
except ConflictError as e:
    sbx.start(wait_for_running=True)
except RateLimitError as e:
    time.sleep(e.retry_after_seconds or 1)
```

## Limits

- `files.write` bodies must stay ≤ 16 MiB — larger writes fail through the vsock path.
- `exec` / `run_code` are buffered, not streaming — output arrives after the command exits.
- Background processes are reaped when their `exec` call returns. To leave a server running, daemonize it: `setsid sh -c '<server>' >/dev/null 2>&1 < /dev/null &`.
- Not wrapped by the SDK: [API-key management](../api-keys.md), audit queries, and billing — call them via `client.request()` against the [API reference](/docs/api). The interactive [terminal](../terminal.md) is a WebSocket — connect to it directly.

Same surface in TypeScript: [TypeScript SDK](typescript.md).

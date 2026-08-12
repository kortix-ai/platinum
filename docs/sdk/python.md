---
icon: Braces
title: Python SDK
description: The typed Python client for Platinum, in sync and async form.
---

`platinum-sdk` is the typed Python client for the Platinum API. It covers sandboxes, templates, volumes, and webhooks. Use it in server-side Python; the [TypeScript SDK](typescript.md) has the same surface.

## Install

```bash
pip install platinum-sdk
```

The package requires Python 3.9+ and has one dependency (`httpx`). It is fully typed (PEP 561).

## Quickstart

```python
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

sbx = client.sandboxes.create(
    template="pt-base",
    expose=[{"port": 8000, "public": True}],
    wait_for_running=True,
)
print(sbx.exposed_url(8000))

print(sbx.exec(["python3", "-c", "print(2 + 2)"]).check().stdout)
sbx.sh("echo $HOME && ls /")

sbx.delete()
```

## Client

The `timeout` argument bounds each request. The default is 60 seconds. Close the client with `client.close()`.

## Async

`AsyncPlatinum` mirrors `Platinum` one to one over `httpx.AsyncClient`. The methods and arguments are the same, awaited. Everything below applies to both clients.

```python
from platinum import AsyncPlatinum

async with AsyncPlatinum() as client:
    sbx = await client.sandboxes.create(template="pt-base", wait_for_running=True)
    print((await sbx.exec(["uname", "-a"])).stdout)

    async for row in client.sandboxes.iter(state="running"):
        print(row["id"])

    await sbx.delete()
```

Close a standalone async client with `await client.aclose()`. The async client builds templates with `await client.templates.build(tpl, name)`. The sync client uses `tpl.build(client, name)`.

## Sandboxes

`create` returns a `Sandbox` handle. Pass `template` (a prebuilt name or id) or `image` (a `Template` builder). Do not pass both.

```python
sbx = client.sandboxes.create(
    template="pt-base",
    cpu=2, ram_mb=2048,
    env={"STAGE": "prod"},
    wait_for_running=True,
)
```

`create` also accepts lifecycle timers, `ssh_keys`, `volume_ids`, `gpus`, and `metadata`. The first inline image build can exceed the default wait. Raise `wait_timeout_ms` for it. See [regions](../regions.md), [volumes](../volumes.md), and [networking](../networking.md).

Each `expose` entry is `{"port": int, "public": bool}`. Read the URLs from the handle with `sbx.exposed_url(port)`.

**Find and list:**

| Method | Returns |
|---|---|
| `sandboxes.get(id)` | raw row (`dict`) |
| `sandboxes.connect(id)` | hydrated `Sandbox` handle (404 raises `NotFoundError`) |
| `sandboxes.list(limit=50, offset=0, state=None)` | `{rows, total, has_more}` |
| `sandboxes.iter(state=None, page_size=100)` | generator over every page |
| `sandboxes.rename(id, name)` | set or clear the name (`None` clears; 409 if taken) |
| `sandboxes.delete(id)` | delete (also `sbx.delete()`) |

### Lifecycle

The `Sandbox` handle carries `id`, `name`, and `exposed` (ports exposed at create). See [sandboxes](../sandboxes.md).

| Method | Notes |
|---|---|
| `refresh()` | re-fetch the row (includes `state`) |
| `wait_running(timeout=30, interval=0.25)` | poll until running; raises on a terminal state |
| `wait_state(target, timeout=30, interval=0.25)` | poll until any target state |
| `stop(wait_for_stopped=False)` | stop the sandbox; identity and disk persist |
| `start(wait_for_running=False)` | start a stopped or archived sandbox |
| `pause()` / `resume()` | suspend and resume the running sandbox |
| `resize(cpu=, ram_mb=, disk_gb=)` | stopped sandboxes only; `disk_gb` can only grow |
| `rename(name)` | set or clear the name |
| `delete()` / `kill()` | `kill` is an alias |

### Run commands

The call returns output when the command exits. See [exec](../exec.md).

```python
sbx.exec(["ls", "-la", "/"])           # argv, direct execve
sbx.exec("echo hi && ls")              # string, wrapped in sh -c
sbx.sh("for i in 1 2 3; do echo $i; done")
sbx.run_code("print(sum(range(10)))")  # lang defaults to the sandbox language
```

| Method | Notes |
|---|---|
| `exec(cmd, timeout_ms=30_000)` | argv list or string; returns `ExecResult`; `.check()` raises on nonzero exit |
| `sh(script, timeout_ms=30_000)` | sugar for `exec(["sh", "-c", script])` |
| `run_code(code, lang=None, timeout_ms=30_000)` | `lang`: `python`, `bash`, `node`, or `sh`; defaults to the create-time `language` |

### Run something that outlives the call

`exec` SIGKILLs its process group the instant the call returns, so a dev server started that way is already dead when you read the reply. `sbx.process` starts a process the in-VM agent owns instead: `start()` comes back as soon as the guest has forked, and the process keeps running with its output accumulating in a bounded ring buffer.

```python
p = sbx.process.start(["npm", "run", "dev"], cwd="/app")

for ev in p.stream():
    if ev.type in ("stdout", "stderr"):
        print(ev.data, end="")
    if ev.type == "exit":
        break

p.signal("SIGTERM")
```

| `sbx.process` | Notes |
|---|---|
| `start(cmd, cwd=, env=, pty=, cols=, rows=, timeout_ms=)` | fork and return a `Process`; `cmd` is argv or a string (`sh -c`). `timeout_ms` arms a guest-side deadline |
| `list()` | every record the registry holds, including processes that already exited but are still inside the retention window |
| `get(handle)` | reconnect to a process started earlier, by this client or any other; `NotFoundError` once the handle is gone |

| `Process` | Notes |
|---|---|
| `refresh()` | GET the record and update this handle in place |
| `wait(timeout_ms=300_000)` | block until exit, in server-side slices. An expired budget raises `PlatinumTimeoutError` and leaves the process **running** |
| `logs(stdout_offset=0, stderr_offset=0, limit=None, encoding="utf8")` | one offset-addressed read; `encoding="base64"` returns `bytes` for output that is not text |
| `stream(stdout_offset=0, stderr_offset=0, encoding="utf8", max_seconds=1800, max_reconnects=…)` | generator of `stdout` / `stderr` / `reconnect` / `exit` frames. `exit` is the only terminal one: the server's per-connection duration cap is a continuation, so it arrives as a `reconnect` with `reason="max_duration"` and the loop reopens at the offsets it already has. A dropped connection resumes the same way and is **announced** as a `reconnect`, never silent — an invisible reconnect makes a hole in a log indistinguishable from a quiet process. Eviction shows up as a non-zero `dropped` on the chunk that follows the hole; a spent reconnect budget raises `PlatinumConnectionError` |
| `stdin(data, close=False)` | write `str` or `bytes` (1 MiB per call); returns the byte count. Under a PTY these are keystrokes, so `p.stdin("\x03")` is ^C |
| `close_stdin()` | send EOF — the only way an EOF-terminated reader (`sort`, a REPL fed a script) ever finishes |
| `signal(signal, group=None)` | signal by number (`15`) or name (`"SIGTERM"`); the guest defaults to the whole process group |
| `kill()` | SIGKILL the group. The record is retained, so the final logs and the exit code stay readable — safe to call when you are not sure it already finished |
| `resize(cols, rows)` | resize the terminal. PTY processes only (`not_a_pty` otherwise) |

Handles (`p_<hex>`) are minted per agent boot. They survive pause/resume for free, because the registry lives in guest memory and that is exactly what a memory snapshot captures — they do **not** survive a stop/start or a cold boot. Persist the handle and reconnect later with `sbx.process.get(handle)`.

Offsets never advance implicitly: pass back the `stdout_offset` you were given, or two readers tailing one process steal each other's bytes. A non-zero `stdout_dropped` means the ring evicted output before your read reached it.

#### How the process died

A `Process` (after `refresh()`, `wait()`, `list()` or `get()`) carries `exit_code`, and a signal death additionally carries `exit_signal` — the number of the signal that ended it.

```python
p.wait()
if p.exit_signal is not None:
    print(f"killed by signal {p.exit_signal}")
else:
    print(f"exited {p.exit_code}")
```

`exit_signal` is set **only** for a signal death and is `None` otherwise. That is deliberate: 0 is not a signal a process can be killed by, so `None` and `0` would mean the same thing, and folding them keeps `exit_signal is not None` an honest test for "killed". It saves you reversing the 128+N arithmetic in `exit_code` — but the reason it exists is that the arithmetic is ambiguous. A process killed by SIGTERM and one that calls `exit(143)` both report `exit_code == 143`, and only `exit_signal` tells them apart. The wire field is `signal`; it is renamed here because `p.signal()` is the method that *sends* one, and this is the one that came back.

`ProcessLogs` and the stream's `exit` frame declare the same field and pass it through, but the API does not populate it on those two paths today — after a stream ends, `refresh()` is where you find out how the process died.

A guest too old for the managed-process verbs answers 409 `managed_procs_unsupported`. That is a template to rebuild rather than an outage, and `exec` is unaffected on the same box — branch on `e.code == "managed_procs_unsupported"`. See [managed processes](../processes.md).

### Files

`sbx.files` reads and writes anywhere in the guest filesystem. See [filesystem](../filesystem.md).

```python
sbx.files.write("/workspace/app.py", "print('hi')")
data = sbx.files.read("/workspace/app.py")   # bytes

for ev in sbx.files.watch("/workspace", max_seconds=60):
    if ev["event"] == "change":
        print(ev["data"]["type"], ev["data"]["path"])
```

| Method | Notes |
|---|---|
| `read(path)` / `write(path, body)` | `read` returns `bytes`; `body` is `str` or `bytes` |
| `delete(path, recurse=False)` | |
| `list(path)` / `stat(path)` / `mkdir(path)` | |
| `exists(path)` | returns `False` instead of raising |
| `find(path, pattern, max=None)` | filename glob; returns matched paths |
| `grep(path, pattern, max=None)` | content search; returns `file:line:content` lines |
| `replace(path, find, replace, glob="*")` | in-place `sed -E` across files |
| `watch(path, max_seconds=300)` | generator of change events; the server ends it after `max_seconds` |

### Networking

Expose a port through the edge proxy. See [networking](../networking.md).

```python
r = sbx.expose(8000)             # private, HMAC-token URL
print(r["url"])
sbx.expose(8000, public=True)    # public URL, no token
```

| Method | Notes |
|---|---|
| `expose(port, public=None, ttl_seconds=None)` | returns `{url, …}`; `public=True` drops the token |
| `unexpose(port)` | tear the port down; kills all tokens ever minted |
| `exposed_url(port)` | URL of an already-exposed port, else `None` |
| `revoke_expose_token(token, reason=None)` | kill one leaked token; the port stays up |
| `set_egress_policy(mode, cidrs)` | `mode="allow"`: block the listed CIDRs. `mode="deny"`: allow only the listed CIDRs |
| `add_ssh_keys(keys)` | replace the full `/root/.ssh/authorized_keys` set |

**Metrics:** `sbx.metrics()` returns allocated resources plus live cpu/mem/disk. Live values are `None` until the first sample. `sbx.usage(since_ms=None)` returns cumulative billed usage.

### Snapshots and forking

Disk snapshots and clones. See [snapshots](../snapshots.md).

| Method | Notes |
|---|---|
| `snapshot(scrub_env=, clear_tmp=, clear_ssh_keys=)` | point-in-time disk snapshot; the sandbox must run |
| `list_snapshots()` / `delete_snapshot(id)` | snapshots of this sandbox |
| `restore(snapshot_id=None)` | roll this sandbox back (latest when omitted) |
| `clone(snapshot_id=None)` | boot a new sandbox from a snapshot; the source keeps running |
| `fork()` | snapshot and clone in one call |
| `archive()` / `backup()` / `restore_from_backup()` | cold storage |

## Templates

`Template` builds a custom image. Use it inline in `create(image=...)`, or build a named, reusable template. See [templates](../templates.md) and the [declarative builder](../declarative-builder.md).

```python
from platinum import Platinum, Template

client = Platinum()
image = (Template.from_python_image("3.12-slim")
                 .pip_install(["fastapi", "uvicorn"])
                 .workdir("/app"))

# Boot straight from the spec (cache-hit on repeat)
sbx = client.sandboxes.create(image=image, wait_for_running=True, wait_timeout_ms=600_000)

# Or build a reusable named template
result = image.build(client, name="my-agent")
```

Start from `from_image()`, or a shortcut for Python, Node, Bun, Ubuntu, Debian, and Alpine. Chain steps to install packages, copy files, and set env, workdir, user, and entrypoint. Full step list: [declarative builder](../declarative-builder.md).

`build()` waits until the build finishes. Pass `wait_ms=0` to skip the wait and poll later.

## Spend a secret without holding it

`client.secrets` stores an organization credential the sandbox never receives. The egress proxy writes it into the headers you name, for the exact hosts you allow. The value is never returned by any method.

A binding grants the authority to make those requests, not access to the credential. It is not a claim that the sandbox can never read the value: a host you allow that echoes it back discloses it. Allow only hosts that consume the credential — see [secrets](../secrets.md#choose-the-allowed-hosts).

```python
secret = client.secrets.create(
    "search-api",
    f"Bearer {os.environ['SEARCH_API_KEY']}",   # the FINISHED header value
    allow=["api.example.com"],         # exact hostnames, no wildcards
    headers=["authorization"],
)
# attach at create — the egress it needs is applied before the VM boots
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"])
sbx.sh("curl -sS https://api.example.com/v1/search?q=platinum")   # the proxy adds the header
```

Store the finished header value, scheme prefix and all: the proxy writes it verbatim. A client library that refuses to construct without a key takes any placeholder (`OpenAI(api_key="unused")`) — the proxy overwrites the header the guest set.

| `client.secrets` | |
|---|---|
| `create(name, value, *, allow, headers, description?, on_echo?)` | Store a credential; returns metadata |
| `list(limit?, cursor?)` | `{items, total, cursor}` |
| `get(id)` | Metadata plus this secret's live bindings |
| `update(id, description?, allow?, headers?, on_echo?)` | Edit metadata or the routing decision |
| `rotate(id, value)` | New value, same bindings — bound sandboxes are not recreated |
| `delete(id)` | Revoke every binding and erase the value |
| `bind(sandbox_id, secret, alias=…)` | Let one sandbox spend it (`env_name` is the same field, still accepted positionally) |
| `unbind(binding_id)` | Revoke one binding |

| On a sandbox | |
|---|---|
| `sandboxes.create(…, secrets=[...])` | Attach at create (≤16). Entries are `"name"` or `{"secret": …, "alias": …, "header": …}` |
| `sbx.secrets.list()` | What this box carries, and whether it is `armed` / `arming` / `unavailable` |
| `sbx.secrets.set([...])` | Make the attached set be exactly this — re-sending an unchanged set is a no-op |
| `sbx.secrets.detach(alias)` | Drop one, by the key you gave it |

The allowlist is the security boundary: a sandbox can spend the credential against any host on it. A header transform carries a static, pre-formatted credential and cannot carry anything the client computes over (AWS SigV4, HMAC body signing, presigned URLs). Read [secrets](../secrets.md) before you widen an allowlist or design around the boundary.

## Other client methods

| Method | |
|---|---|
| `client.volumes` | `create` / `list` / `get` / `delete` / `attach` / `detach` (see [volumes](../volumes.md)) |
| `client.webhooks` | `create` / `list` / `update` / `delete` / `test` / `deliveries` / `retry_delivery` (see [webhooks](../webhooks.md)) |
| `client.templates` | `build` / `list` / `get` / `delete` (see [templates](../templates.md)) |
| `client.regions.list()` | regions that can place a sandbox now |
| `client.me()` | identity and role of the current API key |
| `client.health.check()` | API health (`{status, ts}`) |
| `client.request(method, path, ...)` | escape hatch for any endpoint, with typed errors and timeouts |
| `client.close()` | close the HTTP client |

API keys, audit, and billing have no typed wrapper. Call `client.request()` with routes from the [API reference](/docs/api). The interactive [terminal](../terminal.md) is a raw WebSocket; connect to it directly.

## Errors

Every SDK exception subclasses `PlatinumError`. It carries `.status`, `.body`, and `.code` (the API's machine-readable code, also part of `str(err)`).

| Error | Raised when |
|---|---|
| `ValidationError` | the request is invalid |
| `AuthenticationError` | the API key is missing, invalid, or revoked |
| `ForbiddenError` | the API key lacks the scope for that call |
| `NotFoundError` | the sandbox, template, or volume does not exist |
| `ConflictError` | the resource is in the wrong state for the call |
| `RateLimitError` | too many requests; back off with `.retry_after_seconds` |
| `ServerError` | the API failed |
| `PlatinumTimeoutError` | a client deadline or a wait helper expired |
| `PlatinumConnectionError` | the connection failed; the original error is on `__cause__` |

The SDK does not retry. Handle `RateLimitError` yourself.

```python
import time
from platinum import ConflictError, NotFoundError, RateLimitError

try:
    sbx.exec("true")
except NotFoundError:
    ...                                   # gone
except ConflictError:
    sbx.start(wait_for_running=True)      # wrong state, e.g. stopped
except RateLimitError as e:
    time.sleep(e.retry_after_seconds or 1)
```

Branch on `.code` for conflict detail, for example `sandbox_not_running`.

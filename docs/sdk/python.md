---
icon: FilePy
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

`create` also accepts lifecycle timers, `ssh_keys`, `gpus`, `metadata`, and `volumes`. `ttl_seconds` (60 to 86400) is a hard lifetime: the sandbox is deleted, not stopped, at `expires_at`. `update(id, ttl_seconds=)` sets a new one, counted from then. The first inline image build can exceed the default wait. Raise `wait_timeout_ms` for it. See [regions](../regions.md), [networking](../networking.md), and [volumes](#volumes).

Each `expose` entry is `{"port": int, "public": bool}`. Read the URLs from the handle with `sbx.exposed_url(port)`.

**Find and list:**

| Method | Returns |
|---|---|
| `sandboxes.get(id)` | raw row (`dict`) |
| `sandboxes.connect(id)` | hydrated `Sandbox` handle (404 raises `NotFoundError`) |
| `sandboxes.list(limit=50, offset=0, state=None, runtime=None)` | `{rows, total, has_more}` |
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
| `resize(cpu=, ram_mb=, disk_gb=)` | stopped sandboxes, or `disk_gb` alone on a running one (grows in place); `disk_gb` can only grow |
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

Use `sbx.process` for a server, build, watcher, or REPL that should keep running
after the starting request returns.

```python
p = sbx.process.start(["npm", "run", "dev"], cwd="/app")

for ev in p.stream():
    if ev.type in ("stdout", "stderr"):
        print(ev.data, end="")
    if ev.type == "stdout" and "ready" in ev.data.lower():
        break                                    # the server is up

p.signal("SIGTERM")
```

`sbx.process.start()` returns a `Process`. Use it to stream or read output, send
input, wait for completion, stop the program, or resize a PTY. Use
`sbx.process.get(handle)` to reconnect later and `sbx.process.list()` to see the
processes in a sandbox.

See [managed processes](../processes.md) for when to use this API and the
[API reference](/docs/api) for its complete contract.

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

**Events:** `sbx.events(limit=None, before=None)` returns what happened to the sandbox, newest first: `{"events": [{"id", "time", "type", "severity", "message", "detail"}], "next_cursor": ...}`. Pass `next_cursor` as `before` for older events.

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

## Volumes

`client.volumes` manages persistent, versioned disks. Mount them at create with `volumes=`, or on a running sandbox with `sbx.volumes`. `vol.files` works without a sandbox. The async client has the same methods, awaited. See [volumes](../volumes.md).

```python
vol = client.volumes.open("data")                      # get or create
vol.files.write("/config.json", '{"debug": true}')

sbx = client.sandboxes.create(
    template="pt-base",
    volumes={"/data": vol, "/models": client.volumes.get("models").read_only()},
    wait_for_running=True,
)
sbx.exec("echo done > /data/result.txt")
r = sbx.volumes.get("/data").commit()                  # durable on return
print(r["commit_id"], r["overwritten"])
```

| `client.volumes` | |
|---|---|
| `open(name)` / `create(name)` | get or create; create only (`VolumeExistsError` when taken) |
| `get(name_or_id)` | a `Volume` handle |
| `list(limit=None, before=None, include_temporary=False)` | iterate every volume, or `.page()` for `volumes` and `next_cursor` |
| `rename(old_name, new_name)` / `delete(name_or_id, missing_ok=False)` | rename, or delete (refused while mounted) |
| `temp()` | a temporary volume, deleted by `close()` or on leaving `with` |
| `limits()` | this organization's volume limits and usage |

| `Volume` | |
|---|---|
| `files.list(path="/", recursive=False, at=None, limit=None)` / `files.stat(path, at=None)` | entries / metadata, at head or a commit or tag |
| `files.read(path, at=None, offset=None, length=None)` / `files.read_text(path, at=None)` | bytes (optionally a range), or text |
| `files.write(path, data, overwrite=True, mode=None)` | write one file as one commit |
| `files.upload(overwrite=False)` | `with ... as up:` then `up.dir(src, dst)`, `up.file(src, dst)`, `up.mkdir(dst)`; the answer is on `up.result`. Data the volume already holds is not sent |
| `files.copy(src, dst, recursive=False, overwrite=False)` / `files.move(src, dst, overwrite=False)` / `files.remove(path, recursive=False)` | change files, one commit each |
| `history(limit=None, before=None)` / `get_commit(ref)` | `{"commits", "next_cursor"}`, newest first; one commit by id, tag, or `head` |
| `tag(name, commit=None)` / `untag(name)` / `tags()` | pin a commit by name |
| `restore(ref)` / `fork(name, at=None)` | make a version current again; start a new volume from one |
| `subdir(path)` / `read_only()` / `optional()` | mount specs for `volumes=` and `attach`; `optional()` sends `required: false` ([Optional mounts](../volumes.md#optional-mounts)) |
| `mounts()` / `refresh()` / `rename(name)` / `delete()` | live mounts, re-read, rename, delete |
| `health(probe=True)` | why the volume is stuck: `status`, `reason`, `reasons` |

| `sbx.volumes` | |
|---|---|
| `attach(path, volume)` / `detach(path, commit=True)` / `list()` | mount on a running sandbox, unmount (commits first), list mounts |
| `get(path).commit()` | commit now, durable on return (`ReadOnlyMountError` on a read-only mount) |
| `get(path).pull()` | commit, then switch to the latest version (`VolumeBusyError` with `.holders` while files are open) |
| `get(path).info()` | mount state and uncommitted bytes |

## Browsers

`client.browsers` manages headless Chromium browsers with persistent profiles. `create` and `resume` wait until CDP is ready, so they allow up to 260 seconds, or the client timeout if that is longer. The async client has the same methods, awaited. See [browsers](../browsers.md).

```python
browser = client.browsers.create(name="checkout-bot", idempotency_key="checkout-bot-1")
pw = p.chromium.connect_over_cdp(browser["cdp_url"])
```

| `client.browsers` | |
|---|---|
| `create(name=, idle_timeout_minutes=, region=, idempotency_key=, profile_id=, fingerprint=, metadata=)` | Create a browser, signed in from a saved profile when `profile_id` is given, presenting the [fingerprint](../browsers.md#fingerprint) drawn from it; returns it with `cdp_url` and `cdp_url_expires_at` |
| `list(limit=, offset=, metadata=)` / `get(browser_id)` | One page `{rows, total, has_more}` / one browser; neither returns a CDP URL. `metadata` keeps the browsers [tagged](../browsers.md#tag-browsers-and-profiles) with every pair |
| `pause(browser_id)` / `resume(browser_id)` | Pause (closes every CDP connection) / resume with a fresh `cdp_url` |
| `cdp_url(browser_id, ttl_seconds=, rotate=)` | Mint `{cdp_url, expires_at}`; `rotate` invalidates every earlier URL |
| `delete(browser_id)` | Delete the browser and its profile permanently |
| `save_profile(browser_id, profile_id)` | Overwrite a saved profile with this running browser's cookies and localStorage |
| `profiles.create(name, exportable=, metadata=)` / `profiles.list(limit=, offset=, metadata=)` / `profiles.get(profile_id)` / `profiles.delete(profile_id)` | Manage [saved profiles](../browsers.md#saved-profiles); reads carry counts and origins, never values. `exportable=False` makes a [sealed profile](../browsers.md#sealed-profiles) |
| `profiles.update(profile_id, exportable=, metadata=)` | Seal a profile (`exportable=False`, permanent) or replace its metadata |
| `profiles.upload(profile_id, state)` / `profiles.download(profile_id)` | Replace or read the state as Playwright `storageState` JSON |
| `signing_keys.create(name=, signature_agent=, private_key=)` / `signing_keys.list()` / `signing_keys.get(key_id)` / `signing_keys.rotate(key_id, overlap_seconds=)` / `signing_keys.delete(key_id)` | Manage your organization's [Web Bot Auth keys](../browsers.md#web-bot-auth); `create(web_bot_auth={"key_id": ...})` signs with one |

## Runners

`client.runners` creates CI runner VMs: Ubuntu sandboxes the API sizes, images and places for build and test work. A runner has a hard lifetime (`ttl_seconds`, default 3600, max 86400): it is deleted at `expires_at`. Named caches are volumes, one per tag in your organization. Each runner mounts its own fork of a cache at `path`. `finish(id, success=True)` keeps the runner's cache writes as the next version (last writer wins). `success=False` drops them. Both delete the runner. A runner that expires or is deleted without a finish drops its cache writes. The async client has the same methods, awaited.

```python
runner = client.runners.create(
    size="4vcpu", caches=[{"tag": "npm", "path": "/root/.npm"}], ttl_seconds=1800,
    wait_for_running=True,
)
p = runner.sandbox.process.start("npm ci && npm test", cwd="/src")
for chunk in p.stream():
    if chunk.type == "stdout":
        print(chunk.data, end="")
done = p.wait()
client.runners.finish(runner.id, success=done.exit_code == 0)
```

| `client.runners` | |
|---|---|
| `create(size=, image=, caches=, ttl_seconds=, name=, region=, env=, ssh_keys=, metadata=, wait_for_running=, wait_timeout_ms=, idempotency_key=)` | `size`: `2vcpu`, `4vcpu`, `8vcpu`, `16vcpu` or `32vcpu`. `image`: `ubuntu-2404` (default) or `ubuntu-2204`. `caches`: up to 8 of `{"tag", "path", "size_gb"?}`; a tag is 1-63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit, and `size_gb` is 1 to 1000. `idempotency_key` (8-255 characters) makes a retried create return the first one's runner, with `replayed` True, instead of a second VM. Returns a `Runner` with `id`, `state`, `expires_at`, `runner` (a dict: `size`, `image`, `expires_at` and each cache's `volume_id`, None on first use, and `fork_volume_id`), `replayed` and `sandbox`, the handle to run commands with |
| `finish(runner_id, success=)` | Keep (`True`) or drop (`False`) the runner's cache writes, then delete it. Returns `{id, success, deleted, caches}`; each cache's `outcome` is `promoting` or `discarding` with a `reason`. A cache that did not stop cleanly is discarded even with `success=True`. If only the delete failed, it returns `deleted` False and `code` `delete_failed` instead of raising; the runner's TTL still deletes it |
| `delete(runner_id)` | Delete the runner without a finish; its cache writes are dropped |
| `caches.list()` / `caches.delete(tag)` | Your organization's caches (`tag`, `size`, `last_used`, `versions`) / delete one and every version of it |

### Log in from CI with OIDC

A CI job can trade its own OIDC token (GitHub Actions, GitLab, Buildkite) for a short-lived API key. An organization admin first creates a trust that names the issuer, the audience, a glob on the token's `sub`, and the scopes the key gets (`pt auth oidc trusts create`). The exchange sends no API key.

```python
client = Platinum.from_oidc(os.environ["CI_JOB_JWT_V2"])
# or, with a client in hand: client.auth.oidc_exchange(jwt) -> {api_key, key_id, expires_at, org_id, scopes, trust_id}
```

A token that matches trusts of more than one organization needs `org_id`: `Platinum.from_oidc(jwt, org_id=...)` or `client.auth.oidc_exchange(jwt, org_id=...)`. Without it the API answers 409 `ambiguous_org`.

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

To leave client code untouched, use placeholder mode instead. The sandbox's env holds a `pt_secret_…` placeholder, and the proxy swaps it for the value where the client put it. Store the bare key. See [Use placeholder mode](../secrets.md#use-placeholder-mode).

```python
client.secrets.create("openai", os.environ["OPENAI_API_KEY"], allow=["api.openai.com"], mode="placeholder")
sbx = client.sandboxes.create(template="pt-base", secrets=[{"secret": "openai", "env": "OPENAI_API_KEY"}])
sbx.sh('curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"')
```

| `client.secrets` | |
|---|---|
| `create(name, value, *, allow, headers?, description?, on_echo?, mode?)` | Store a credential; returns metadata. `mode`: `"header"` (default, `headers` required) or `"placeholder"` |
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
| `NotFoundError` | the sandbox or template does not exist |
| `ConflictError` | the resource is in the wrong state for the call |
| `RateLimitError` | too many requests; back off with `.retry_after_seconds` |
| `ServerError` | the API failed |
| `PlatinumTimeoutError` | a client deadline or a wait helper expired |
| `PlatinumConnectionError` | the connection failed; the original error is on `__cause__` |

Volume calls raise subclasses keyed on `.code`: `VolumeNotFoundError` (a `NotFoundError`), `VolumeExistsError`, `VolumeBusyError` (with `.holders` and `.mounts`), `ReadOnlyMountError` (all `ConflictError`), `QuotaExceededError` (a `ForbiddenError`, with `.limit` and `.max`), and `CommitFailedError` (a `ServerError`, always safe to retry). See [volume errors](../volumes.md#errors).

The SDK retries a `429` or `503` (and a `502` or `504` on a GET or DELETE) up to 3 times with backoff, honoring `Retry-After`; `Platinum(retries=0)` turns that off. A `RateLimitError` means those retries ran out.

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
## Workers

```python
client.workers.deploy("pi-agent", wrangler=platinum.parse_jsonc(Path("wrangler.jsonc").read_text()), bundle=Path("dist/worker.js").read_bytes())
client.workers.list()                      # {"workers": [{name, script_name, version, cells}]}
client.workers.activate("pi-agent", version)
```

## Use with agent frameworks

Optional extras run other frameworks' agent tools in Platinum sandboxes:

| Framework | Install | Guide |
|---|---|---|
| OpenAI Agents SDK | `pip install 'platinum-sdk[openai-agents]'` | [OpenAI Agents SDK](openai-agents.md) |
| LangChain Deep Agents | `pip install 'platinum-sdk[deepagents]'` | [LangChain Deep Agents](deepagents.md) |
| Pydantic AI | `pip install 'platinum-sdk[pydantic-ai]' pydantic-ai-harness` | [Pydantic AI](pydantic-ai.md) |
| Google ADK | `pip install 'platinum-sdk[adk]'` | [Google ADK](adk.md) |


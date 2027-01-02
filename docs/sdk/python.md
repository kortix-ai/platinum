---
icon: FilePy
title: Python SDK
description: The Python client for the Platinum API, sync and async, with every method listed by resource.
---

`platinum-sdk` is the Python client for the Platinum API. This page lists its methods by resource, with one example each. The [TypeScript SDK](typescript.md) page has the same sections in the same order.

## Install

```bash
pip install platinum-sdk
```

The package needs Python 3.9 or later and depends only on `httpx`. It ships type hints (PEP 561). Use it on a server, because the client holds your API key.

Optional extras run other frameworks' agent tools in a sandbox:

| Framework | Install | Guide |
| --- | --- | --- |
| OpenAI Agents SDK | `pip install 'platinum-sdk[openai-agents]'` | [OpenAI Agents SDK](../frameworks/openai-agents.md) |
| LangChain Deep Agents | `pip install 'platinum-sdk[deepagents]'` | [LangChain Deep Agents](../frameworks/deepagents.md) |
| Pydantic AI | `pip install 'platinum-sdk[pydantic-ai]'` | [Pydantic AI](../frameworks/pydantic-ai.md) |
| Google ADK | `pip install 'platinum-sdk[adk]'` | [Google ADK](../frameworks/adk.md) |
| Inspect AI | `pip install 'platinum-sdk[inspect-ai]'` | [Inspect AI](../frameworks/inspect-ai.md) |
| smolagents | `pip install 'platinum-sdk[smolagents]'` | [smolagents](../frameworks/smolagents.md) |

## Create a client

Create a client with your API key and the API URL.

```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)
r = sbx.exec(["echo", "hello"])
print(r.exit_code, r.stdout)   # 0 'hello\n'
sbx.delete()
client.close()
```

| Argument | Default |
| --- | --- |
| `token` | `PT_TOKEN`. The constructor raises `ValueError` when neither is set |
| `api_url` | `PLATINUM_API_URL`, then `PT_API_URL`, then `https://api.platinum.dev` |
| `timeout` | `60.0` seconds, the deadline for one request |
| `retries` | `3`. See [Handle errors and retries](#handle-errors-and-retries) |
| `transport` | The default `httpx` transport |

Close the client with `client.close()`, or use it as a context manager (`with Platinum() as client:`).

### Use the async client

`AsyncPlatinum` has the same methods and arguments as `Platinum`. Await each call.

```python
from platinum import AsyncPlatinum

async with AsyncPlatinum() as client:
    sbx = await client.sandboxes.create(template="pt-base", wait_for_running=True)
    print((await sbx.exec(["uname", "-a"])).stdout)
    async for row in client.sandboxes.iter(state="running"):
        print(row["id"])
    await sbx.delete()
```

Close a standalone async client with `await client.aclose()`.

### Log in from CI with OIDC

A CI job can trade its own OIDC token (GitHub Actions, GitLab, Buildkite) for a short-lived API key. An organization admin first creates a trust with `pt auth oidc trusts create`. The trust names the issuer, the audience, a glob on the token's `sub`, and the scopes the key gets. The exchange sends no API key.

```python
client = Platinum.from_oidc(os.environ["CI_JOB_JWT_V2"])
# or, with a client in hand: client.auth.oidc_exchange(jwt) -> {api_key, key_id, expires_at, org_id, scopes, trust_id}
```

A token that matches trusts of more than one organization needs `org_id`: `Platinum.from_oidc(jwt, org_id=...)` or `client.auth.oidc_exchange(jwt, org_id=...)`. Without it, the API answers 409 `ambiguous_org`. `AsyncPlatinum.from_oidc` works the same way.

## Manage sandboxes

Create a sandbox by template name. `wait_for_running=True` returns when the sandbox is `running`.

```python
sbx = client.sandboxes.create(
    template="pt-base", name="worker-1", cpu=2, ram_mb=2048, env={"STAGE": "dev"},
    wait_for_running=True,
)
page = client.sandboxes.list(state="running", limit=20)
# {"rows": [...], "total": ..., "offset": 0, "limit": 20, "has_more": ...}
```

`create(**kwargs)` returns a `Sandbox` handle. Pass `template` or `image` (a [`Template`](#build-templates) builder), not both. The other keyword arguments are `name`, `region`, `runtime`, `pool`, `pool_fallback`, `cpu`, `ram_mb`, `disk_gb`, `env`, `ssh_keys`, `language`, `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`, `auto_resume`, `parent_id`, `metadata`, `expose`, `network`, `secrets`, `volumes` and `ttl_seconds`. See [Sandboxes](../sandboxes.md) for what each one does.

`ttl_seconds` (60 to 86400) is a hard lifetime. The sandbox is deleted, not stopped, at `expires_at`. `update(sandbox_id, ttl_seconds=)` sets a new one, counted from then.

`wait_for_running` and `wait_timeout_ms` control the wait. A wait that expires raises `PlatinumTimeoutError`.

| `client.sandboxes` | Returns |
| --- | --- |
| `create(**kwargs)` | `Sandbox` |
| `get(sandbox_id)` | The sandbox state (`dict`) |
| `connect(sandbox_id)` | `Sandbox` for an existing sandbox. Raises `NotFoundError` when it does not exist |
| `list(limit=50, offset=0, state=None, runtime=None, parent_id=None, roots_only=False)` | `{rows, total, offset, limit, has_more}` |
| `iter(state=None, page_size=100)` | A generator over every sandbox |
| `children(sandbox_id)` | The sandboxes created with `parent_id=sandbox_id` |
| `rename(sandbox_id, name)` | The sandbox state. `None` clears the name |
| `update(sandbox_id, name=None, auto_resume=None, ttl_seconds=None)` | The sandbox state. `ttl_seconds` sets a new hard lifetime, counted from now |
| `delete(sandbox_id)` | `None` |

### Control a sandbox

| `Sandbox` | Returns |
| --- | --- |
| `refresh()` | The sandbox state |
| `wait_running(timeout=30.0, interval=0.25)` | The state once `running`. A failed state raises |
| `wait_state(target, timeout=30.0, interval=0.25)` | The state once it reaches `target` |
| `stop(wait_for_stopped=False, wait_timeout_ms=None)` | `{id, state}`. The disk and identity stay |
| `start(wait_for_running=False, wait_timeout_ms=None)` | `{id, state}` |
| `pause()` / `resume()` | `None` |
| `resize(cpu=None, ram_mb=None, disk_gb=None)` | The new size. Resize a stopped sandbox, or grow the disk of a running one |
| `rename(name)` | The sandbox state |
| `set_env(env)` | The env keys. A `None` value removes a key |
| `set_auto_resume(enabled)` | The sandbox state |
| `archive()` | `None` |
| `delete()` / `kill()` | `None` |
| `metrics()` | Live CPU, memory and disk |
| `usage(since_ms=None)` | Billed usage |
| `events(limit=None, before=None)` | `{events, next_cursor}`, newest first |

### Snapshot and fork a sandbox

| `Sandbox` | Returns |
| --- | --- |
| `snapshot(name=None, scrub_env=None, clear_tmp=None, clear_ssh_keys=None)` | The new snapshot |
| `list_snapshots()` | The snapshots of this sandbox |
| `delete_snapshot(snapshot_id)` | `{id, deleted}` |
| `restore(snapshot_id=None)` | `{id, snapshot_id, state}`. The latest snapshot when you omit the id |
| `clone(snapshot_id=None)` | A new sandbox from a snapshot. The source keeps running |
| `fork()` | A running copy, from a snapshot taken now |
| `backup()` / `restore_from_backup()` | An off-host backup, and a cold boot from the latest one |

See [Snapshots](../snapshots.md).

## Work inside a sandbox

### Run a command

Run a command by passing an argv list or a shell string.

```python
r = sbx.exec(["python3", "-c", "print(2 + 2)"])
r.check()                                    # raises when exit_code is not 0
print(r.exit_code, r.stdout, r.stderr)

code = sbx.run_code("print(2 + 2)", lang="python")
print(code.stdout)                           # '4\n'
```

| `Sandbox` | Returns |
| --- | --- |
| `exec(cmd, timeout_ms=30000)` | `ExecResult`. A list runs directly, a string runs in `sh -c` |
| `sh(script, timeout_ms=30000)` | `ExecResult`, the same as `exec(["sh", "-c", script])` |
| `run_code(code, lang=None, timeout_ms=30000)` | `ExecResult`. `lang` is `python`, `bash`, `node` or `sh` |

The output comes back when the command exits. See [Exec](../exec.md).

### Run something that outlives the call

Start a long-running process with `sbx.process.start`. It keeps running after the call returns.

```python
p = sbx.process.start(["npm", "run", "dev"], cwd="/app")
for ev in p.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
    if ev.type == "stdout" and "ready" in ev.data.lower():
        break
p.signal("SIGTERM")
```

| `sbx.process` | Returns |
| --- | --- |
| `start(cmd, cwd=None, env=None, pty=None, cols=None, rows=None, timeout_ms=None)` | `Process` |
| `list()` | The processes in this sandbox |
| `get(handle)` | `Process` for an existing process |

`Process` has `refresh()`, `logs()`, `stream()`, `stdin(data)`, `close_stdin()`, `signal(sig)`, `kill()`, `resize(cols, rows)` and `wait()`. See [Processes](../processes.md).

### Work with files

Write and read files by absolute path.

```python
sbx.files.write("/tmp/hello.txt", "hi")
data = sbx.files.read("/tmp/hello.txt")   # b'hi'
print(sbx.files.list("/tmp"))
# [{"name": "hello.txt", "size": 2, "mode": 420, "is_dir": False}]
```

| `sbx.files` | Returns |
| --- | --- |
| `read(path)` | `bytes` |
| `write(path, body, atomic=False)` | `None`. `body` is `str` or `bytes` |
| `replace_file(path, body)` | `None`. Replaces the file in one step |
| `delete(path, recurse=False)` | `None` |
| `exists(path)` | `bool` |
| `list(path)` / `stat(path)` / `mkdir(path)` | Entries / metadata / `None` |
| `find(path, pattern, max=None)` | Paths that match a filename glob |
| `grep(path, pattern, max=None)` | `file:line:content` strings |
| `replace(path, find, replace, glob="*")` | `{ok, stdout, stderr}` |
| `watch(path, interval_ms=None, max_seconds=300)` | A generator of `ready`, `change` and `heartbeat` events. It ends after `max_seconds` |

The Python SDK has no ranged read of a sandbox file. Read part of a file with `exec`, for example `tail -c`. See [Filesystem](../filesystem.md) for the size limits.

### Expose a port

Expose a port by number. The URL is private and carries a token, unless you pass `public=True`.

```python
res = sbx.expose(8000)
# {"sandbox_id": ..., "port": 8000, "url": ..., "token": ..., "public": False, "protocol": "http"}
print(sbx.exposed_url(8000))
sbx.unexpose(8000)
```

| `Sandbox` | Returns |
| --- | --- |
| `expose(port, public=None, ttl_seconds=None, protocol=None, proxy_protocol=None, direct=None)` | The exposure. `protocol="tcp"` exposes a raw TCP port |
| `unexpose(port)` | `None`. Every token for the port stops working |
| `exposed_url(port)` | The URL, or `None` |
| `revoke_expose_token(token, reason=None)` | `{ok}`. The port stays exposed |
| `set_egress_policy(mode, cidrs)` | `{ok, mode, cidrs}` |
| `update_network(network)` / `get_network()` | The network policy in force |
| `add_ssh_keys(keys)` | `{ok, count}`. Replaces the authorized keys |

See [Networking](../networking.md).

## Manage volumes

Create a volume, write a file to it, and mount it at create.

```python
vol = client.volumes.open("data")   # get or create
vol.files.write("/config.json", '{"debug": true}')

sbx = client.sandboxes.create(template="pt-base", volumes={"/data": vol}, wait_for_running=True)
sbx.exec("echo done > /data/result.txt")
r = sbx.volumes.get("/data").commit()
# {"commit_id": "vc_…", "outcome": "fast", "head_commit_id": "vc_…", "overwritten": [], …}
print(vol.files.read_text("/result.txt"))   # 'done\n'
```

| `client.volumes` | Returns |
| --- | --- |
| `open(name, type=None)` | `Volume`. Creates it when the name is free |
| `create(name, type=None)` | `Volume`. Raises `VolumeExistsError` when the name is taken |
| `get(name_or_id)` | `Volume` |
| `list(limit=None, before=None, include_temporary=False)` | Iterate it for every volume, or call `.page()` for one page with `volumes` and `next_cursor` |
| `rename(old_name, new_name)` | `Volume` |
| `delete(name_or_id, missing_ok=False)` | `None`. Refused while the volume is mounted |
| `temp()` | A temporary `Volume`. `close()` or leaving `with` deletes it |
| `limits()` | The volume limits and usage of your organization |
| `s3_credentials(volume=None, prefix=None, access=None, ttl_seconds=None, max_object_bytes=None, content_types=None)` | [S3 credentials](../volumes-s3.md#get-credentials) for your API key, or for one volume |
| `s3_config(name_or_id)` / `set_s3_config(name_or_id, config)` | The volume's [S3 settings](../volumes-s3.md#set-cors-lifecycle-and-upload-rules) |

`type` is `"sharedfs"` for a [Drive](../volumes.md#pick-a-type) (the default) or `"block"` for a Disk.

| `Volume` | Returns |
| --- | --- |
| `files.list(path="/", recursive=False, at=None, limit=None)` / `files.stat(path, at=None)` | Entries / metadata, at head or at a commit or tag |
| `files.read(path, at=None, offset=None, length=None)` / `files.read_text(path, at=None)` | Bytes, optionally a range / text |
| `files.write(path, data, overwrite=True, mode=None)` | The commit. One write is one commit |
| `files.upload(overwrite=False)` | Use `with ... as up:`, then `up.dir(src, dst)` and `up.file(src, dst)`. The result is on `up.result`. Data the volume already holds is not sent |
| `files.copy(src, dst, ...)` / `files.move(src, dst, ...)` / `files.remove(path, ...)` | The commit |
| `files.usage(path="/")` | The size of a folder |
| `history(limit=None, before=None)` | `{commits, next_cursor}`, newest first |
| `get_commit(ref)` / `diff(from_=None, to=None, path=None)` | One commit / the changed files |
| `tag(name, commit=None)` / `untag(name)` / `tags()` | Named commits |
| `restore(ref)` / `fork(name, at=None)` | A new head commit / a new `Volume`, as a [branch](../volumes-branches.md) |
| `subdir(path)` / `read_only()` / `optional()` | Mount specs for `volumes=` and `attach` |
| `convert(to, dry_run=False)` / `conversion()` | Starts making the volume a Drive (`"shared"`) or a Disk (`"block"`) / the latest conversion |
| `mounts()` / `health()` | The live mounts / why a volume is stuck |
| `refresh()` / `rename(name)` / `delete()` | The volume, re-read or renamed / `None` |

| `sbx.volumes` | Returns |
| --- | --- |
| `attach(path, volume)` | The mount. Mounts a volume on a running sandbox |
| `detach(path, commit=True, timeout=None)` | `{commit}`, once the volume is out of the sandbox. `commit` is `None` when the detach made none, or when a slow one cannot tell. Commits first unless `commit=False` |
| `list()` | The mounts of this sandbox |
| `get(path).commit()` | The commit, durable when the call returns |
| `get(path).pull()` | Commits, then moves the mount to the latest head |
| `get(path).info()` | The mount state |

See [Volumes](../volumes.md).

## Manage browsers

Create a browser and connect to it over CDP.

```python
from playwright.sync_api import sync_playwright

browser = client.browsers.create(name="checkout-bot", idempotency_key="checkout-bot-1")
with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
    # … drive pages with Playwright …
client.browsers.delete(browser["id"])
```

| `client.browsers` | Returns |
| --- | --- |
| `create(name=None, idle_timeout_minutes=None, region=None, idempotency_key=None, profile_id=None, fingerprint=None, proxy=None, cdp_access=None, headful=None, web_bot_auth=None, metadata=None, record=None, viewport=None, start_url=None)` | The browser with `cdp_url` and `cdp_url_expires_at`. See [Browsers](../browsers.md#create-a-browser) for each option. `start_url` [opens a page](../browsers.md#open-a-page-at-create) before it returns |
| `list(limit=None, offset=None, metadata=None)` | `{rows, total, has_more}`. Rows carry no CDP URL. `metadata` keeps the browsers [tagged](../browsers-manage.md#tag-browsers-and-profiles) with every pair |
| `get(browser_id)` | The browser |
| `pause(browser_id)` | The browser. Every CDP connection closes |
| `resume(browser_id)` | The browser with a fresh `cdp_url` |
| `cdp_url(browser_id, ttl_seconds=None, rotate=None)` | `{cdp_url, expires_at}`. `rotate` stops every earlier URL and live link |
| `live_url(browser_id, mode=None, ttl_seconds=None, allowed_origins=None, allow_subdomains=None)` / `revoke_live_url(browser_id, link_id)` | A [live link](../browsers-manage.md#share-a-live-view) `{id, url, cdp_url, expires_at}`, [limited to origins](../browsers-manage.md#limit-a-link-to-origins) with `allowed_origins` / `{id, revoked: True}` |
| `handoff.start(browser_id, instructions=None, timeout_seconds=None, block=None, mode=None)` / `handoff.get(browser_id)` / `handoff.complete(browser_id, result=None, note=None)` | A live link with its `handoff` / `{handoff}`. See [Hand off to a person](../browsers-manage.md#hand-off-to-a-person) |
| `recordings.list(browser_id, limit=None, before=None)` / `recordings.get(browser_id, recording_id)` / `recordings.delete(browser_id, recording_id)` | `{rows, has_more}`, newest first / the recording with its MP4 `url` / `{id, deleted}`. See [Record sessions](../browsers-recordings.md) |
| `delete(browser_id)` | `{id, status: "deleted"}`. The profile goes too |
| `save_profile(browser_id, profile_id, require_origins=None, min_cookies=None)` | The saved profile. It holds the browser's cookies and localStorage. `require_origins` [guards the save](../browsers-profiles.md#guard-a-save): `ConflictError` `profile_save_refused` when the browser holds too few cookies for them |
| `profiles.create(name, exportable=None, metadata=None)` / `profiles.list(limit=None, offset=None, metadata=None)` / `profiles.get(profile_id)` / `profiles.delete(profile_id)` | [Saved profiles](../browsers-profiles.md). Reads carry counts and origins, never values. `exportable=False` [seals](../browsers-profiles.md#seal-a-profile) a profile |
| `profiles.update(profile_id, exportable=None, metadata=None)` | The profile, sealed (`exportable=False`, permanent) or with new metadata |
| `profiles.upload(profile_id, state)` / `profiles.download(profile_id)` | The profile / its Playwright `storageState` JSON |
| `signing_keys.create(name=None, signature_agent=None, private_key=None)` / `signing_keys.list()` / `signing_keys.get(key_id)` / `signing_keys.rotate(key_id, overlap_seconds=None, private_key=None)` / `signing_keys.delete(key_id)` | Your organization's [Web Bot Auth keys](../browsers-identity.md#create-a-signing-key). Never the private key |

`create` and `resume` wait until CDP is ready. Their deadline is 260 seconds, or `timeout` when it is longer. `create` takes no `max_duration_minutes` or `on_expire`. Send those with `client.request`. See [Browsers](../browsers.md).

## Run CI work on runners

`client.runners` creates CI runner VMs. A runner is an Ubuntu sandbox that the API sizes, images and places for build and test work. It has a hard lifetime (`ttl_seconds`, default 3600, max 86400) and is deleted at `expires_at`.

Named caches are volumes, one per tag in your organization. Each runner mounts its own fork of a cache at `path`. `finish(id, success=True)` keeps the runner's cache writes as the next version, and the last writer wins. `success=False` drops them. Both delete the runner. A runner that expires, or is deleted without a finish, drops its cache writes.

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

| `client.runners` | Returns |
| --- | --- |
| `create(size=, image=, caches=, ttl_seconds=, name=, region=, env=, ssh_keys=, metadata=, wait_for_running=, wait_timeout_ms=, idempotency_key=)` | A `Runner` with `id`, `state`, `expires_at`, `runner`, `replayed` and `sandbox`, the handle to run commands with. `runner` is a dict with `size`, `image`, `expires_at` and each cache's `volume_id` (`None` on first use) and `fork_volume_id` |
| `finish(runner_id, success=)` | `{id, success, deleted, caches}`. It keeps (`True`) or drops (`False`) the cache writes, then deletes the runner |
| `delete(runner_id)` | `None`. The runner's cache writes are dropped |
| `caches.list()` / `caches.delete(tag)` | Your organization's caches (`tag`, `size`, `last_used`, `versions`) / deletes one and every version of it |

| `create` argument | Values |
| --- | --- |
| `size` | `2vcpu`, `4vcpu`, `8vcpu`, `16vcpu` or `32vcpu` |
| `image` | `ubuntu-2404` (default) or `ubuntu-2204` |
| `caches` | Up to 8 of `{"tag", "path", "size_gb"?}`. A tag is 1 to 63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. `size_gb` is 1 to 1000 |
| `idempotency_key` | 8 to 255 characters. A retried create returns the first runner, with `replayed` set to `True`, instead of a second VM |

In a `finish` result, each cache's `outcome` is `promoting` or `discarding`, with a `reason`. A cache that did not stop cleanly is discarded even with `success=True`. When only the delete failed, `finish` returns `deleted` set to `False` and `code` set to `delete_failed` instead of raising. The runner's TTL still deletes it.

The async client has the same methods.

## Build templates

Build a template from an image and a chain of steps.

```python
from platinum import Template

image = (Template.from_python_image("3.12-slim")
         .pip_install(["fastapi", "uvicorn"])
         .workdir("/app"))

image.build(client, "my-api")
sbx = client.sandboxes.create(template="my-api", wait_for_running=True)
```

You can also pass `image=` to `sandboxes.create` without a build. Raise `wait_timeout_ms` for the first create, because it builds the image. The async client builds with `await client.templates.build(image, "my-api")`.

| `Template` | Returns |
| --- | --- |
| `from_image(ref)` | A builder. `from_python_image`, `from_node_image`, `from_bun_image`, `from_ubuntu_image`, `from_debian_image` and `from_alpine_image` take a version |
| `env(key, value)` / `workdir(path)` / `user(user)` | The builder |
| `run_cmd(cmd)` / `pip_install(pkgs)` / `npm_install(pkgs)` / `apt_install(pkgs)` | The builder |
| `copy(src, dst, mode=None)` / `entrypoint(cmd)` / `ready_cmd(cmd)` | The builder |
| `build(client, name, version="1.0.0", wait_ms=300000)` | `{id, name, state}` once the build ends. `wait_ms=0` returns at once |

| `client.templates` | Returns |
| --- | --- |
| `list()` | The templates you can use |
| `get(template_id)` | One template with its build fields |
| `delete(template_id)` | `None`. Refused while a sandbox uses it |

See [Templates](../templates.md).

## Spend a secret without holding it

Store a credential that a sandbox can spend but never reads. The proxy writes it into the headers you name, for the hosts you allow.

```python
client.secrets.create(
    "search-api",
    f"Bearer {os.environ['SEARCH_API_KEY']}",
    allow=["api.example.com"],
    headers=["authorization"],
)
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"])
```

| `client.secrets` | Returns |
| --- | --- |
| `create(name, value, allow=, headers=, description=None, on_echo=None)` | The secret metadata. No method returns the value |
| `list(limit=None, cursor=None)` | A page of secrets |
| `get(secret_id)` | The metadata and the live bindings |
| `update(secret_id, name=None, description=None, allow=None, headers=None, on_echo=None)` | The metadata |
| `rotate(secret_id, value)` | The metadata. Bound sandboxes keep their bindings |
| `delete(secret_id)` | Revokes every binding and erases the value |
| `bind(sandbox_id, secret, alias=None)` / `unbind(binding_id)` | The binding |

| `sbx.secrets` | Returns |
| --- | --- |
| `list()` | The secrets this sandbox carries, and their state |
| `set(entries)` | The new set. The attached set becomes exactly `entries` |
| `detach(alias)` | The new set |

An entry is a secret name, or `{"secret": ..., "alias": ..., "header": ...}`. Read [Secrets](../secrets.md) before you choose the allowed hosts.

## Call other endpoints

| Method | Returns |
| --- | --- |
| `client.webhooks.create(url, secret=None, events=None)` | The webhook, with its signing secret once |
| `client.webhooks.list()` / `update(webhook_id, ...)` / `delete(webhook_id)` | Webhooks |
| `client.webhooks.test(webhook_id)` / `deliveries(webhook_id, ...)` / `retry_delivery(webhook_id, delivery_id)` | Deliveries |
| `client.regions.list()` | `[{"region": "eu-west", "label": "EU West", "gpuAvailable": False}, …]` |
| `client.me()` | `{orgId, role, userId, orgRole}` |
| `client.health.check()` | `{status, ts, version, commit}` |
| `client.request(method, path, json=None, query=None, ...)` | The parsed response, with the same errors and retries |

Use `client.request` for API keys, the audit log and billing. The [API reference](/docs/api) lists every route. See [Webhooks](../webhooks.md).

## Handle errors and retries

Every error subclasses `PlatinumError`, with `.status`, `.code` and `.body`. Catch a subclass, or branch on `.code`.

```python
from platinum import ConflictError, NotFoundError, RateLimitError

try:
    client.sandboxes.get("sbx_missing")
except NotFoundError as e:
    print(e.status, e.code)            # 404 sandbox_not_found
except ConflictError as e:
    print(e.code)                      # e.g. sandbox_not_running
except RateLimitError as e:
    print(e.retry_after_seconds)
```

| Error | When |
| --- | --- |
| `ValidationError` | `400` or `422`: the request is invalid |
| `AuthenticationError` | `401`: the key is missing, invalid or revoked |
| `ForbiddenError` | `403`: the key lacks the scope |
| `NotFoundError` | `404`: the resource does not exist |
| `ConflictError` | `409`: the resource is in the wrong state |
| `RateLimitError` | `429` after the retries ran out. Read `.retry_after_seconds` |
| `ServerError` | A `5xx` answer |
| `PlatinumTimeoutError` | A client deadline or a wait expired |
| `PlatinumConnectionError` | The connection failed. The cause is on `__cause__` |

Volume calls raise subclasses keyed on `.code`. These are `VolumeNotFoundError`, `VolumeExistsError`, `VolumeBusyError` (with `.holders` and `.mounts`), `ReadOnlyMountError`, `QuotaExceededError` (with `.limit` and `.max`), `CommitFailedError` and `VolumeLockedError`. See [Volumes](../volumes.md).

The client retries a request up to `retries` times (default 3), with backoff. It waits for `Retry-After` when the API sends it. These requests are retried:

- a request the API marks as retryable;
- a `429` or `503` answer, on any method;
- a `502` or `504` answer, a timeout or a dropped connection, on `GET`, `HEAD`, `OPTIONS` and `DELETE`;
- a connection that never opened, on any method.

All retries stay inside the request's `timeout`. Set `retries=0` to turn them off.

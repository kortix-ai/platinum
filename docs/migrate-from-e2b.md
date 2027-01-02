---
title: Migrate from E2B
sidebarTitle: From E2B
description: Map E2B SDK calls to Platinum SDK calls, port E2B templates, and see what behaves differently.
---

Platinum runs untrusted and AI-generated code in isolated sandboxes. This page maps E2B SDK calls to Platinum SDK calls, so you can port code that uses `e2b` or `@e2b/code-interpreter`. It is for engineers who know the E2B SDK and are new to Platinum.

To keep your E2B code instead, point the E2B SDK at Platinum with two environment variables. See [E2B SDK compatibility](sdk/e2b.md), and [what carries over and what it costs](/blog/e2b-compatible-sandbox).

## Install the SDK

Install the Platinum SDK in place of the E2B packages.

```ts
npm install @platinum-dev/sdk
```

```python
pip install "platinum-sdk>=0.7"
```

```bash
npm install -g @platinum-dev/cli
```

```curl
# Nothing to install. Send requests to $PT_API_URL with your API key.
```

## Authenticate

E2B reads `E2B_API_KEY`. Platinum reads `PT_TOKEN`. Create a key in the [dashboard](https://www.platinum.dev/dashboard#apikeys) or with `pt login`. See [API keys](api-keys.md).

```bash
export PT_TOKEN=pt_live_…
export PT_API_URL=https://api.platinum.dev
```

| Variable | Read by | Meaning |
|---|---|---|
| `PT_TOKEN` | TypeScript SDK, Python SDK, `pt` CLI | The API key. |
| `PLATINUM_API_KEY` | `pt` CLI only | The API key. It wins over `PT_TOKEN`. |
| `PLATINUM_API_URL`, else `PT_API_URL` | TypeScript SDK, Python SDK, `pt` CLI | The API base URL. The default is `https://api.platinum.dev`. The cURL examples below read `PT_API_URL`. `platinum-sdk` before 0.7.0 has no hosted default: upgrade it. |

With `PT_TOKEN` set, `new Platinum()` (TypeScript) and `Platinum()` (Python) need no arguments. To pass the key in code, use `token` where E2B uses `apiKey` or `api_key`.

## Map E2B calls to Platinum

E2B creates a sandbox with a static call: `Sandbox.create()`. Platinum creates it through a client: `client.sandboxes.create()`. In the table, `sbx` is the handle that `create` or `connect` returns.

| E2B | Platinum TypeScript | Platinum Python | Page |
|---|---|---|---|
| [`Sandbox.create()`](https://docs.e2b.dev/sandbox) | `client.sandboxes.create({}, { waitForRunning: true })` | `client.sandboxes.create(wait_for_running=True)` | [Create](sandboxes.md#create-a-sandbox) |
| [`Sandbox.create("my-tpl")`](https://docs.e2b.dev/template/quickstart) | `client.sandboxes.create({ template: "my-tpl" })` | `client.sandboxes.create(template="my-tpl")` | [Create](sandboxes.md#create-a-sandbox) |
| [`Sandbox.connect(id)`](https://docs.e2b.dev/sandbox/connect) | `client.sandboxes.connect(id)` | `client.sandboxes.connect(id)` | [Find](sandboxes.md#find-a-sandbox) |
| [`getInfo()` / `get_info()`](https://docs.e2b.dev/sandbox) | `client.sandboxes.get(id)` | `client.sandboxes.get(id)` | [Find](sandboxes.md#find-a-sandbox) |
| [`Sandbox.list()`](https://docs.e2b.dev/sandbox/list) | `client.sandboxes.list({ state: "running" })` | `client.sandboxes.list(state="running")` | [Find](sandboxes.md#find-a-sandbox) |
| [`commands.run(cmd)`](https://docs.e2b.dev/commands) | `sbx.exec(cmd)` | `sbx.exec(cmd)` | [Run a command](exec.md#run-a-command) |
| [`commands.run(cmd, { background: true })`](https://docs.e2b.dev/commands/background) | `sbx.process.start({ cmd })` | `sbx.process.start(cmd)` | [Managed processes](processes.md) |
| [`command.wait()` / `command.kill()`](https://docs.e2b.dev/commands/background) | `p.wait()` / `p.kill()` | `p.wait()` / `p.kill()` | [Managed processes](processes.md) |
| [`runCode(code)` / `run_code(code)`](https://docs.e2b.dev/code-interpreting/analyze-data-with-ai) | `sbx.runCode(code, { context: "main" })` | `sbx.run_code(code, context="main")` | [Run code](exec.md#keep-state-between-calls) |
| [`files.read(path)`](https://docs.e2b.dev/filesystem/read-write) | `sbx.files.read(path)` returns `Uint8Array` | `sbx.files.read(path)` returns `bytes` | [Read and write](filesystem.md#read-and-write) |
| [`files.write(path, data)`](https://docs.e2b.dev/filesystem/read-write) | `sbx.files.write(path, data)` | `sbx.files.write(path, data)` | [Read and write](filesystem.md#read-and-write) |
| [`files.list(path)`](https://docs.e2b.dev/sdk-reference/js-sdk/v2.63.0/sandbox-filesystem) | `sbx.files.list(path)` | `sbx.files.list(path)` | [List, stat, mkdir](filesystem.md#list-stat-mkdir) |
| [`makeDir` · `remove` · `exists` · `getInfo`](https://docs.e2b.dev/sdk-reference/js-sdk/v2.63.0/sandbox-filesystem) | `files.mkdir` · `files.delete` · `files.exists` · `files.stat` | `files.mkdir` · `files.delete` · `files.exists` · `files.stat` | [Filesystem](filesystem.md) |
| [`watchDir(path, onEvent)`](https://docs.e2b.dev/sdk-reference/js-sdk/v2.63.0/sandbox-filesystem) | `sbx.files.watch(path)` (async iterator) | `sbx.files.watch(path)` (generator) | [Watch for changes](filesystem.md#watch-for-changes) |
| Upload with [`files.write`](https://docs.e2b.dev/filesystem/upload), download with [`files.read`](https://docs.e2b.dev/filesystem/download) | `sbx.files.write` / `sbx.files.read` | `sbx.files.write` / `sbx.files.read` | [Read and write](filesystem.md#read-and-write) |
| [`getHost(port)` / `get_host(port)`](https://docs.e2b.dev/network/public-url) | `(await sbx.expose(port)).url` | `sbx.expose(port)["url"]` | [Expose a port](networking.md#expose-a-port-after-create) |
| [`timeoutMs` / `timeout` at create](https://docs.e2b.dev/sandbox) | `client.sandboxes.create({ ttl_seconds: 300 })` (deletes it after 300 s), or `{ auto_stop_minutes: 15 }` (stops it after 15 idle minutes) | `client.sandboxes.create(ttl_seconds=300)`, or `auto_stop_minutes=15` | [Auto-stop & cleanup](sandboxes-auto-stop.md) |
| [`setTimeout()` / `set_timeout()`](https://docs.e2b.dev/sandbox) | `client.sandboxes.update(id, { ttl_seconds: 600 })` | `client.sandboxes.update(id, ttl_seconds=600)` | [Auto-stop & cleanup](sandboxes-auto-stop.md#delete-a-sandbox-after-a-fixed-time) |
| [`pause()`](https://docs.e2b.dev/sandbox/persistence) | `sbx.pause()` | `sbx.pause()` | [Lifecycle](sandboxes-lifecycle.md) |
| [`Sandbox.connect(id)` on a paused sandbox](https://docs.e2b.dev/sandbox/persistence) | `sbx.start({ waitForRunning: true })` or `sbx.resume()` | `sbx.start(wait_for_running=True)` or `sbx.resume()` | [Lifecycle](sandboxes-lifecycle.md) |
| [`kill()`](https://docs.e2b.dev/sandbox) | `sbx.delete()` (alias `sbx.kill()`) | `sbx.delete()` (alias `sbx.kill()`) | [Delete](sandboxes.md#delete-a-sandbox) |
| [`Template().fromImage(ref)`](https://docs.e2b.dev/template/base-image) with [`Template.build()`](https://docs.e2b.dev/template/quickstart) | `Template.fromImage(ref).build(client, { name })` | `Template.from_image(ref).build(client, name)` | [Templates](#templates) |
| [`e2b.Dockerfile`](https://docs.e2b.dev/migration/template-v2) | A template from an image, or a step chain | A template from an image, or a step chain | [Templates](#templates) |
| [`envs` at create](https://docs.e2b.dev/sandbox/environment-variables) | `client.sandboxes.create({ env })` | `client.sandboxes.create(env={...})` | [Create](sandboxes.md#create-a-sandbox) |
| [`commands.run(cmd, { envs })`](https://docs.e2b.dev/sandbox/environment-variables) | `sbx.process.start({ cmd, env })` | `sbx.process.start(cmd, env={...})` | [Managed processes](processes.md) |
| [`metadata` at create](https://docs.e2b.dev/sandbox/metadata) | `client.sandboxes.create({ metadata })` | `client.sandboxes.create(metadata={...})` | [Create](sandboxes.md#create-a-sandbox) |
| [`allowInternetAccess: false`](https://docs.e2b.dev/network/internet-access) | `client.sandboxes.create({ allowInternetAccess: false })` | `client.sandboxes.create(allow_internet_access=False)` | [Block internet access](egress.md#block-internet-access) |
| [`network: { allowOut, denyOut }`](https://docs.e2b.dev/network/internet-access) | `client.sandboxes.create({ network: { allowOut, denyOut } })` | `client.sandboxes.create(network={"allow_out": ..., "deny_out": ...})` | [Allow only some destinations](egress.md#allow-only-some-destinations) |

## Port the common flows

### Create a sandbox, run a command, and delete it

E2B uses `Sandbox.create()`, `sandbox.commands.run()`, and `sandbox.kill()`.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum(); // reads PT_TOKEN and PT_API_URL
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
const r = await sbx.exec("echo hello");
console.log(r.exit_code, r.stdout);
await sbx.delete();
```

```python
from platinum import Platinum

client = Platinum()  # reads PT_TOKEN and PT_API_URL
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)
r = sbx.exec("echo hello")
print(r.exit_code, r.stdout)
sbx.delete()
```

```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'echo hello'
pt sandbox rm $SBX
```

```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base"}' | jq -r .id)
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":"echo hello"}' | jq -r .result.stdout
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

A string command runs with `sh -c`. An argv array runs without a shell. `exec` returns when the command exits.

### Write and read a file

E2B uses `sandbox.files.write()`, `sandbox.files.read()`, and `sandbox.files.list()`.

```ts
await sbx.files.write("/tmp/hello.txt", "hello");
const text = new TextDecoder().decode(await sbx.files.read("/tmp/hello.txt"));
const entries = await sbx.files.list("/tmp");
```

```python
sbx.files.write("/tmp/hello.txt", "hello")
text = sbx.files.read("/tmp/hello.txt").decode()
entries = sbx.files.list("/tmp")
```

```bash
pt sandbox fs write $SBX /tmp/hello.txt 'hello'
pt sandbox fs read $SBX /tmp/hello.txt
pt sandbox fs ls $SBX /tmp
```

```curl
curl -sS -X PUT "$PT_API_URL/v1/sandboxes/$SBX/files?path=/tmp/hello.txt" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary 'hello'
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/files?path=/tmp/hello.txt" -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/files/list?path=/tmp" -H "Authorization: Bearer $PT_TOKEN"
```

`files.read` returns bytes, so decode them for text. A write creates missing parent directories. To copy a local file in or out, use `pt sandbox cp`.

### Start a long process and read its output

E2B uses `sandbox.commands.run(cmd, { background: true, onStdout })`.

```ts
const p = await sbx.process.start({ cmd: "echo hello; sleep 10; echo world" });
for await (const ev of p.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "exit") break;
}
```

```python
p = sbx.process.start("echo hello; sleep 10; echo world")
for ev in p.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
    if ev.type == "exit":
        break
```

```bash
# No dedicated CLI command for managed processes. Use the API passthrough.
H=$(pt api POST /v1/sandboxes/$SBX/processes -d '{"cmd":"echo hello; sleep 10; echo world"}' | jq -r .handle)
pt api /v1/sandboxes/$SBX/processes/$H/logs | jq -r .stdout
```

```curl
H=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/processes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":"echo hello; sleep 10; echo world"}' | jq -r .handle)
curl -sS "$PT_API_URL/v1/sandboxes/$SBX/processes/$H/logs" \
  -H "Authorization: Bearer $PT_TOKEN" | jq -r .stdout
```

The process keeps running after the start call returns. `stream()` ends with an `exit` event. `p.kill()` stops the process. A `logs` read returns the output written so far.

### Pause and resume

E2B uses `sandbox.pause()`, then `Sandbox.connect(id)` to resume.

```ts
await sbx.pause();                          // returns once the sandbox is stopped
await sbx.start({ waitForRunning: true });  // resume() also waits until running
```

```python
sbx.pause()                       # returns once the sandbox is stopped
sbx.start(wait_for_running=True)  # resume() also waits until running
```

```bash
pt sandbox pause $SBX    # waits until stopped
pt sandbox resume $SBX   # waits until running
```

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/pause?wait_for_state=stopped" \
  -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/resume?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Pause keeps memory and processes where it can. When it cannot, files survive and processes do not. A start that reaches `running` reports `restore`: `memory` or `disk_only`. See [Check what a stop kept](sandboxes-lifecycle.md#check-what-a-stop-kept).

## Templates

Older E2B templates use an `e2b.Dockerfile`, and newer ones use code. A Platinum template is an image plus default CPU, RAM, and disk. Pick one of the two ports below.

### Build from an image

Use this when your `e2b.Dockerfile` already builds an image in a registry. Pin the tag: the build rejects floating tags such as `latest`.

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum();
const tpl = await Template.fromImage("ghcr.io/acme/agent:1.4.0")
  .build(client, { name: "my-agent", default_cpu: 2, default_ram_mb: 1024 });
```

```python
from platinum import Platinum, Template

client = Platinum()
tpl = Template.from_image("ghcr.io/acme/agent:1.4.0").build(
    client, "my-agent", default_cpu=2, default_ram_mb=1024)
```

```bash
pt template build my-agent --image ghcr.io/acme/agent:1.4.0 --cpu 2 --ram 1024 --wait
```

```curl
curl -X POST "$PT_API_URL/v1/templates/from-image" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"my-agent","image":"ghcr.io/acme/agent:1.4.0","default_cpu":2,"default_ram_mb":1024}'
```

The image's own `CMD` or `ENTRYPOINT` runs at boot. See [Build from an image](templates.md#build-a-template-from-an-image).

### Translate the Dockerfile into steps

Use this when you have no registry. Write each instruction as a [build step](templates.md#build-a-template-from-steps).

| `e2b.Dockerfile` or E2B template | Platinum step (TypeScript / Python) |
|---|---|
| `FROM <image>` | `Template.fromImage(ref)` / `Template.from_image(ref)` |
| `RUN <cmd>` | `.runCmd(cmd)` / `.run_cmd(cmd)` |
| `ENV KEY=value` | `.env(key, value)` |
| `WORKDIR <path>` | `.workdir(path)` |
| `USER <user>` | `.user(user)` |
| `COPY <src> <dst>` | `.copy(src, dst)`, up to 256 KiB per file |
| `CMD`, `ENTRYPOINT`, or [`setStartCmd()`](https://docs.e2b.dev/template/start-ready-command) | `.entrypoint(cmd)` |
| [`setReadyCmd()`](https://docs.e2b.dev/template/start-ready-command) | `.readyCmd(cmd)` / `.ready_cmd(cmd)` |
| [`cpuCount`, `memoryMB`](https://docs.e2b.dev/template/quickstart) | `default_cpu`, `default_ram_mb` in `build()` |
| `ADD`, `ARG` | No step. Fetch remote files with `.runCmd()` and write values inline. |

For example, take this `e2b.Dockerfile`:

```dockerfile
FROM python:3.13-slim
RUN pip install pandas requests
ENV LOG_LEVEL=info
WORKDIR /app
```

The same image as a step chain:

```ts
import { Platinum, Template } from "@platinum-dev/sdk";

const client = new Platinum();
const tpl = await Template.fromImage("python:3.13-slim")
  .pipInstall(["pandas", "requests"])
  .env("LOG_LEVEL", "info")
  .workdir("/app")
  .build(client, { name: "my-agent", default_cpu: 2, default_ram_mb: 1024 });
if (tpl.state === "failed") throw new Error(tpl.build_logs);
```

```python
from platinum import Platinum, Template

client = Platinum()
tpl = (Template.from_image("python:3.13-slim")
       .pip_install(["pandas", "requests"])
       .env("LOG_LEVEL", "info")
       .workdir("/app")
       .build(client, "my-agent", default_cpu=2, default_ram_mb=1024))
if tpl["state"] == "failed":
    raise RuntimeError(tpl["build_logs"])
```

```bash
# No CLI command for a step chain. Put the cURL body in spec.json and use the API passthrough.
pt api POST /v1/templates/from-spec -d @spec.json
```

```curl
curl -X POST "$PT_API_URL/v1/templates/from-spec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "name": "my-agent",
    "base_image": "python:3.13-slim",
    "steps": [
      { "op": "pip", "packages": ["pandas", "requests"] },
      { "op": "env", "key": "LOG_LEVEL", "value": "info" },
      { "op": "workdir", "path": "/app" }
    ],
    "default_cpu": 2,
    "default_ram_mb": 1024
  }'
```

A failed build does not throw. Check `state` before you use the template.

When the template is `ready`, create sandboxes with `template: "my-agent"`. This replaces `Sandbox.create("my-agent")`.

## Differences

> **Warning:** a Platinum sandbox has no lifetime deadline unless you set `ttl_seconds`. Without it, the sandbox does not end when E2B's timeout would. A stopped sandbox still bills disk. Delete sandboxes you no longer need, or set `ttl_seconds`, `auto_stop_minutes` or `auto_delete_days` at create.

| Area | E2B | Platinum |
|---|---|---|
| Lifetime | `timeoutMs` sets a deadline. At the deadline, the sandbox is killed or paused. `setTimeout()` resets it. | A sandbox stays until you delete it, or until its retention timers do. `ttl_seconds` (60 to 86,400) deletes it at a deadline, and `update()` moves the deadline. `auto_stop_minutes` stops an idle sandbox. The SDKs set it at create only. See [Auto-stop & cleanup](sandboxes-auto-stop.md). |
| Reconnect | `Sandbox.connect()` resumes a paused sandbox. | `connect()` returns a handle only. Call `start()` or `resume()`. A request to a [preview URL](networking.md#use-preview-urls) also starts a stopped sandbox. |
| Pause | `pause()` saves the filesystem and memory. | `pause()` is an alias of `stop()`. It keeps memory where it can. The sandbox then reports `stopped`. See [Check what a stop kept](sandboxes-lifecycle.md#check-what-a-stop-kept). |
| Command output | `onStdout` and `onStderr` stream output. | `exec` returns all output when the command exits. It times out after 30 s by default, and one call waits about 85 s at most. To stream output, start a [managed process](processes.md). A managed process keeps the last 256 KiB of each stream and drops older bytes, so read its output while it runs. |
| Per-command options | `commands.run()` takes `envs`. | `exec` has no per-call `cwd` or `env`. Use a shell string such as `cd /app && make`, or a managed process. |
| Default user | The default user is `user`. | Sandboxes give you a root shell. |
| Code interpreter | `runCode()` keeps variables between calls. It returns rich results, such as charts. | Pass a `context` name to `runCode()` (`run_code()` in Python) to keep variables between calls. That cell runs in a named Python interpreter. Its result adds `results` (`text/plain`, `text/html`, `text/markdown`, `image/png`) and `exception`. A sandbox runs at most 8 contexts, and a cell is at most 64 KiB. Without a `context`, each call starts fresh and returns `stdout`, `stderr`, and `exit_code`. See [Keep state between calls](exec.md#keep-state-between-calls). |
| File reads | `files.read()` returns text, bytes, a `Blob`, or a stream. | `files.read()` returns bytes. |
| Many files | `files.write([...])` and `write_files()` write many files in one call. | Send one file per call. |
| Rename | `files.rename()` | No rename call. Run `mv` with `exec`. |
| Watch | `watchDir()` calls a callback. | `files.watch()` polls for changed files and does not report deletions. It ends after `maxSeconds`: 300 by default, 3600 at most. |
| Signed file URLs | `uploadUrl()` and `downloadUrl()` | No signed file URLs. Use `files.write`, `files.read`, or `pt sandbox cp`. Size caps are in [Limits](filesystem.md#limits). |
| Public URL | `getHost()` returns a host. By default, anyone with the URL reaches the port. | `expose()` returns a URL with a token by default. The token expires after 1 day. Pass `public: true` for a URL without a token. |
| Metadata | `Sandbox.list()` filters by metadata. | `metadata` (up to 16 KiB) comes back on reads. `list` has no metadata filter. |
| Templates | `fromDockerfile()` parses a Dockerfile. The build snapshots the start command while it runs. | The SDK has no Dockerfile parser. `entrypoint` starts at each boot. Image tags must be pinned. |

## Next steps

- [Sandboxes](sandboxes.md): lifecycle states, retention timers, stop and start
- [Managed processes](processes.md): servers, builds, and other long-running work
- [Filesystem](filesystem.md): search, replace, and watch files
- [Networking](networking.md): preview URLs, raw TCP ports, and outbound rules
- [Templates](templates.md)
- [TypeScript SDK](sdk/typescript.md), [Python SDK](sdk/python.md), and [CLI](cli.md) references

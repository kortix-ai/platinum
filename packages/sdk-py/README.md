# platinum-sdk (Python)

Python client for [Platinum](https://www.platinum.dev) — hardware-isolated
sandbox microVMs (one Cloud Hypervisor VM per sandbox, sub-second boots via a warm pool).
Docs: [platinum.dev/docs/sdk/python](https://www.platinum.dev/docs/sdk/python).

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
| `api_url` / `PT_API_URL` | `https://api.platinum.dev` | Control-plane URL (`PLATINUM_API_URL` also works) |
| `timeout` | `60.0` | Per-request timeout in seconds (file transfer calls override per call) |
| `transport` | — | httpx transport override (e.g. `httpx.MockTransport` in tests) |
| `regional_routing` / `PLATINUM_REGIONAL_ROUTING` | on for `https://api.platinum.dev` | Send calls about a resource to its region's API host (below); `False` or `PLATINUM_REGIONAL_ROUTING=0` turns it off |

## Regional routing

`api.platinum.dev` is served from eu-west and forwards every call about a us-east sandbox or browser to the
us-east control plane. With the default `api_url`, the client skips that hop:

- a create that names a region with its own API host (`sandboxes.create(region="us-east")`,
  `browsers.create(region="us-east")`) goes straight to it (`https://us-east.api.platinum.dev`);
- every later call about that sandbox or browser by id (`get`, `delete`, `exec`, files, `cdp_url`, `live_url`, …)
  goes there too, in any client of the same process, once an answer (a create, get or list) has named its region;
- a create that names no region, lists, templates, profiles, keys and everything else stay on `api_url`.

Each region's host comes from the API (`api_url` on `regions.list()` rows and on sandbox rows), seeded with
`platinum.KNOWN_REGIONAL_HOSTS`; only the default host and names under it are used. If the regional host cannot be
reached, its edge answers a read with a 5xx, or it does not have the resource (404), the call goes to `api_url` once. A custom `api_url` turns routing off unless you pass
`regional_routing=True`; `regional_routing=False` or `PLATINUM_REGIONAL_ROUTING=0` keeps every call on `api_url`
(a sandbox handle still pins to the sandbox's own `api_url`, as before). The async client takes the same option.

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
except RateLimitError as e:      # still limited after the client's retries: back off e.retry_after_seconds
    ...
```

Subclasses: `ValidationError` (400) · `AuthenticationError` (401) · `ForbiddenError` (403)
· `NotFoundError` (404) · `ConflictError` (409) · `RateLimitError` (429) · `ServerError`
(5xx) · `PlatinumTimeoutError` / `PlatinumConnectionError` (client-side, `status == 0`).
**Retries:** a request the server refused before doing any work (429, 503, or an answer marked retryable) is retried up to `retries` times (default 3, `0` disables) with exponential backoff, within the request's timeout. 502/504 and dropped connections are retried only for GET, HEAD, OPTIONS and DELETE; a streamed body is sent once.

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
| Observability | `metrics()` (live cpu/mem/disk) · `usage()` (billed usage) · `events(limit=, before=)` (failed starts, retries, disk pressure) |
| Browsers | `browsers.create/list/get/pause/resume/delete` · `cdp_url(id, ttl_seconds=, rotate=)` — connect Playwright or Puppeteer to the `cdp_url` (a credential) |
| Runners | `runners.create(size=, image=, caches=, ttl_seconds=)` (returns a `Runner` with a sandbox handle) · `finish(id, success=)` · `delete` · `caches.list/delete` |
| Auth | `auth.oidc_exchange(jwt)` · `Platinum.from_oidc(jwt)` — a short-lived key from a CI job's OIDC token |
| Volumes | `volumes.create/get/list/open/delete/rename` · per volume: `fork` · `tag`/`tags`/`untag` · `history` · `restore` · `diff` |
| Secrets | `secrets.create/list/get/update/rotate/delete/bind/unbind` — the egress proxy spends them for a sandbox; the sandbox never sees the value |
| Platform | `templates.list/get/delete` · `Template` builder · `webhooks.*` · `regions.list()` · `me()` · `health.check()` |
| Results | `ExecResult(stdout, stderr, exit_code, duration_ms, lang)` with `.check()` |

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

## OpenAI Agents SDK

`platinum.openai_agents` is a sandbox provider for the OpenAI Agents SDK
(`openai-agents` 0.25.x, Python 3.10+). `SandboxAgent`s then run their shell,
file and patch tools in a Platinum microVM:

```bash
pip install 'platinum-sdk[openai-agents]'
```

```python
from agents import RunConfig, Runner
from agents.sandbox import SandboxAgent, SandboxRunConfig
from platinum.openai_agents import PlatinumSandboxClient, PlatinumSandboxClientOptions

client = PlatinumSandboxClient()   # PT_TOKEN / PT_API_URL
agent = SandboxAgent(name="dev", instructions="Work in the sandbox.")
result = await Runner.run(agent, "Write hello.py and run it.", run_config=RunConfig(
    sandbox=SandboxRunConfig(client=client, options=PlatinumSandboxClientOptions(cpu=2, ram_mb=2048)),
))
```

Supported: exec (timeouts above 80 s, and no timeout, run as managed processes),
file read/write, tar `persist_workspace`/`hydrate_workspace`, PTY sessions
(`exec_command` + `write_stdin`), exposed ports (preview URLs), and `resume`
of a stopped sandbox (`pause_on_exit=True` stops instead of deleting, keeping
memory and processes). Not supported: cloud bucket mounts, and native snapshot
persistence. `import platinum` does not import `openai-agents`.

## LangChain Deep Agents

`platinum.deepagents` is a sandbox backend for LangChain Deep Agents
(`deepagents` 0.7.x, Python 3.11+). The agent's `execute`, `ls`, `read_file`,
`write_file`, `edit_file`, `glob` and `grep` tools then run in a Platinum microVM:

```bash
pip install 'platinum-sdk[deepagents]'
```

```python
from deepagents import create_deep_agent
from platinum.deepagents import PlatinumSandbox

with PlatinumSandbox.create(cpu=2, ram_mb=2048) as backend:   # PT_TOKEN / PT_API_URL; deleted on exit
    agent = create_deep_agent(model=model, backend=backend)
    agent.invoke({"messages": [{"role": "user", "content": "Write hello.py and run it."}]})
```

`PlatinumSandbox(sandbox=sbx)` wraps a `Sandbox` you already have, and
`PlatinumSandbox.connect(sandbox_id)` attaches to one by id; neither deletes it
(`backend.delete_sandbox()` does). Commands run with `bash -c` in the template's
working directory (`workdir=` sets another). Without a timeout a command may run
`timeout` seconds (default 30 minutes); a timeout up to 80 s is one exec request,
a longer one or `timeout=0` runs as a managed process. A timed-out command
returns exit code 124 with the output it printed. Output is stdout then stderr,
cut at `max_output_bytes` (default 1 MiB). Deep Agents' own file operations
always take the one-request path and are not cut. `upload_files`/`download_files`
use the filesystem API and move large files in parts. A stopped sandbox is
started again on the next call. `import platinum` does not import `deepagents`.

The package also registers `platinum` with the Deep Agents CLI (`deepagents-code`)
through the `deepagents_code.sandbox_providers` entry point. Install it next to the
CLI (`dcode install platinum-sdk --package`) and run `dcode --sandbox platinum`: the
agent's tools run in `/workspace` in a new sandbox, which the CLI deletes on exit
(`--sandbox-id` attaches to an existing one and leaves it running).

## Inspect AI

`platinum.inspect_ai` is a sandbox environment for Inspect AI (`inspect-ai` 0.3.298 or
later 0.3.x, Python 3.10+). Installing the extra registers `platinum` with Inspect, so
each sample of an eval runs its tools in its own Platinum microVM:

```bash
pip install 'platinum-sdk[inspect-ai]'
inspect eval task.py --sandbox platinum        # PT_TOKEN / PT_API_URL
```

With no config a sample boots `pt-base`. `PlatinumSandboxEnvironmentConfig` names a
`template` or an `image` (built inline and cached), resources, `region`, `env`, `user`,
`working_dir`, `ttl_seconds` and `allow_internet_access=False`. A one-service compose
file maps its `image`, its `build` Dockerfile (translated into template steps: `FROM`,
`RUN`, `ENV`, `ARG`, `WORKDIR`, `USER`, `COPY`/`ADD` of local files up to 256 KiB),
`user`, `working_dir`, `environment`, `cpus`/`mem_limit` and `network_mode: none`, and
an `x-platinum` block sets any config field (a base image's own `USER`, `WORKDIR` and
`ENTRYPOINT` are not applied). Each command runs in a session of its own, so what it starts
in the background (Inspect's tools server) outlives the call, as with Docker, and a timeout
stops its process group. A timeout up to 70 s is one exec request; a longer one, or none,
runs as a managed process. `user=` switches with `runuser` (a name) or `setpriv` (a UID).
It passes Inspect's provider self-check (`tests/live/test_inspect_ai_self_check.py`).
`import platinum` does not import `inspect_ai`.

## smolagents

`platinum.smolagents.PlatinumExecutor` runs a smolagents `CodeAgent`'s Python in a
Platinum sandbox (`smolagents` 1.26 or later 1.x):

```bash
pip install 'platinum-sdk[smolagents]'
```

```python
from smolagents import CodeAgent
from platinum.smolagents import PlatinumExecutor

with CodeAgent(tools=[], model=model, executor=PlatinumExecutor()) as agent:   # deleted on exit
    agent.run("What is the 20th Fibonacci number?")
```

The code runs in one code context (a long-lived interpreter), so variables and tools
persist between steps. `final_answer` ends the run; an exception or a step past
`timeout` (30 s, up to 75 s) is an `AgentError` the model sees; a Platinum failure is
raised as it is. Imports the sandbox lacks are `pip install`ed. It is also declared
under the `smolagents.executors` entry point proposed in huggingface/smolagents#2722.
`import platinum` does not import `smolagents`.

## Pydantic AI

`platinum.pydantic_ai` is a workspace for Pydantic AI (`pydantic-ai` 2.71 or later 2.x,
Python 3.11+): `PlatinumSandbox` is a capability that supplies a Platinum
sandbox as the run's workspace, and `PlatinumSandboxBackend` implements the
`WorkspaceBackend` protocol (`SupportsCommands`, `SupportsFilesystem`,
`SupportsRealpath`). Tools that use `ctx.workspace`, such as the Pydantic AI
Harness's `Coder`, `Shell` and `FileSystem`, then run in a Platinum microVM:

```bash
pip install 'platinum-sdk[pydantic-ai]' pydantic-ai-harness
```

```python
from pydantic_ai import Agent
from pydantic_ai_harness.coder import Coder
from platinum.pydantic_ai import PlatinumSandbox

sandbox = PlatinumSandbox(cpu=2, ram_mb=2048)   # PT_TOKEN / PT_API_URL
agent = Agent("anthropic:claude-sonnet-5-5", capabilities=[sandbox, Coder()])
result = await agent.run("Write hello.py and run it.")
await sandbox.destroy(result.workspace.ref)     # Pydantic AI never deletes a workspace
```

The sandbox (`pydantic-ai-<random>`, `pt-base` unless `template=`) is created
on the run's first workspace operation. A later run with the message history,
or `workspace=result.workspace.ref`, attaches to it, starting it if it was
stopped; a deleted one raises `WorkspaceUnavailableError`. Commands start in
`working_dir` (`/workspace`, created on first use) with stdin at EOF; a
timeout up to 80 s is one exec request, a longer one or none a managed
process, and a cancelled command is stopped. A timeout raises
`WorkspaceTimeoutError` with the output so far. File operations use the
filesystem API and raise the builtin file errors; large files move in parts.
`env=` is set on the sandbox; for API keys use `create_options={"secrets":
[...]}`, which the sandbox spends without holding them. The SDK is asyncio
only, so the backend refuses Trio. `import platinum` does not import
`pydantic_ai`.

## Google ADK

`platinum.adk` gives a Google Agent Development Kit agent (`google-adk` 2.14 or
later 2.x, Python 3.11+) tools that run in a Platinum microVM. `PlatinumPlugin`
is an ADK plugin, shaped like the Daytona plugin: `get_tools()` returns
`execute_command_in_platinum`, `execute_code_in_platinum` (Python),
`write_file_to_platinum`, `read_file_from_platinum`, `list_files_in_platinum`
and `delete_platinum_sandbox`, all on one sandbox:

```bash
pip install 'platinum-sdk[adk]'
```

```python
from google.adk.agents import Agent
from google.adk.apps import App
from platinum.adk import PlatinumPlugin

plugin = PlatinumPlugin(cpu=2, ram_mb=2048)     # PT_TOKEN / PT_API_URL
root_agent = Agent(model="gemini-flash-latest", name="sandbox_agent",
                   instruction="Run code in the Platinum sandbox.", tools=plugin.get_tools())
app = App(name="sandbox_app", root_agent=root_agent, plugins=[plugin])  # closing the runner deletes the sandbox
```

The sandbox (`adk-<random>`, `pt-base` unless `template=`) is created on the
first tool call, or attached with `sandbox_id=` (started if it is stopped, and
left running on close). Without `plugins=[plugin]`, `await plugin.close()`
deletes it. Commands run under bash in `working_dir` (`/workspace`, created on
first use); a timeout up to 80 s is one exec request, a longer one (the tools'
default is 300 s) or none a managed process. A timeout reports `timed_out`, exit
code 124 and the output so far. Tool failures go back to the model as
`{"status": "error", ...}`. `PlatinumEnvironment` implements ADK's
`BaseEnvironment`, so `EnvironmentToolset(environment=PlatinumEnvironment())`
runs ADK's own `Execute`, `ReadFile`, `EditFile` and `WriteFile` in a sandbox.
`import platinum` does not import `google.adk`.

## browser-use

`platinum.browser_use` runs a browser-use agent (`browser-use` 1.0.9, Python
3.11+) on a Platinum browser. `PlatinumBrowser` creates the browser, mints a CDP
URL that lives `ttl_seconds` (default 3600), waits until that URL answers
(browser-use's daemon tries to connect once, with a 10 s handshake) and returns
a `browser_use.Browser` on it:

```bash
pip install 'platinum-sdk[browser-use]'
```

```python
from browser_use import Agent
from platinum.browser_use import PlatinumBrowser

async with PlatinumBrowser(headful=True) as browser:   # PT_TOKEN / PT_API_URL
    await Agent("Find the opening hours of the Louvre.", llm="anthropic:claude-sonnet-5-5", browser=browser).run()
```

browser-use never ends a browser it reached by `cdp_url`. On exit, also when
the agent raised or the task was cancelled, the adapter deletes the browser
(`on_exit="delete"`, the default) or rotates its CDP URL and pauses it
(`on_exit="pause"`). `save_profile=True` saves it into `profile_id` first, only
when the block ended without an exception. A failed or cancelled start deletes
the browser, a create that timed out included (found by its
`platinum_browser_use` metadata tag), and the server ends it after
`max_duration_minutes` (default `ttl_seconds` plus 10 minutes, `on_expire` as
`on_exit`) whatever happens to your process. It takes the browser create options
(`profile_id`, `headful`, `proxy`, `fingerprint`, `region`,
`idle_timeout_minutes`, `cdp_access`, `web_bot_auth`, `name`); with
`profile_id` set, `cdp_access` defaults to `"restricted"`. It prints the
dashboard link to stderr and never the CDP URL. browser-use pins
`pydantic-ai-slim==2.66.0`, so the extra cannot share an environment with the
`pydantic-ai` extra. `import platinum` does not import `browser_use`.

## Limits worth knowing

- **One `files.write` body is at most 128 MiB less 4 KiB** (134,213,632 bytes). A larger
  body is refused whole with `413 payload_too_large`, and its `max_bytes` field holds the
  limit; nothing is written. Split big files into parts under the limit, or fetch them
  directly inside the sandbox (`exec` with `wget`).
- **`exec`/`run_code` are buffered**, not streaming — output arrives after the command
  exits (default timeout 30 s via `timeout_ms`). `run_code` source is capped at 1 MiB.
- **Template names and minimums are per-deployment.** `pt-base` (Debian with Python 3.12, pip, bash
  and apt-get; no git, node, curl, wget or nc until you `apt-get install` them) exists on default installs; hosted
  deployments may only offer other templates with higher cpu/ram minimums. Call
  `templates.list()` first; a below-minimum create fails with a clear 400.
- **Background processes are reaped when their `exec` call returns.** Use
  `sbx.process.start(...)` for anything that has to keep running — it is owned by the
  guest agent, not by the request, and its output and exit code stay readable. The old
  workaround (`setsid sh -c '<server loop>' >/dev/null 2>&1 < /dev/null &`) still works
  but loses both.

## Testing

`pip install -e '.[test]' && pytest` runs unit tests with httpx.MockTransport and
local loopback HTTP/SSE fixtures; it needs no external service or credentials.
`tests/test_process_transport.py` checks sync/async LF, CRLF and CR framing against
byte-exact stdout/stderr and exit-code oracles, with bounded connections and
teardown. This proves SDK transport parity, not guest execution or live-fleet
behavior. The live e2e is opt-in:
`PT_E2E=1 PT_API_URL=… PT_TOKEN=… pytest test_e2e.py`.
`tests/test_openai_agents.py` runs only when `openai-agents` is installed
(`pip install -e '.[test,openai-agents]'`) and is skipped otherwise;
`tests/test_deepagents.py` likewise needs the `deepagents` extra,
`tests/test_pydantic_ai.py` the `pydantic-ai` extra, `tests/test_adk.py`
the `adk` extra, `tests/test_inspect_ai.py` the `inspect-ai` extra,
`tests/test_smolagents.py` the `smolagents` extra, and `tests/test_browser_use.py`
the `browser-use` extra, in an environment of its own.

## Examples

Every operation has runnable code in the guides: [Quickstart](https://www.platinum.dev/docs/quickstart)
(create → exec → delete), [Expose a port](https://www.platinum.dev/docs/networking#expose-a-port-after-create),
[Managed processes](https://www.platinum.dev/docs/processes).

## License

MIT

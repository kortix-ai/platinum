---
icon: Braces
title: Build a Python code interpreter
sidebarTitle: Build a code interpreter
description: Give a model a Python interpreter in its own sandbox, with variables that persist between calls and through a stop.
---

Give your agent a Python interpreter that runs in a Platinum sandbox. Model-written code runs there, not on your servers. A named context keeps variables between calls, and a stop that saves memory keeps them too.

## What you need

- `PT_API_URL` and `PT_TOKEN` set. See [API keys](api-keys.md).
- The `pt-base` template. It is Debian 13 with Python 3.12 and pip.

| You need | Use | What persists between calls |
|---|---|---|
| One snippet, one answer | `run-code` without a context | Nothing: each call starts a new interpreter |
| A session the model builds on | `run-code` with a `context` | Variables, imports, loaded data and open files |

## Create a sandbox

Create a sandbox from `pt-base`. `auto_stop_minutes` stops it when it is idle, so it bills disk only between turns.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create(
  { template: "pt-base", cpu: 1, auto_stop_minutes: 10 },
  { waitForRunning: true },
);
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", cpu=1, auto_stop_minutes=10,
                              wait_for_running=True)
```
```bash
SBX=$(pt sandbox create -t pt-base --cpu 1 -q)
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"template": "pt-base", "cpu": 1, "auto_stop_minutes": 10}'
```

## Run one snippet

Run a snippet with `runCode`. Each call starts a new interpreter:

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
console.log(r.stdout);   // "3.141592653589793\n"
```
```python
r = sbx.run_code("import math; print(math.pi)", lang="python")
print(r.stdout)          # 3.141592653589793
```
```bash
pt sandbox run-code $SBX 'import math; print(math.pi)' --lang python
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "import math; print(math.pi)", "lang": "python"}'
```

## Keep state between calls

Keep state by naming a `context` in the `run-code` request. Every call with that name runs in the same Python interpreter. The published SDKs (`@platinum-dev/sdk` 0.10.1, `platinum-sdk` 0.8.0) do not send `context`, so call the endpoint directly:

```bash
pt api POST /v1/sandboxes/$SBX/run-code -d '{"code": "import statistics; data = [3, 1, 4, 1, 5]", "context": "main"}'
pt api POST /v1/sandboxes/$SBX/run-code -d '{"code": "statistics.mean(data)", "context": "main"}'
# "results": [{ "type": "text/plain", "data": "2.8" }], "context_started": false
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "statistics.mean(data)", "context": "main"}'
```

The first call with a new name starts its interpreter. Give this call to your model as a tool, with one context per conversation.

A context call answers these fields on top of `stdout`, `stderr` and `exit_code`:

| Field | Meaning |
|---|---|
| `results` | The cell's outputs. The last expression comes back as `text/plain`. It also comes back as `text/html`, `text/markdown` or `image/png` (base64) when the object offers them, as a DataFrame does. A matplotlib figure comes back as `image/png` |
| `exception` | `{ name, value, traceback }` of what the cell raised, or `null`. `exit_code` is `1` when it is set. Variables from earlier cells stay defined |
| `context_started` | `true` when this call started the interpreter: the first call, a `reset`, or a start that did not restore memory. Earlier state is gone, so replay your setup cells |
| `timed_out` | The cell ran past `timeout_ms` and was interrupted. The context keeps its state |

An error comes back as data, so the model can read it and try again. A cell of `1 / 0` answers `exit_code: 1` and `exception.name: "ZeroDivisionError"`. Pass `"reset": true` to start a context again.

## Let it sleep between turns

A context's interpreter is a process in the sandbox. A stop that saves memory keeps it, with every variable defined. Add `?resume=true` to start a stopped sandbox and run the cell in one request:

```bash
pt api POST "/v1/sandboxes/$SBX/stop?wait_for_state=stopped"   # "memory_saved": true
pt api POST "/v1/sandboxes/$SBX/run-code?resume=true" -d '{"code": "len(data)", "context": "main"}'
# "results": [{ "type": "text/plain", "data": "5" }], "context_started": false
```

A stop that saved only the disk loses the context, and the next call answers `context_started: true`. [Check what a stop kept](sandboxes-lifecycle.md#check-what-a-stop-kept) lists when that happens.

## Limit what model code can reach

Install the packages the model needs, then block outbound traffic. Context calls still reach the interpreter:

```bash
pt sandbox exec $SBX --timeout 80 'pip install -q pandas'
pt sandbox network $SBX --deny-out all
```

Code that tries to reach the internet now fails, and the error comes back to the model like any other. In our run, `urllib.request.urlopen` answered `URLError` with a name-resolution failure. To allow a few hosts, see [Allow only some destinations](egress.md#allow-only-some-destinations).

## When a context call fails

| Error | Cause | Fix |
|---|---|---|
| `400 context_requires_python` | The call set `lang` to something other than `python` | Drop `lang`, or drop `context` |
| `413 code_too_large` | The cell is over 64 KiB | Write the code to a file and import it |
| `409 too_many_contexts` | The sandbox already runs 8 contexts | Reuse a context name, or `reset` one |
| `409 sandbox_not_running` | The sandbox is stopped | Add `?resume=true`, or start it first |
| `ContextBusy` exception | Another cell still runs in this context | Wait for it. A context runs one cell at a time |

The interpreter reads the sandbox's environment variables when it starts. Reset the context to pick up variables you set later.

## Clean up

Delete the sandbox when the conversation ends:

```ts
await sbx.delete();
```
```python
sbx.delete()
```
```bash
pt sandbox rm $SBX
```
```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

## See also

- [Exec](exec.md): `runCode` languages and timeouts
- [Managed processes](processes.md): each context's interpreter is one
- [Sandbox lifecycle](sandboxes-lifecycle.md#stop-a-sandbox): stop, start and what a stop keeps
- [Egress](egress.md): outbound rules

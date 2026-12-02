---
icon: Braces
title: Build a Python code interpreter
sidebarTitle: Build a code interpreter
description: Give a model a Python interpreter in its own microVM. Variables persist between calls, and an idle interpreter sleeps and wakes with them intact.
---

Run a code interpreter for your agent in a Platinum sandbox. Model-written code runs in its own microVM, never on your servers. Variables persist from one call to the next, and a stopped interpreter wakes on the next request with its variables in place.

## Choose stateless or stateful

| You need | Use | What persists between calls |
|---|---|---|
| One snippet, one answer | [`runCode`](exec.md) | Nothing: each call starts a fresh interpreter |
| A session the model builds on: load data once, then analyse it | `runCode` with a `context`, below | Variables, imports, loaded data and open files |

## Run one snippet

`pt-base` has Python 3.12 and pip. `runCode` runs a snippet and returns its output:

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
console.log(r.stdout);
```

```python
r = sbx.run_code("import math; print(math.pi)", lang="python")
print(r.stdout)
```

```bash
pt sandbox run-code $SBX 'import math; print(math.pi)' --lang python
```

## Keep state between calls

Name a `context` and every call with that name runs in the same Python interpreter:

```ts
await sbx.runCode("import statistics; data = [3, 1, 4, 1, 5]", { context: "main" });
const r = await sbx.runCode("statistics.mean(data)", { context: "main" });
console.log(r.results);   // [{ type: "text/plain", data: "2.8" }]
```

```python
sbx.run_code("import statistics; data = [3, 1, 4, 1, 5]", context="main")
r = sbx.run_code("statistics.mean(data)", context="main")
print(r.results)           # [{'type': 'text/plain', 'data': '2.8'}]
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "statistics.mean(data)", "context": "main"}'
```

The first call with a new name starts its interpreter. Give `runCode` to your model as a tool, with the context fixed per conversation.

A context call answers these on top of `stdout`, `stderr` and `exit_code`:

| Field | Meaning |
|---|---|
| `results` | The cell's outputs. The last expression's value comes back as `text/plain`, and also as `text/html`, `text/markdown` or `image/png` (base64) when the object offers them, as a DataFrame does. A matplotlib figure comes back as `image/png` |
| `exception` | `{ name, value, traceback }` of what the cell raised, or `null`. `exit_code` is `1` when it is set. The variables from earlier cells stay defined |
| `context_started` | `true` when this call started the interpreter: the first call, a `reset`, or a sandbox that came back without its memory. Earlier state is gone, so replay your setup cells |
| `timed_out` | The cell ran past `timeout_ms` and was interrupted. The context keeps its state |

An error comes back as data, so the model can read it and try again. Pass `reset: true` to start a context fresh.

| Limit | Value |
|---|---|
| Language | Python only: other languages answer `400 context_requires_python` |
| Cell size | 64 KiB (`413 code_too_large`). Write larger code to a file and import it |
| Contexts per sandbox | 8 (`409 too_many_contexts`) |
| Calls per context | One cell at a time. A second call waits for the first until its own `timeout_ms`, then answers the `ContextBusy` exception without interrupting it |
| Environment | The interpreter gets the sandbox's env when it starts. Reset it to pick up env you set later |

## Let it sleep between turns

`auto_stop_minutes` stops the sandbox once it has been idle that long, and a context call counts as activity. A stopped sandbox bills disk only.

A context's interpreter is a process in the sandbox. When a stop saves memory, `start` brings it back with every variable defined, and the next call answers `context_started: false`. Add `?resume=true` to the call to start a stopped sandbox and run the cell in one request. A stop that saved only the disk ([Stop and start](sandboxes.md#stop-and-start) lists when) loses the context: the next call answers `context_started: true`.

## Limit what model code can reach

Install the packages the model needs, then cut outbound traffic. Context calls still reach the interpreter:

```bash
pt sandbox exec $SBX --timeout 80 'pip install -q pandas'
pt sandbox network $SBX --deny-out all
```

Code that tries to reach the internet now fails, and the error comes back to the model like any other. To allow a few hosts, see [Allow only some destinations](networking.md#allow-only-some-destinations).

## See also

- [Exec](exec.md): `runCode` languages and timeouts
- [Managed processes](processes.md): each context's interpreter is one, listed with the others
- [Stop and start](sandboxes.md#stop-and-start): when a stop keeps memory
- [Networking](networking.md): egress rules
- [Code execution sandbox for AI agents](/blog/code-execution-sandbox-ai-agents): choose by isolation boundary, saved state and network reach

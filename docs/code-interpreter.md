---
icon: Braces
title: Build a Python code interpreter
description: Give a model a Python interpreter that keeps its variables between calls, in its own microVM.
---

Run model-written Python in a sandbox, not on your servers. Name a `context` and every call with that name runs in the same interpreter, so data you load once stays loaded.

## Quickstart

```ts
await sbx.runCode("import statistics; data = [3, 1, 4, 1, 5]", { context: "main" });
const r = await sbx.runCode("statistics.mean(data)", { context: "main" });
console.log(r.results); // [{ type: "text/plain", data: "2.8" }]
```
```python
sbx.run_code("import statistics; data = [3, 1, 4, 1, 5]", context="main")
r = sbx.run_code("statistics.mean(data)", context="main")
print(r.results)  # [{'type': 'text/plain', 'data': '2.8'}]
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "statistics.mean(data)", "context": "main"}'
```

The first call with a new name starts its interpreter. Give `runCode` to your model as a tool, with one context per conversation. `pt-base` comes with Python 3.12 and pip.

Without `context`, each call starts a fresh interpreter. See [Run code](exec.md#run-code).

## Read the result

| Field | Meaning |
|---|---|
| `stdout` · `stderr` | What the cell printed. |
| `results` | The value of the last line, as `text/plain`, plus `text/html`, `text/markdown` or `image/png` when the object offers them. Matplotlib figures come back as `image/png` (base64). |
| `exception` | `{ name, value, traceback }` when the cell raised, else `null`. `exit_code` is then `1`. Earlier variables are still defined. |
| `context_started` | `true` when this call started the interpreter, so earlier state is gone. Replay your setup cells. |
| `timed_out` | The cell ran past `timeout_ms` and was interrupted. Its state is kept. |

Errors come back as data, so the model can read them and try again. Pass `reset: true` to start a context fresh.

## Let it sleep between turns

Set `auto_stop_minutes` and an idle sandbox stops itself. A stopped sandbox bills only its disk.

When the stop saves memory, the interpreter comes back with every variable, and the next call answers `context_started: false`. Add `resume` to the call to start the sandbox and run the cell in one request. If the stop saved only the disk, the next call answers `context_started: true`. See [Stop and start](sandboxes.md#stop-and-start).

## Cut off the internet

Install what the model needs first, then block outbound traffic. Context calls still work.

```bash
pt sandbox exec $SBX --timeout 80 'pip install -q pandas'
pt sandbox network $SBX --no-internet
```

Code that tries to reach the internet now fails, and the model sees the error. To allow a few hosts, see [Networking](networking.md).

## Limits

| | |
|---|---|
| Language | Python only |
| Cell size | 64 KiB. Write larger code to a file and import it. |
| Contexts per sandbox | 8 |
| Context name | 1 to 64 of `a-z`, `0-9`, `_` and `-`, starting with a letter or digit |
| Calls per context | One cell at a time. A second call waits, then returns a `ContextBusy` exception. |
| Environment | Read when the interpreter starts. `reset` picks up later changes. |

## Errors

| Code | Status | Meaning |
|---|---|---|
| `context_requires_python` | 400 | A context runs Python. Drop `lang` or set it to `python`. |
| `code_too_large` | 413 | The cell is over 64 KiB. |
| `too_many_contexts` | 409 | 8 are running. `reset` one or reuse its name. |

## See also

- **[Processes & code execution](exec.md)**: one-shot commands and snippets
- **[Managed processes](processes.md)**: each context's interpreter is one
- **[Stop and start](sandboxes.md#stop-and-start)**: when a stop keeps memory
- **[Networking](networking.md)**: egress rules

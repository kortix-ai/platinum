---
icon: Code
title: "Commands & code"
description: Run a command or a code snippet in a sandbox and get its output in one call.
---

`exec` runs one command in a sandbox and returns its output and exit code. `run-code` does the same for a Python, Node or shell snippet.

Both need a `running` sandbox. A call to a stopped sandbox gets `409 sandbox_not_running`, unless you ask it to [start the sandbox first](#start-a-stopped-sandbox-with-the-call).

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create({ cpu: 1 }, { waitForRunning: true });

const r = await sbx.exec(["python3", "-c", "print(2+2)"]);
console.log(r.stdout); // "4\n"
const c = await sbx.runCode("print(2+2)", { lang: "python" });
console.log(c.exit_code); // 0

await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(cpu=1, wait_for_running=True)

r = sbx.exec(["python3", "-c", "print(2+2)"])
print(r.stdout)  # "4\n"
c = sbx.run_code("print(2+2)", lang="python")
print(c.exit_code)  # 0

sbx.delete()
```

The call waits for the command to finish, then returns `stdout`, `stderr` and `exit_code`.

## Pick the right call

| | `exec` | `run-code` | [Managed process](processes.md) | [Terminal](terminal.md) |
| --- | --- | --- | --- | --- |
| Input | A command | A code snippet | A command | Keystrokes |
| Returns | When the command exits | When the snippet exits | At once, with a handle | Never: a live stream |
| Longest run | About 85 s | About 85 s | 24 h, or no limit | While the socket is open |
| Output | In the response | In the response | Read or stream later | Raw bytes on the socket |

Use `exec` for a short command. Use `run-code` for a snippet in one language. Use a managed process for a server, a build, or anything over 85 s. Use the terminal for an interactive shell.

## Run a command

Run a command by passing an argv array or a shell string. An array runs directly, without a shell. A string runs with `sh -c`.

```ts
const r = await sbx.exec(["python3", "-c", "print(2+2)"], { timeoutMs: 30_000 });
r.check(); // throws when exit_code is not 0
const out = await sbx.sh("cd /tmp && ls -la");
```
```python
r = sbx.exec(["python3", "-c", "print(2+2)"], timeout_ms=30_000)
r.check()  # raises when exit_code is not 0
out = sbx.sh("cd /tmp && ls -la")
```
```bash
pt sandbox exec $ID 'python3 -c "print(2+2)"'
pt sandbox exec $ID -- ls -la /tmp
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000}'
# {"result":{"ok":true,"stdout":"4\n","exit_code":0}}
```

`sh(script)` is the same as `exec(["sh", "-c", script])`. The CLI always runs its command through `sh -c`, and exits with the command's exit code.

A non-zero exit code is a normal result: the call does not throw. Call `check()` to turn it into an error with code `exec_nonzero_exit`.

Each call starts a new process in `/` as `root`. Nothing carries over between calls. The environment variables set on the sandbox apply to every call. A call has no `cwd` or `env` of its own, so put `cd` and variables in a shell string.

`exec` stops every process the command started when it returns. A job started with `cmd &` dies with the call. Start a [managed process](processes.md) for anything that must keep running.

### When the command times out

The default deadline is 30 s, and `timeout_ms` must be at least 100. One call can wait about 85 s at most (the field accepts up to 300000). A larger value is lowered to what the call can still deliver, and the response then carries the applied `timeout_ms` and `timeout_ms_clamped: true`.

```ts
// { stdout: "", exit_code: 0, timeout_ms: 84897, timeout_ms_clamped: true }
```

At the deadline the command is stopped. The REST response is `200` with `"timed_out": true` and `"error": "timeout"` in `result`. The SDKs throw a `PlatinumError` with code `exec_failed`. The CLI exits `124`.

A `504 exec_timeout` means the sandbox did not answer in time. The command can still be running, so check before you send it again.

### When the output is too large

`stdout` and `stderr` together can be 16 MiB. Larger output fails the call with `413 output_too_large`, and `max_bytes` holds the limit. The command has already run, so sending the call again runs it again. Redirect large output to a file, then [download it](filesystem.md#read-and-write).

## Run a code snippet

Run a snippet by passing the code and a `lang`. `lang` is `python`, `node`, `bash` or `sh`.

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
// { stdout: "4\n", stderr: "", exit_code: 0, duration_ms: 37, lang: "python" }
```
```python
r = sbx.run_code("print(2+2)", lang="python")
# stdout="4\n", exit_code=0, duration_ms=16, lang="python"
```
```bash
pt sandbox run-code $ID 'print(2+2)' --lang python
pt sandbox run-code $ID --file ./script.py
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"code": "print(2+2)", "lang": "python"}'
# {"stdout":"4\n","stderr":"","exit_code":0,"duration_ms":41,"lang":"python"}
```

Without `lang`, the snippet runs in the `language` the sandbox was created with, and in Python when there is none. `python` runs `python3 -c`, `node` runs `node -e`, and `bash` and `sh` run `bash -c`. The code can be 1 MiB.

Each call starts a new interpreter, so variables do not carry over. The same deadline and output rules as `exec` apply.

### Keep state between calls

Pass a `context` name to run Python in an interpreter that keeps its variables and imports. The published SDKs do not send `context` yet, so call the REST route.

```ts
// published SDK: no `context` option yet. Call POST /v1/sandboxes/:id/run-code with "context".
```
```python
# published SDK: no `context` argument yet. Call POST /v1/sandboxes/:id/run-code with "context".
```
```bash
pt api POST /v1/sandboxes/$ID/run-code -d '{"code": "x = 41", "context": "nb"}'
pt api POST /v1/sandboxes/$ID/run-code -d '{"code": "x + 1", "context": "nb"}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"code": "x + 1", "context": "nb"}'
# {"stdout":"","stderr":"","exit_code":0,"results":[{"type":"text/plain","data":"42"}],"exception":null,"context_started":false,…}
```

[Build a Python code interpreter](code-interpreter.md#keep-state-between-calls) covers contexts in full.

### When the interpreter is missing

The call still succeeds with exit code `127`, `code: "interpreter_not_found"`, and the reason in `stderr`. Check `exit_code`, or install the interpreter in your [template](templates.md).

```ts
// { stdout: "", stderr: "node is not installed in this sandbox's template", exit_code: 127, lang: "node" }
```

## Start a stopped sandbox with the call

Start a stopped or archived sandbox first by adding `?resume=true`. Without it, the call gets `409 sandbox_not_running`. The published SDKs do not send it yet.

```ts
// published SDK: no `resume` option yet. Call POST /v1/sandboxes/:id/exec?resume=true.
```
```python
# published SDK: no `resume` argument yet. Call POST /v1/sandboxes/:id/exec?resume=true.
```
```bash
# no CLI flag: start the sandbox first
pt sandbox start $ID && pt sandbox exec $ID 'echo resumed'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec?resume=true" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"cmd": "echo resumed"}'
# {"result":{"ok":true,"stdout":"resumed\n","exit_code":0}}
```

`?resume=true` also works on `run-code`, the [managed process](processes.md) calls and the [file](filesystem.md) calls. The start counts against the call's 85 s. A key without `sandboxes:write` gets `403 insufficient_scope`.

## Limits

| Limit | Value |
| --- | --- |
| `timeout_ms` | Default 30000. Accepted 100 to 300000, applied up to about 85 s |
| Output per call | 16 MiB of `stdout` and `stderr` together, else `413 output_too_large` |
| `run-code` code | 1 MiB |
| Code sent to a `context` | 64 KiB, else `413 code_too_large` |
| Calls per sandbox | 50 per second, bursts of 100, shared with managed processes. Then `429 rate_limited` with `Retry-After` |

---
icon: Code
title: "Commands & code"
description: Run a command or a code snippet in a sandbox and get its output in one call.
---

`exec` runs one command in a sandbox and returns its output and exit code. `run-code` does the same for a Python, Node or shell snippet.

Both need a `running` sandbox, unless the call [starts the sandbox first](#start-a-stopped-sandbox-with-the-call).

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

The default timeout is 30 s. One call can wait about 85 s at most: a larger `timeout_ms` (the field accepts up to 3600000) is lowered to that, and the response carries `timeout_ms_clamped: true`. An org with [long commands](#run-a-command-for-up-to-290-s) on can wait up to 290 s.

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

`sh(script)` is the same as `exec(["sh", "-c", script])`. The CLI always runs its command through `sh -c`, and exits with the command's exit code. Set its deadline with `--timeout` in seconds.

A non-zero exit code is a normal result: the call does not throw. Call `check()` to turn it into an error with code `exec_nonzero_exit`.

Each call starts a new process in `/` as `root`. Nothing carries over between calls. The environment variables set on the sandbox apply to every call. A call has no `cwd` or `env` of its own, so put `cd` and variables in a shell string.

`exec` stops every process the command started when it returns. A job started with `cmd &` dies with the call. Start a [managed process](processes.md) for anything that must keep running.

### When the command times out

The default deadline is 30 s, and one call waits about 85 s at most. A larger `timeout_ms` is lowered to what the call can deliver.

At the deadline the command is stopped and the result has `timed_out: true`. The SDKs throw a `PlatinumError` with code `exec_failed`. The CLI exits with code `124`.

### Run a command for up to 290 s

Long commands are an org setting, off by default. Ask support to turn them on for your org.

With the setting on, an `exec` call with `timeout_ms` over 85000 runs the command for up to 290 s. A larger `timeout_ms` is lowered to 290000, and the response carries `timeout_ms_clamped: true`. Calls at or under 85000 do not change.

One exception: while the platform does not know the sandbox's network address yet, the call stays synchronous, and a `timeout_ms` over 85000 is lowered to about 85 s, as without the setting.

Such a call answers `200` at once and keeps the connection open. It sends a space every 15 s while the command runs, then the JSON result. JSON allows leading whitespace, so the SDKs and JSON parsers read the result as usual. The response carries the header `x-pt-exec-streamed: 1`.

The status is sent before the command ends. An error after that arrives in the `200` body, with the `code` the status would carry. For example, output over 16 MiB gives `code: "output_too_large"`.

Set the timeout of your HTTP client above `timeout_ms`. The SDKs already do.

### When the output is too large

Output over 16 MiB fails the call, but the command has already run, so sending the call again runs it again. Redirect large output to a file, then [download it](filesystem.md#read-and-write).

### More output for one organization

Platinum can raise the output cap of `exec` for one organization, up to 256 MiB. An operator sets `execOutputMaxMiB` on the organization, from 17 to 256. Every other organization keeps 16 MiB.

The higher cap applies to `exec` only. `run-code`, `files` replies and managed process logs keep their limits. Output over the organization's cap fails with `413 output_too_large`, and `max_bytes` holds that cap.

A result over 16 MiB streams to the client as the sandbox sends it. The response is `200` as soon as the result starts. If the result breaks off before its end, the connection closes before a complete body arrives. The command has run, so sending the call again runs it again.

An organization can stream up to 8 large results (over 16 MiB) at once. A large result past that limit is refused as soon as it starts: the call fails at once with `500 exec_output_busy`, `command_ran: true` and `retryable: false`. The command has run and its output was not kept, so sending the call again runs it again. Wait until one of your large results has finished first. The platform also limits large results per server and per host. Past those limits a call fails the same way, and `limit_scope` names the limit that refused it. Results of 16 MiB or less are never refused, however many run.

Read a large result at 1 MiB/s or faster. A client that reads less than 26 MiB in 30 s is cut off, and the result is lost.

On a [long command](#run-a-command-for-up-to-290-s), a large result follows the keepalive spaces as usual.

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

Without `lang`, the snippet runs in the `language` the sandbox was created with, and in Python when there is none.

Each call starts a new interpreter, so variables do not carry over. The same deadline and output rules as `exec` apply.

### Keep state between calls

Pass a `context` name to run Python in an interpreter that keeps its variables and imports. Pass `reset` to start that interpreter fresh.

```ts
await sbx.runCode("x = 41", { context: "nb" });
const r = await sbx.runCode("x + 1", { context: "nb" });
console.log(r.results); // [{ type: "text/plain", data: "42" }]
```
```python
sbx.run_code("x = 41", context="nb")
r = sbx.run_code("x + 1", context="nb")
print(r.results)  # [{"type": "text/plain", "data": "42"}]
```
```bash
# no CLI flag: call the API through the CLI
pt api POST /v1/sandboxes/$ID/run-code -d '{"code": "x = 41", "context": "nb"}'
pt api POST /v1/sandboxes/$ID/run-code -d '{"code": "x + 1", "context": "nb"}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"code": "x + 1", "context": "nb"}'
# {"stdout":"","stderr":"","exit_code":0,"results":[{"type":"text/plain","data":"42"}],"exception":null,"context_started":false,…}
```

A context call also returns `exception`, the error the cell raised or `null`. `context_started: true` means the interpreter is new, so earlier state is gone.

### When the interpreter is missing

The call still succeeds with exit code `127`, `code: "interpreter_not_found"`, and the reason in `stderr`. Check `exit_code`, or install the interpreter in your [template](templates.md).

```ts
// { stdout: "", stderr: "node is not installed in this sandbox's template", exit_code: 127, lang: "node" }
```

## Start a stopped sandbox with the call

Start a stopped or archived sandbox before the command by passing `resume`.

```ts
const r = await sbx.exec("echo resumed", { resume: true });
```
```python
r = sbx.exec("echo resumed", resume=True)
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

`resume` also works on `run-code`. Over REST, `?resume=true` also works on the [managed process](processes.md) calls and the [file](filesystem.md) calls. The start counts against the call's 85 s. The key needs `sandboxes:write`.

## Limits

| Limit | Value |
| --- | --- |
| `timeout_ms` | Default 30000. Accepted 100 to 3600000, applied up to about 85 s, or 290000 with [long commands](#run-a-command-for-up-to-290-s) |
| Output per call | 16 MiB of `stdout` and `stderr` together, or the organization's `execOutputMaxMiB` (up to 256 MiB) |
| `run-code` code | 1 MiB |
| Code sent to a `context` | 64 KiB |
| Calls per sandbox | 50 per second, bursts of 100, shared with managed processes |

## Errors

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `context_requires_python` | A `context` runs Python only. Drop `context`, or set `lang` to `python`. |
| `403` | `insufficient_scope` | `?resume=true` needs a key with `sandboxes:write`. |
| `409` | `sandbox_not_running` | The sandbox is not `running`. Start it, or add `?resume=true`. |
| `409` | `too_many_contexts` | The sandbox has 8 contexts, the most it can have. Use one again, or pass `reset` with its name. |
| `413` | `output_too_large` | `stdout` and `stderr` passed 16 MiB. The command has run. `max_bytes` holds the limit. |
| `413` | `code_too_large` | The code sent to a `context` is over 64 KiB. |
| `429` | `rate_limited` | Over 50 calls per second. Retry after `Retry-After`. |
| `500` | `exec_transport` | The command reached the sandbox, but the connection was lost before it answered. It may have run or may still be running, so `command_ran` is `null`. It was not sent again. |
| `500` | `exec_reply_cut` | The command ran, but its reply was cut on the way back, so its output and exit code are lost. `command_ran` is `true`. It was not run again, and sending the call again runs it again. |
| `500` | `exec_reply_invalid` | An organization with a raised output cap: the sandbox sent a result that is not valid. The command has run (`command_ran: true`, `retryable: false`). |
| `500` | `exec_output_busy` | An organization with a raised output cap: it already had 8 large results streaming, or the platform had its most (`limit_scope`). The command has run and its output was not kept (`command_ran: true`, `retryable: false`). |
| `504` | `exec_timeout` | The sandbox did not answer in time. The command can still be running, so check before you send it again. |

An `exec` call with [long commands](#run-a-command-for-up-to-290-s) has already sent `200`. It reports these errors in the body, with the same `code`.

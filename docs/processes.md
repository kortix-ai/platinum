---
icon: Play
title: Managed processes
description: Start servers, builds and interactive programs that keep running after the call returns.
---

A managed process keeps running after the call that started it returns. Use it for servers, builds, watchers and REPLs. Use [`exec`](exec.md) for a command that finishes within one call.

The sandbox must be `running`.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create({ cpu: 1 }, { waitForRunning: true });

const proc = await sbx.process.start("for i in 1 2 3; do echo line $i; sleep 0.2; done");
for await (const ev of proc.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
  if (ev.type === "exit") console.log("exit", ev.exit_code); // exit 0
}

await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(cpu=1, wait_for_running=True)

proc = sbx.process.start("for i in 1 2 3; do echo line $i; sleep 0.2; done")
for ev in proc.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
    if ev.type == "exit":
        print("exit", ev.exit_code)  # exit 0

sbx.delete()
```

`start` returns at once with a handle. The stream ends when the process exits and all its output is read.

## Choose pipes or a PTY

| | Pipes (default) | PTY (`pty: true`) |
| --- | --- | --- |
| Output | `stdout` and `stderr` apart | Everything on `stdout` |
| Terminal size | None | 80×24 by default, resizable |
| `TERM` | From the sandbox environment | `xterm-256color` |
| Use for | Servers, builds, scripts | Shells, REPLs, programs with colour or progress bars |

## Start a process

Start a process by passing a command. An argv array runs directly. A string runs with `sh -c`.

```ts
const proc = await sbx.process.start({
  cmd: ["python3", "-m", "http.server", "8000"],
  cwd: "/tmp",
  env: { PORT: "8000" },
});
// { handle: "p_1c5dbd00e86f4b59", pid: 242 }
```
```python
proc = sbx.process.start(
    ["python3", "-m", "http.server", "8000"],
    cwd="/tmp",
    env={"PORT": "8000"},
)
# <Process p_5dd6d23f457f1cef pid=222 running>
```
```bash
# no process command in the CLI: call the API through it
pt api POST /v1/sandboxes/$ID/processes -d '{"cmd": ["python3", "-m", "http.server", "8000"], "cwd": "/tmp"}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"cmd": ["python3", "-m", "http.server", "8000"], "cwd": "/tmp"}'
# {"handle":"p_23f435d0f64b52fe","pid":212,"pty":false}
```

| Field | Default | Rule |
| --- | --- | --- |
| `cwd` | `/` | Must exist, with no `..` |
| `env` | The sandbox's variables | Merged over them. A value you pass wins |
| `pty`, `cols`, `rows` | `false`, 80, 24 | `cols` and `rows` 1 to 1000 |
| `timeout_ms` | `0`: no deadline | Up to 86400000 (24 h). At the deadline the process group is killed and `timed_out` is `true` |

### Find a process again

List every process, or get one by its handle. Exited processes stay in the list, normally for 10 minutes, less when many are started.

```ts
const all = await sbx.process.list();
const again = await sbx.process.get("p_1c5dbd00e86f4b59");
```
```python
procs = sbx.process.list()
again = sbx.process.get("p_5dd6d23f457f1cef")
```
```bash
pt sandbox ps $ID
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/processes" -H "Authorization: Bearer $PT_TOKEN"
# {"procs":[{"handle":"p_23f435d0f64b52fe","pid":212,"cmd":["python3","-m","http.server","8000"],"running":true,…}]}
```

Processes keep running across a stop when the start restores memory (`"restore": "memory"` on the start response). A start from disk alone ends them.

## Read and stream output

Read output by passing byte offsets. Offsets count from the start of the process, so pass back the offsets you got to continue at the next byte.

```ts
const out = await proc.logs({ stdoutOffset: 0 });
// { stdout_text: "line 1\nline 2\nline 3\n", stdout_offset: 21, stdout_dropped: 0, running: false, exit_code: 0 }
```
```python
out = proc.logs(stdout_offset=0)
# stdout="line 1\nline 2\nline 3\n", stdout_offset=21, stdout_dropped=0, running=False
```
```bash
pt sandbox logs $ID --process $HANDLE   # all that is kept; --tail 50 for the last lines
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE/logs?stdout_offset=0&stderr_offset=0" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Each stream keeps the last 256 KiB. When a reader falls behind, the oldest bytes are lost, and `stdout_dropped` or `stderr_dropped` says how many. Read output while the process runs: the buffer is not storage.

### Stream output live

Follow the output as it arrives by streaming it. The stream yields `stdout`, `stderr` and a final `exit` event.

```ts
for await (const ev of proc.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
}
```
```python
for ev in proc.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
```
```bash
pt sandbox logs $ID --process $HANDLE --follow
```
```curl
curl -N "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE/stream" -H "Authorization: Bearer $PT_TOKEN"
# event: stdout | stderr | exit | error | end
```

One connection lasts 30 minutes at most. The SDKs and the CLI then reconnect at the last offset, so no byte is repeated. Output can be lost when the process writes more than the 256 KiB buffer holds while you are disconnected, or read slower than it writes: the TypeScript SDK then yields a `gap` event, the Python SDK and the API set `dropped` on the next `stdout` or `stderr` event, and the CLI prints a note on stderr (a `gap` line with `-o json`). Each says how many bytes. If the process exited and its record expired in the meantime, the stream ends with an error.

## Wait for a process to exit

Wait for the process to exit. The wait happens on the server, without polling.

```ts
const done = await proc.wait({ timeoutMs: 60_000 });
// { running: false, exit_code: 143, signal: 15, timed_out: false, wait_timed_out: false }
```
```python
proc.wait(timeout_ms=60_000)
print(proc.exit_code, proc.exit_signal)  # 143 15
```
```bash
pt api /v1/sandboxes/$ID/processes/$HANDLE --query "wait_ms=55000"
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE?wait_ms=55000" \
  -H "Authorization: Bearer $PT_TOKEN"
```

One REST wait lasts 55 s at most. The SDKs repeat it until your timeout. The TypeScript `wait` has no timeout unless you pass one. The Python `wait` defaults to 300 s. Past the timeout, the SDKs throw `PlatinumTimeoutError` and the process keeps running.

`exit_code` means nothing while `running` is `true`. `signal` is present only when a signal ended the process. It tells a `SIGTERM` (143 with `signal` 15) from a program that chose to exit 143.

## Send input

Send input by writing to `stdin`. Close it to send end-of-file.

```ts
const sort = await sbx.process.start({ cmd: ["sort"] });
await sort.stdin("b\na\n"); // { written: 4, closed: false }
await sort.closeStdin();
```
```python
sort = sbx.process.start(["sort"])
sort.stdin("b\na\n")  # 4
sort.close_stdin()
```
```bash
pt api POST /v1/sandboxes/$ID/processes/$HANDLE/stdin -d '{"data": "b\na\n", "close": true}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE/stdin" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"data": "b\na\n", "close": true}'
```

Text goes as UTF-8. Bytes go as base64 (`"encoding": "base64"` over REST). In a PTY, input goes to the terminal, so `\x03` is Ctrl-C.

### Resize a PTY

Resize the terminal by passing columns and rows.

```ts
await proc.resize(120, 40); // { ok: true, cols: 120, rows: 40 }
```
```python
proc.resize(120, 40)
```
```bash
pt api POST /v1/sandboxes/$ID/processes/$HANDLE/resize -d '{"cols": 120, "rows": 40}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE/resize" \
  -H "Authorization: Bearer $PT_TOKEN" -d '{"cols": 120, "rows": 40}'
```

## Stop a process

Stop a process by sending a signal, or kill it. Both act on the whole process group by default.

```ts
await proc.signal("SIGTERM"); // { ok: true, signal: 15 }
await proc.kill();            // SIGKILL
```
```python
proc.signal("SIGTERM")
proc.kill()
```
```bash
pt api POST /v1/sandboxes/$ID/processes/$HANDLE/signal -d '{"signal": "SIGTERM"}'
pt api DELETE /v1/sandboxes/$ID/processes/$HANDLE
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE/signal" \
  -H "Authorization: Bearer $PT_TOKEN" -d '{"signal": "SIGTERM"}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/processes/$HANDLE" -H "Authorization: Bearer $PT_TOKEN"
```

A signal is a number or a name such as `SIGTERM` or `TERM`. Pass `group: false` to signal only the process itself. `kill` keeps the record, so the logs and exit code stay readable.

Deleting the sandbox ends all its processes.

## Limits

| Limit | Value |
| --- | --- |
| Running processes per sandbox | 64 |
| Output kept per stream | 256 KiB |
| One `logs` read | Default 64 KiB, max 4 MiB per stream |
| Exited process kept | Normally 10 minutes, less when many are started |
| One REST wait (`wait_ms`) | 55000 ms |
| One stream connection | 5 to 1800 s (`max_seconds`, default 1800) |
| One `stdin` write | 1 MiB |
| Calls per sandbox | 50 per second, bursts of 100, shared with `exec` |
| Open waits, streams, watches and terminals | 32 per sandbox, 256 per organization |

## Errors

To retry a start whose answer was lost without running the command twice, send an `Idempotency-Key`: see [Retries and idempotency](idempotency.md).

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `process_start_failed` | The command could not start. |
| `404` | `process_not_found` | No such process, or it exited and is no longer kept. |
| `409` | `sandbox_not_running` | The sandbox is not `running`. |
| `409` | `managed_procs_unsupported` | The template predates managed processes. Rebuild it. |
| `409` | `process_not_running` | The process has exited. |
| `409` | `stdin_closed` | You closed `stdin` earlier. |
| `409` | `stdin_not_read` | The process does not read its input. |
| `409` | `not_a_pty` | The process has no PTY to resize. |
| `409` | `process_limit_reached` | The sandbox runs 64 processes. |
| `413` | `payload_too_large` | One `stdin` write is over 1 MiB. |
| `429` | `rate_limited` | Over the call or open-connection limits. |

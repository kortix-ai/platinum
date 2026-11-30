---
icon: Code
title: "Commands & code execution"
sidebarTitle: "Commands & code"
description: Run one-shot commands and code snippets inside a sandbox.
---

Run one-shot commands and code snippets inside a sandbox. Use `exec` for commands and `run-code` for snippets. For anything that has to outlive the request, use [managed processes](processes.md). For an interactive shell that stays alive, use the [terminal](terminal.md).

## Run a command

`POST /v1/sandboxes/:id/exec` runs one process. The call returns when the process exits or `timeout_ms` fires. The default timeout is 30 s. One call can wait about 85 s at most: a larger `timeout_ms` (the field accepts up to 300000) is lowered to what the request can still deliver, and the response then carries `timeout_ms` with the value applied and `timeout_ms_clamped: true`.

For a server, build, watcher, or other task that should outlive the request, use
a [managed process](processes.md) instead.

An argv array runs with `execve`. A string runs with `sh -c`. `sh()` is shorthand for the string form. `check()` throws on a non-zero exit code.

```ts
const r = await sbx.exec(["python3", "-c", "print(2+2)"], { timeoutMs: 30_000 });
r.check();
const out = await sbx.sh("ls -la /tmp && date");
```

```python
r = sbx.exec(["python3", "-c", "print(2+2)"], timeout_ms=30_000)
r.check()
out = sbx.sh("ls -la /tmp && date")
```

```bash
pt sandbox exec $ID 'python3 -c "print(2+2)"'
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000}'
```

The REST response wraps the result: `{ "result": { "ok": true, "stdout": "4\n", "exit_code": 0 } }`.

### No state between calls

Each call starts a new process. No state carries between calls. There is no per-call `cwd` or `env`. `env` values set at sandbox create ([Sandboxes](sandboxes.md)) apply to every call.

For a working directory, use a shell string: `"cd /workspace && make"`.

### Background processes

`exec` is for one-shot commands, and a background job started with `cmd &` ends with the call. To keep a server, build, or watcher running,
start a [managed process](processes.md) instead.

To detach a job inside one `exec`, give it its own session and drop its output:

```bash
pt sandbox exec $ID 'setsid nohup python3 -m http.server 8000 >/dev/null 2>&1 &'
```

Redirect all three streams. The call does not wait on a detached job's open pipes, and drops anything the job writes to them after it returns. To keep the output, send it to a file: `setsid nohup cmd > /tmp/cmd.log 2>&1 < /dev/null &`. Use this form for a server you expose behind a [preview URL](networking.md#use-preview-urls). A [managed process](processes.md) does the same with less to get right: it outlives the call, keeps its output to read later, and stops by handle.

## Run code

`POST /v1/sandboxes/:id/run-code` runs a code snippet in one call. `lang` is `python` (default), `node`, `bash`, or `sh`.

Each call starts a fresh interpreter, so nothing persists between calls. For variables that persist, see [Build a Python code interpreter](code-interpreter.md).

The matching interpreter must be installed in the sandbox. A missing interpreter exits `127` with empty `stdout` and the reason in `stderr` and `error`, but the call itself succeeds, so check `exit_code`. Combined `stdout` + `stderr` over 16 MiB fails the call, for `exec` and `run-code` alike, with `413 output_too_large` and the limit in `max_bytes`. The command has already run, so sending the call again runs it again. Redirect large output to a file and [download it](filesystem.md).

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
```

```python
r = sbx.run_code("print(2+2)", lang="python")
```

```bash
pt sandbox run-code $ID 'print(2+2)' --lang python
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"code": "print(2+2)", "lang": "python"}'
```

The response is flat: `{ stdout, stderr, exit_code, duration_ms, lang }`.

Output is text only (`stdout`/`stderr`). For plots, images, or other files, write them to disk. Then fetch them with the [filesystem API](filesystem.md).

## See also

- **[Managed processes](processes.md)** — start a process that outlives the call
- **[Filesystem](filesystem.md)** — read, write, and search files; watch for changes
- **[Terminal](terminal.md)** — interactive PTY over WebSocket
- **[Python SDK](sdk/python.md)** — async client `AsyncPlatinum` mirrors these methods 1:1
- **[API reference](/docs/api)** — full request/response schemas

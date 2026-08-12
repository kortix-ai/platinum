---
icon: SquareTerminal
title: Processes & code execution
description: Run one-shot commands and code snippets inside a sandbox.
---

Run one-shot commands and code snippets inside a sandbox. Use `exec` for commands and `run-code` for snippets. For anything that has to outlive the request, use [managed processes](processes.md). For an interactive shell that stays alive, use the [terminal](terminal.md).

## Run a command

`POST /v1/sandboxes/:id/exec` runs one process. The call returns when the process exits or `timeout_ms` fires. The default timeout is 30 s. The maximum is 300 s.

> **A reverse proxy in front of the API may cut the request sooner than
> `timeout_ms`.** On the hosted API the edge gives up waiting for response
> headers after 90 s, so an exec whose command runs longer than that fails with
> a bare `504` from the edge rather than the API's own
> `{"code":"exec_timeout"}` — even though the request was accepted. The command
> itself keeps running in the sandbox; only the result is lost.
>
> For anything that may run past ~90 s, don't hold the request open. Start it as a
> [managed process](processes.md) and poll or stream it: the start call returns in
> milliseconds, so no proxy timeout applies, and the exit code and output are still
> yours afterwards.
>
> Self-hosted deployments can raise `response_header_timeout` in
> `infra/caddy/Caddyfile` to the full 300 s. Behind a CDN, check its origin
> timeout too — Cloudflare's is ~100 s and it returns `524`, not `504`.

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

`exec` kills the whole process group when the call returns, so a process backgrounded with `&` does not survive it.

To keep a server, build, or watcher running past the call, start it as a [managed process](processes.md) instead. It returns a handle in milliseconds, keeps running, buffers its output, and can be reconnected to, streamed, signalled, and waited on:

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd": ["myserver"], "cwd": "/workspace"}'
```

The old `setsid` workaround still works, and is worth knowing for a sandbox whose in-VM agent predates managed processes (those answer `409 managed_procs_unsupported`). Its cost is that the output goes nowhere the API can reach and the exit code is lost, so you have to redirect to a file and poll it:

```bash
setsid myserver >/tmp/server.log 2>&1 </dev/null &
```

## Run code

`POST /v1/sandboxes/:id/run-code` runs a code snippet in one call. `lang` is `python` (default), `node`, `bash`, or `sh`.

The matching interpreter must be installed in the sandbox. A missing interpreter exits `127` with empty output and no error, so check `exit_code`. Combined `stdout` + `stderr` over 16 MiB fails the call. Redirect large output to a file and [download it](filesystem.md).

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

- **[Managed processes](processes.md)** — start a process that outlives the call, then reconnect by handle
- **[Filesystem](filesystem.md)** — read, write, and search files; watch for changes
- **[Terminal](terminal.md)** — interactive PTY over WebSocket
- **[Python SDK](sdk/python.md)** — async client `AsyncPlatinum` mirrors these methods 1:1
- **[API reference](/docs/api)** — full request/response schemas

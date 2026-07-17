---
icon: SquareTerminal
title: Processes & code execution
description: Run one-shot commands and code snippets inside a sandbox.
---

Run one-shot commands and code snippets inside a sandbox: `exec` for commands, `run-code` for snippets.

## Run a command

`POST /v1/sandboxes/:id/exec` runs one process and returns when it exits or the timeout fires.

```ts
const { stdout, exit_code } = await sbx.exec(["python3", "-c", "print(2+2)"]);
const r = await sbx.sh("ls -la /tmp && date");
```

```python
r = sbx.exec(["python3", "-c", "print(2+2)"])
r = sbx.sh("ls -la /tmp && date")
r.check()
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": ["python3", "-c", "print(2+2)"], "timeout_ms": 30000}'
pt sandbox exec $ID 'python3 -c "print(2+2)"'
```

```jsonc
{ "result": { "ok": true, "stdout": "4\n", "exit_code": 0 } }
```

Env vars from sandbox create ([`envVars`](sandboxes.md)) are injected into every exec and run-code call. There is no per-call `cwd` or `env` — for a working directory, use a shell string: `"cd /workspace && make"`.

Each exec is a fresh process — no sticky cwd, env, or shell history. The process group is killed when the foreground command exits, so jobs backgrounded with `&` die too. To keep a daemon running, detach it into a new session and redirect away from the exec pipes: `sbx.sh("setsid myserver >/tmp/server.log 2>&1 </dev/null")`. For stateful workflows, keep state in the filesystem or hold a live shell over the [terminal](terminal.md).

## Run code

`POST /v1/sandboxes/:id/run-code` is a one-call interpreter — it pipes the snippet to the language binary via exec.

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
```

```python
r = sbx.run_code("print(2+2)", lang="python")
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "print(2+2)", "lang": "python"}'
```

The response is flat: `{ stdout, stderr, exit_code, duration_ms, lang }`.

| `lang` | Runs as | Needs in guest |
|---|---|---|
| `python` (default) | `python3 -c` | `python3` |
| `node` | `node -e` | `node` |
| `bash` | `bash -c` | `bash` |
| `sh` | `bash -c` (same as `bash`) | `bash` |

Output is text only (`stdout`/`stderr`). For plots, images, or other files, write them to disk and fetch them with the [filesystem API](filesystem.md).

## Request fields

| Field | Applies to | Type | Notes |
|---|---|---|---|
| `cmd` | exec | string[] or string | Array = direct exec, no shell. String = auto-wrapped in `sh -c`. |
| `code` | run-code | string | Max 1 MiB. |
| `lang` | run-code | string | `language` is an accepted alias. When both are omitted, the sandbox's create-time `language` applies, then `python`. |
| `timeout_ms` | both | int | 100–300000, default 30000. |

## Errors

| Case | Result |
|---|---|
| Sandbox not `running` | `409` with `code: "sandbox_not_running"` |
| Command fails (exec) | Error in `result.error` and at the top level |
| Timeout (exec) | `result.timed_out: true`, `exit_code: -1` |
| Missing binary or interpreter | `exit_code: 127`, empty output — not an HTTP error |
| Host agent not responding (exec) | `504` |
| Guest transport failure (run-code) | `502` with `exit_code: -1` and `error: "exec failed"` |

Empty `stdout`/`stderr` are omitted on the wire — the SDKs normalize them to `""`.

## Limits

| Limit | Value |
|---|---|
| Reply size (stdout + stderr combined) | 16 MiB per call — bigger fails; redirect to a file and [download it](filesystem.md) |
| Rate | 50 requests/s per sandbox, burst 100 — then 429 |

Both endpoints talk to an in-VM agent over a host-private channel — the agent is not on the network bridge, so a compromised neighbour can't reach it.

## See also

- **[Filesystem](filesystem.md)** — read, write, and search files; watch for changes
- **[Terminal](terminal.md)** — interactive PTY over WebSocket
- **[Python SDK](sdk/python.md)** — async client `AsyncPlatinum` mirrors these methods 1:1
- **[API reference](/docs/api)** — full request/response schemas

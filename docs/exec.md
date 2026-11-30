---
icon: SquareTerminal
title: Processes & code execution
description: Run a command or a code snippet in a sandbox and get its output back in one call.
---

`exec` runs a command and `runCode` runs a snippet. Both wait for it to finish and return its output. For anything that should keep running after the call, start a [managed process](processes.md).

## Run a command

```ts
const r = await sbx.exec(["python3", "-c", "print(2+2)"]);
console.log(r.stdout, r.exit_code); // 4 0
(await sbx.sh("cd /workspace && make")).check();
```
```python
r = sbx.exec(["python3", "-c", "print(2+2)"])
print(r.stdout, r.exit_code)  # 4 0
sbx.sh("cd /workspace && make").check()
```
```bash
pt sandbox exec $SBX 'python3 -c "print(2+2)"'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": ["python3", "-c", "print(2+2)"]}'
```

- An array runs the program directly. A string runs with `sh -c`. `sh()` is the string form.
- `check()` throws on a non-zero exit code.
- Each call is a new process. There is no `cwd` or `env` per call: use `cd … &&` in a shell string. The sandbox's [environment](sandboxes.md#update-environment-variables) applies to every call.
- Anything you start with `&` is killed when the call returns. Use a [managed process](processes.md) for servers and watchers.

## Set a timeout

```ts
await sbx.exec("make test", { timeoutMs: 80_000 });
```
```python
sbx.exec("make test", timeout_ms=80_000)
```
```bash
pt sandbox exec $SBX --timeout 80 'make test'
```

The default is 30 seconds. One call can wait about 85 s at most. Ask for more (the field accepts up to 300000) and the response says what applied, with `timeout_ms` and `timeout_ms_clamped: true`. A command that runs out of time is killed. The SDKs throw, the CLI exits `124`, and the HTTP result has `exit_code: -1` with `error: "timeout"`.

## Run code

```ts
const r = await sbx.runCode("print(2+2)", { lang: "python" });
```
```python
r = sbx.run_code("print(2+2)", lang="python")
```
```bash
pt sandbox run-code $SBX 'print(2+2)' --lang python
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/run-code" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"code": "print(2+2)", "lang": "python"}'
```

`lang` is `python` (the default), `node`, `bash` or `sh`. The response has `stdout`, `stderr`, `exit_code`, `duration_ms` and `lang`.

Each call starts a fresh interpreter. To keep variables between calls, use a [code context](code-interpreter.md). Output is text only, so write plots and other files to disk and [download them](filesystem.md).

## Limits

| | |
|---|---|
| Timeout | 30 s by default, about 85 s at most |
| Output | 16 MiB of `stdout` and `stderr` together |
| `runCode` snippet | 1 MiB |

## Errors

| Code | Status | Meaning |
|---|---|---|
| `output_too_large` | 413 | The command ran but its output is over 16 MiB. Sending it again runs it again. Redirect output to a file instead. |
| `interpreter_not_found` | 200 | `runCode` found no interpreter for `lang`. `exit_code` is `127`. |
| `exec_timeout` | 504 | The call ran out of time. The command may still be running. |
| `sandbox_not_running` | 409 | Start the sandbox, or add [`resume`](sandboxes.md#resume-on-call). |

## See also

- **[Managed processes](processes.md)**: run something that outlives the call
- **[Code interpreter](code-interpreter.md)**: Python that keeps its state
- **[Filesystem](filesystem.md)**: move files in and out
- **[Terminal](terminal.md)**: an interactive shell

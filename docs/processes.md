---
icon: Play
title: Managed processes
description: Keep servers, builds and watchers running after the request returns.
---

A managed process keeps running after the call that started it. Use one for dev servers, long builds, watchers and REPLs. For a command that finishes inside one request, use [`exec`](exec.md).

## Start a process

```ts
const proc = await sbx.process.start({ cmd: ["npm", "run", "dev"], cwd: "/workspace" });

for await (const ev of proc.stream()) {
  if (ev.type === "stdout") process.stdout.write(ev.text);
}
```
```python
proc = sbx.process.start(["npm", "run", "dev"], cwd="/workspace")

for ev in proc.stream():
    if ev.type == "stdout":
        print(ev.data, end="")
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/processes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": ["npm", "run", "dev"], "cwd": "/workspace"}'
```

`start` returns right away with a `handle`. `cwd` defaults to `/`. `env` is merged over the sandbox's own. There is no timeout unless you set `timeout_ms`. The stream ends when the process exits.

## Work with it

```ts
await proc.stdin("yes\n");
await proc.signal("SIGTERM");
const done = await proc.wait();
console.log(done.exit_code);

const again = await sbx.process.get(proc.handle); // from another client
```
```python
proc.stdin("yes\n")
proc.signal("SIGTERM")
proc.wait()
print(proc.exit_code)

again = sbx.process.get(proc.handle)  # from another client
```

- `logs()` reads output from a byte offset. `stream()` follows it live.
- `closeStdin()` / `close_stdin()` sends EOF.
- `kill()` sends `SIGKILL`. Signals go to the whole process group by default.
- `list()` shows every process, including ones that exited in the last 10 minutes.

Set `pty: true` for a program that needs a terminal. Its output all arrives on stdout, and `resize()` sets the window size.

## What survives

| After | Managed processes |
|---|---|
| A stop and start with `restore: "memory"` | Still running |
| A stop and start with `restore: "disk_only"` | Gone. Start them again. |
| Delete | Gone |

See [Check what came back](sandboxes.md#check-what-came-back).

## Limits

| | |
|---|---|
| Running processes per sandbox | 64 |
| Output kept | The last 256 KiB per stream. Older bytes are dropped. |
| Exited processes kept | 10 minutes |
| `timeout_ms` | Up to 24 hours. `0`, the default, means none. |

## Errors

| Code | Status | Meaning |
|---|---|---|
| `process_not_found` | 404 | No such handle. It exited over 10 minutes ago, or the sandbox booted fresh since. |
| `process_not_running` | 409 | It already exited. |
| `process_limit_reached` | 409 | 64 are already running. Stop one first. |
| `process_start_failed` | 400 | The command couldn't start, for example the program doesn't exist. |
| `managed_procs_unsupported` | 409 | The template is too old. Rebuild it. `exec` still works. |

## See also

- **[Processes & code execution](exec.md)**: one-shot commands and code
- **[Terminal](terminal.md)**: an interactive shell
- **[Run Docker in a sandbox](docker.md)**: `dockerd` as a managed process
- **[API reference](/docs/api)**: full request and response shapes

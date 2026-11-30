---
icon: Terminal
title: Terminal & SSH
description: Get an interactive shell in any running sandbox.
---

Open a shell inside a running sandbox from the dashboard, the CLI, or any WebSocket client. To run commands from code, use [exec](exec.md) instead.

## Quickstart

```bash
pt sandbox ssh $ID
```

You get a login shell; `exit` leaves. Pipe a script in with `echo "uptime" | pt sandbox ssh $ID`. In the dashboard, use the sandbox's **Terminal** tab.

## Connect over WebSocket

```
GET wss://api.platinum.dev/v1/sandboxes/:id/terminal
```

A raw byte pipe to the shell. Feed the output straight to an xterm. The SDKs have no wrapper, so use any WebSocket client.

```ts
import WebSocket from "ws";

const ws = new WebSocket(`wss://api.platinum.dev/v1/sandboxes/${id}/terminal`, {
  headers: { Authorization: `Bearer ${process.env.PT_TOKEN}` },
});
ws.on("open", () => {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (b) => ws.send(b));
});
ws.on("message", (data) => process.stdout.write(data as Buffer));
ws.on("close", () => process.exit(0));
```
```python
import asyncio, os, sys, websockets

async def shell(sandbox_id: str):
    url = f"wss://api.platinum.dev/v1/sandboxes/{sandbox_id}/terminal"
    hdrs = {"Authorization": f"Bearer {os.environ['PT_TOKEN']}"}
    async with websockets.connect(url, additional_headers=hdrs) as ws:
        await ws.send("uptime\n")
        async for chunk in ws:
            sys.stdout.buffer.write(chunk if isinstance(chunk, bytes) else chunk.encode())
            sys.stdout.buffer.flush()

asyncio.run(shell("sbx_..."))
```

- The sandbox must be `running`, and your key needs `sandboxes:write`.
- Browsers can't set headers on a WebSocket, so pass `?token=$PT_TOKEN` instead.
- The terminal is 80×24 and can't be resized. Closing the socket kills the shell. For a PTY that resizes and survives a reconnect, start a [process](processes.md) with `pty: true`.
- Keystrokes count as activity, so a terminal you're typing in won't [auto-stop](sandboxes.md#retention).
- If the sandbox runs in another [region](regions.md), connect to its `api_url`.

## Inject SSH keys

```ts
const sbx = await client.sandboxes.create(
  { template: "my-sshd-template", ssh_keys: ["ssh-ed25519 AAAA… you@laptop"] },
  { waitForRunning: true },
);
await sbx.addSshKeys(["ssh-ed25519 AAAA… you@laptop", "ssh-ed25519 AAAA… ci"]);
```
```python
sbx = client.sandboxes.create(
    template="my-sshd-template",
    ssh_keys=["ssh-ed25519 AAAA… you@laptop"],
    wait_for_running=True,
)
sbx.add_ssh_keys(["ssh-ed25519 AAAA… you@laptop", "ssh-ed25519 AAAA… ci"])
```
```bash
pt api POST /v1/sandboxes/$ID/ssh-keys -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/ssh-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```

Keys go to `/root/.ssh/authorized_keys`.

- Each call replaces the whole set. Send the full list every time.
- The sandbox must be `running`.
- `pt-base` runs no SSH server. Your [template](templates.md) has to install and start `openssh-server`.
- There's no public SSH gateway. To reach `sshd` from outside, [expose port 22 as TCP](networking.md#expose-a-raw-tcp-port).
- Before you turn a sandbox with keys into a template, [snapshot](snapshots.md) it with `clear_ssh_keys: true`.

## Errors

Refusals come back as HTTP, before the upgrade.

| Status | `code` | Meaning |
|---|---|---|
| `401` | | Missing or bad credential. |
| `403` | | Key lacks `sandboxes:write`, or is scoped to another sandbox. |
| `404` | `sandbox_not_found` | No such sandbox in your organization. |
| `409` | `sandbox_not_running` | Start the sandbox first. `state` says what it is. |
| `426` | `upgrade_required` | Plain HTTP request, no `Upgrade: websocket`. |
| `429` | `rate_limited` | Too many long-running calls open on this sandbox (32) or organization (256). |
| `501` | `runtime_capability_unsupported` | This sandbox's runtime has no terminal. |

After the upgrade, the close code says why it ended:

| Code | Meaning |
|---|---|
| `1000` | The shell exited. |
| `1011` | The sandbox couldn't be reached. The reason says more. |
| `1012` | The API is restarting. Reconnect. |
| `1013` | You sent input faster than the shell read it. |

## See also

- **[Exec](exec.md)**: run commands from code.
- **[Processes](processes.md)**: a PTY that resizes and outlives the connection.
- **[Filesystem](filesystem.md)**: move files in and out.
- **[Networking](networking.md)**: expose ports and control outbound traffic.

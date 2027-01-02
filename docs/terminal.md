---
icon: Terminal
title: Terminal & SSH
description: Open an interactive shell in a sandbox from the dashboard, the CLI or a WebSocket, and install SSH keys.
---

The terminal is an interactive login shell in a sandbox, carried over a WebSocket. Use it to work in a sandbox by hand. Use [exec](exec.md) for commands from code.

Open it in the **Terminal** tab of a sandbox in the [dashboard](https://www.platinum.dev/dashboard#sandboxes). The sandbox must be `running`.

## Quickstart

```bash
pt sandbox ssh $ID
# ✓ connected — sbx_01M8…   (Ctrl-D or 'exit' to leave)
# root@aec-sandbox:/#
```

The CLI opens the same WebSocket shell as the dashboard. It needs no SSH key and no open port.

## Open the web terminal

Open a shell in the browser by selecting the sandbox.

1. In the [dashboard](https://www.platinum.dev/dashboard#sandboxes), open **Sandboxes**.
2. Select a running sandbox.
3. Open the **Terminal** tab.

The dashboard signs in with your session, so it needs no key.

## Open a shell from the CLI

Open a shell by passing the sandbox id to `pt sandbox ssh`. `pt sandbox shell` is the same command.

```bash
pt sandbox ssh $ID
echo "uptime; exit" | pt sandbox ssh $ID   # pipe a script
```

Ctrl-C, arrow keys and Tab reach the remote shell. Ctrl-D or `exit` leaves. With piped input, the CLI sends end-of-input to the shell when the input ends.

## Connect a WebSocket client

Connect any WebSocket client to `GET /v1/sandboxes/:id/terminal`. The socket carries raw bytes both ways, so feed the output straight to a terminal emulator such as xterm.js.

```ts
// no SDK method: connect any WebSocket client, here the "ws" package
import WebSocket from "ws";

const url = `${process.env.PT_API_URL!.replace(/^http/, "ws")}/v1/sandboxes/${id}/terminal`;
const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${process.env.PT_TOKEN}` } });
ws.on("open", () => ws.send("echo hello; exit\n"));
ws.on("message", (data) => process.stdout.write(data as Buffer)); // ...hello\r\nlogout\r\n
ws.on("close", (code) => console.log("closed", code));            // closed 1000
```
```python
# no SDK method: connect any WebSocket client, here the "websockets" package
import asyncio, os, websockets

async def shell(sandbox_id: str):
    url = os.environ["PT_API_URL"].replace("http", "ws", 1) + f"/v1/sandboxes/{sandbox_id}/terminal"
    hdrs = {"Authorization": f"Bearer {os.environ['PT_TOKEN']}"}
    async with websockets.connect(url, additional_headers=hdrs) as ws:
        await ws.send("echo hello; exit\n")
        async for chunk in ws:
            print(chunk if isinstance(chunk, str) else chunk.decode(errors="replace"), end="")

asyncio.run(shell("sbx_..."))
```
```bash
pt sandbox ssh $ID
```
```curl
# curl cannot hold a WebSocket. A plain GET answers 426 upgrade_required.
curl "$PT_API_URL/v1/sandboxes/$ID/terminal" -H "Authorization: Bearer $PT_TOKEN"
# {"error":"use websocket upgrade","code":"upgrade_required"}
```

Send the key in the `Authorization` header. A browser cannot set headers on a WebSocket, so it can pass `?token=` in the URL instead. Only this route accepts `?token=`. A scoped key needs `sandboxes:write`.

The shell opens at 80×24. Ask for another size with `?rows=50&cols=180`, each a whole number from 1 to 1000. `pt sandbox ssh` asks for the size of its own window. The size does not change while the shell runs.

The shell ends when the socket closes, and the socket closes when the shell exits. A job left in the background goes on running, without a terminal. A sandbox from an older template can still open at 80×24 and stay open until such a job ends.

For a terminal that resizes and survives a reconnect, start a [managed process](processes.md#choose-pipes-or-a-pty) with `pty: true`.

Keystrokes and output count as activity for the idle timer. An open terminal with no traffic does not keep the sandbox running.

## Install SSH keys

Install OpenSSH public keys by passing the full list. The keys go to `/root/.ssh/authorized_keys`.

```ts
const sbx = await client.sandboxes.create(
  { template: "my-sshd-template", ssh_keys: ["ssh-ed25519 AAAA… you@laptop"] },
  { waitForRunning: true },
);
await sbx.addSshKeys(["ssh-ed25519 AAAA… you@laptop", "ssh-ed25519 AAAA… ci"]);
// { ok: true, count: 2 }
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
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/ssh-keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
# {"ok":true,"count":1}
```

Each call replaces the whole file, so send every key you want to keep. The sandbox must be running.

The keys are useful only to an SSH server. Install and start `openssh-server` in your [template](templates.md), then expose port 22 as a [raw TCP port](networking.md#expose-a-raw-tcp-port). Before you make a template from a sandbox with keys in it, snapshot with `clear_ssh_keys: true` ([Snapshots](snapshots.md)).

## Limits

| Limit | Value |
| --- | --- |
| Terminal size | 80×24, or `rows` and `cols` from 1 to 1000, fixed once the shell runs |
| Shells per connection | 1 |
| Open terminals | Count toward 32 long-held calls per sandbox and 256 per organization |
| Input before the shell starts | 64 KiB |
| Input the shell has not read | 8 MiB |
| SSH keys per call | 64, each up to 16384 characters |

## Errors

### When the connection is refused

A refusal comes before the upgrade, as an HTTP status:

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `bad_request` | `rows` or `cols` is not a whole number from 1 to 1000 |
| `401` | | No key, or a key that is not valid |
| `403` | | A key without `sandboxes:write`, or a key scoped to another sandbox |
| `404` | `sandbox_not_found` | No such sandbox in your organization |
| `409` | `sandbox_not_running` | The sandbox is not running. `state` says what it is |
| `426` | `upgrade_required` | A plain HTTP request, without `Upgrade: websocket` |
| `429` | `rate_limited` | The sandbox already has 32 long-held calls open, or the organization 256 |
| `501` | `runtime_capability_unsupported` | The sandbox's runtime has no terminal |

### When the socket closes

| Close code | Meaning |
| --- | --- |
| `1000` | The shell exited |
| `1008` | The sandbox changed owner or runtime after the upgrade |
| `1011` | The sandbox could not be reached. The reason says why |
| `1012` | The API is restarting. Reconnect |
| `1013` | Too much input: 64 KiB before the shell started, or 8 MiB the shell did not read |

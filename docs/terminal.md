---
icon: Terminal
title: Terminal & SSH
description: Open an interactive shell in a sandbox — dashboard, CLI, or raw WebSocket — and inject SSH keys.
---

The terminal gives you an interactive shell inside a sandbox. Use it from the dashboard, the `pt` CLI, or any WebSocket client. For programmatic commands, use [exec](exec.md).

## Open the web terminal

Open the dashboard → [sandbox](https://www.platinum.dev/dashboard#sandboxes) → **Terminal** tab. This gives an in-browser shell on any `running` sandbox. It runs over the WebSocket endpoint below.

## Open an interactive shell

The endpoint is a raw byte pipe to a shell in the sandbox:

```
GET wss://api.platinum.dev/v1/sandboxes/:id/terminal
Upgrade: websocket
```

Before you connect, note:

- The sandbox must be `running`.
- The terminal opens at 80×24. It cannot resize, and the shell dies with the connection. For a PTY that resizes, survives a reconnect, and reports an exit code, start a [managed process](processes.md) with `pty: true`.
- The SDKs have no terminal wrapper. Connect any WebSocket client.
- Authenticate with `Authorization: Bearer $PT_TOKEN`. Browsers cannot set headers on a WebSocket upgrade. Pass `?token=$PT_TOKEN` instead — only this endpoint accepts it. The dashboard uses your session cookie.

```ts
// no SDK wrapper — connect any WebSocket client, for example "ws"
import WebSocket from "ws";

const ws = new WebSocket(
  `wss://api.platinum.dev/v1/sandboxes/${id}/terminal`,
  { headers: { Authorization: `Bearer ${process.env.PT_TOKEN}` } },
);
ws.on("open", () => {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (b) => ws.send(b));
});
ws.on("message", (data) => process.stdout.write(data as Buffer));
ws.on("close", () => process.exit(0));
```

```python
# no SDK wrapper — connect any WebSocket client, for example "websockets"
import asyncio, os, sys, websockets

async def shell(sandbox_id: str):
    url = f"wss://api.platinum.dev/v1/sandboxes/{sandbox_id}/terminal"
    hdrs = {"Authorization": f"Bearer {os.environ['PT_TOKEN']}"}
    async with websockets.connect(url, additional_headers=hdrs) as ws:
        await ws.send("uptime\n")
        async for chunk in ws:
            out = chunk if isinstance(chunk, bytes) else chunk.encode()
            sys.stdout.buffer.write(out)
            sys.stdout.buffer.flush()

asyncio.run(shell("sbx_..."))
```

```bash
pt sandbox ssh sbx_123           # alias: pt sandbox shell
echo "uptime" | pt sandbox ssh sbx_123   # pipe stdin to run a script
```

```curl
# curl cannot upgrade to WebSocket. Use a raw byte client, such as the TS or Python sample above, or pt sandbox ssh.
# wscat connects, but it sends each line without a newline, so the shell never runs it.
```

Output is the raw shell stream. Feed it straight to an xterm. When the socket closes, the shell dies. When the shell exits, the socket closes.

Keystrokes and output count as [auto-stop](sandboxes.md) activity. An idle terminal does not keep the sandbox alive.

## Refusals

A request the API can refuse is refused before the upgrade, with an HTTP status and a JSON `code`, like every other route:

| Status | `code` | Meaning |
|---|---|---|
| `401` | | no or invalid credential |
| `403` | | host credential, a key without `sandboxes:write`, or a key scoped to another sandbox |
| `404` | `sandbox_not_found` | no such sandbox in your org (another org's sandbox answers the same) |
| `409` | `sandbox_not_running` | the sandbox is not `running`; `state` says what it is |
| `426` | `upgrade_required` | a plain HTTP request, without `Upgrade: websocket` |
| `501` | `runtime_capability_unsupported` | the sandbox's runtime has no terminal |

## Close codes

After the upgrade:

| Code | Meaning |
|---|---|
| `1000` | shell exited |
| `1011` | the guest could not be reached, or an upstream error — the reason string says which |
| `1012` | the API is restarting — reconnect immediately |

## Inject SSH keys

Pass OpenSSH public keys at create, or replace the set later. Keys land in `/root/.ssh/authorized_keys`.

Before you call:

- Each call **replaces** the whole set. Send the complete list every time. To rotate a key out, call again without it.
- The sandbox must be `running`.
- Before you publish a [template](templates.md) from a sandbox with injected keys, snapshot with `clear_ssh_keys: true` — see [snapshots](snapshots.md).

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
pt api POST /v1/sandboxes/$ID/ssh-keys \
  -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/ssh-keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```

The default template does not run an SSH server. To use these keys, your [template](templates.md) must install and start `openssh-server`. There is no public SSH gateway, and [preview URLs](networking.md) carry HTTP only. To get a shell, connect the terminal WebSocket above, not a plain `ssh` client.

## See also

- **[Exec](exec.md)** — programmatic command execution
- **[Managed processes](processes.md)** — a resizable, reconnectable PTY that outlives the connection
- **[Filesystem](filesystem.md)** — file transfer without scp
- **[Networking](networking.md)** — expose ports, preview URLs, egress policy
- [API reference](/docs/api)

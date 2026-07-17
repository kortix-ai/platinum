---
icon: Terminal
title: Terminal & SSH
description: Interactive shell access — the dashboard terminal, the raw WebSocket, and SSH key injection.
---

Open an interactive shell inside a sandbox — from the dashboard or any WebSocket client. For programmatic commands, use [exec](exec.md).

## Open the web terminal

Dashboard → [sandbox](https://platinum.dev/dashboard#sandboxes) → **Terminal** tab. An in-browser shell on any `running` sandbox, no setup. It runs over the WebSocket below.

## Connect over WebSocket

A raw byte pipe to a shell in the sandbox:

```
GET wss://api.platinum.dev/v1/sandboxes/:id/terminal
Upgrade: websocket
```

Connect any WebSocket client directly — there is no SDK wrapper. The sandbox must be `running`. Authenticate with `Authorization: Bearer $PT_TOKEN`. Browsers that can't set headers on a WebSocket upgrade can pass `?token=$PT_TOKEN` instead — it works only on this endpoint. The dashboard uses your session cookie.

```ts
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
wscat -c "wss://api.platinum.dev/v1/sandboxes/$ID/terminal" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Output is the raw shell stream — feed it straight to an xterm. The terminal opens at 80×24 and can't be resized. Closing the socket kills the shell; the shell exiting closes the socket. Keystrokes and output both count as [auto-stop](sandboxes.md) activity, but an idle terminal does not keep the sandbox alive on its own.

## Inject SSH keys

Pass OpenSSH public keys at create, or replace the set later:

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
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/ssh-keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"keys": ["ssh-ed25519 AAAA… you@laptop"]}'
```

Keys land in `/root/.ssh/authorized_keys`. Each call **replaces** the whole set, so send the complete list every time — to rotate a key out, call again without it. The sandbox must be `running`.

The default template doesn't run an SSH server. To use these keys, your [template](templates.md) must install and start `openssh-server`. There's no public SSH gateway and [preview URLs](networking.md) carry HTTP only, so connect the terminal WebSocket above rather than a plain `ssh` client.

Publishing a template from a sandbox that had keys injected? Snapshot with `clear_ssh_keys: true` to wipe them first — see [snapshots](snapshots.md).

## Close codes

| Code | Meaning |
|---|---|
| `1000` | shell exited |
| `1008` | sandbox belongs to another org |
| `1011` | unknown sandbox, not running, or upstream error — the reason string says which |
| `1012` | control plane restarting (deploy) — reconnect immediately |

## See also

- **[Exec](exec.md)** — programmatic command execution
- **[Filesystem](filesystem.md)** — file transfer without scp
- **[Networking](networking.md)** — expose ports, preview URLs, egress policy
- [API reference](/docs/api)

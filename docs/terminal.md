---
icon: Terminal
title: Terminal & SSH
description: Interactive shell access — the dashboard terminal, the raw PTY WebSocket, and SSH key injection.
---

Open an interactive, human-driven shell inside a sandbox — from the dashboard or any WebSocket client. For programmatic command execution, use [exec](exec.md).

## Use the web terminal

Dashboard → [sandbox](https://platinum.dev/dashboard#sandboxes) → **Terminal** tab: an in-browser shell on any `running` sandbox, no setup. It runs over the same WebSocket documented below.

## Connect to the terminal WebSocket

A raw byte pipe to a PTY in the guest:

```
GET wss://api.platinum.dev/v1/sandboxes/:id/terminal
Upgrade: websocket
```

No SDK wrapper — connect any WebSocket client directly. The sandbox must be `running`. Authenticate the upgrade with any one of:

| Credential | For |
|---|---|
| `Authorization: Bearer $PT_TOKEN` header | programmatic clients — preferred |
| `?token=$PT_TOKEN` query param | clients that can't set headers on a WS upgrade (browsers) |
| Session cookie | the dashboard |

`?token=` works only on this endpoint — the rest of `/v1/*` rejects it. Query strings can leak into proxy logs, so prefer the header.

### Write a minimal client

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

Keys land in `/root/.ssh/authorized_keys` (mode `0600`). Create-time keys are injected once the sandbox reaches `running` — the injector waits up to 30 s. On a slower boot, re-send them with the ssh-keys endpoint.

`POST /:id/ssh-keys` replaces `authorized_keys` wholesale — send the complete key set on every call. To rotate a key out, call again without it. Requires a `running` sandbox.

Publishing a template from a sandbox that had keys injected? Snapshot with `clear_ssh_keys: true` to wipe them first — see [snapshots](snapshots.md).

## Reach sshd

An sshd is not baked into guest builds — the default base template doesn't run one. Your [template](templates.md) image must install and start `openssh-server`; its configuration is whatever the image ships.

Sandboxes sit behind a NAT-only bridge, and there is no public SSH gateway. [Preview URLs](networking.md) carry HTTP and WebSocket traffic only, so a plain `ssh` client cannot connect through them. Where SSH works today:

| From | How |
|---|---|
| The sandbox host itself (self-hosted / operator) | `ssh root@<internalIp>` (the `internalIp` field on the sandbox object) |
| Another sandbox on the same host | same-host traffic stays on the bridge — see [networking](networking.md) |

From anywhere else, use the terminal WebSocket above.

## Wire protocol

| | |
|---|---|
| Client → server | Raw keystrokes. Binary frames pass through; text frames are UTF-8-encoded. |
| Server → client | Raw PTY output — no JSON envelope. Feed it straight to an xterm. |
| Shell | First of `bash`, `sh` on `$PATH`, falling back to `/usr/bin/bash` → `/bin/bash` → `/usr/bin/sh` → `/bin/sh`. Started as a login shell with `TERM=xterm-256color`. |
| Size | 80×24 at open. There is no in-band resize message. |
| Buffering | Keystrokes sent before the guest link is up are buffered and flushed — nothing drops mid-handshake. |
| Activity | Keystrokes and streaming output both count as [auto-stop](sandboxes.md) activity. An open, idle terminal does not keep the sandbox alive on its own. |
| Lifetime | Closing the socket kills the shell; the shell exiting closes the socket. |

Close codes:

| Code | Meaning |
|---|---|
| `1000` | shell exited |
| `1008` | sandbox belongs to another org |
| `1011` | unknown sandbox, no live host / not running, or upstream error — the reason string says which |
| `1012` | control plane restarting (deploy) — reconnect immediately |

## See also

- **[Exec](exec.md)** — programmatic command execution
- **[Filesystem](filesystem.md)** — file transfer without scp
- **[Networking](networking.md)** — expose ports, preview URLs, egress policy
- [API reference](/docs/api)

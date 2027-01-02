---
title: E2B SDK compatibility
sidebarTitle: Keep the E2B SDK
description: Run the E2B SDK against Platinum by setting two environment variables. Your E2B code stays the same.
---

The E2B compatibility layer lets the E2B SDK talk to Platinum. Set a Platinum API key and Platinum's E2B domain. The `e2b` package for TypeScript or Python then creates Platinum sandboxes. Your E2B code needs no changes.

The layer uses an ordinary Platinum [API key](../api-keys.md). The native `/v1/*` API stays unchanged. [E2B compatible sandbox](/blog/e2b-compatible-sandbox) compares prices, templates and pause behavior before you switch.

## Setup

Set two environment variables:

```sh
export E2B_API_KEY=pt_live_...
export E2B_DOMAIN=e2b.sbx.platinum.dev
```

Then use the E2B SDK as before:

```ts
import { Sandbox } from 'e2b';

const sbx = await Sandbox.create();
console.log((await sbx.commands.run('echo hello')).stdout);
await sbx.files.write('/tmp/value.txt', 'value');
console.log(await sbx.files.read('/tmp/value.txt'));
await sbx.kill();
```

```python
from e2b import Sandbox

sbx = Sandbox.create()
print(sbx.commands.run("echo hello").stdout)
sbx.files.write("/tmp/value.txt", "value")
print(sbx.files.read("/tmp/value.txt"))
sbx.kill()
```

The template argument names a Platinum [template](../templates.md). No template, or E2B's `base`, starts `pt-base`. Any other name is used as a Platinum template name.

## Compatibility matrix

### Sandbox lifecycle

| Capability | Status | Notes |
|---|---|---|
| Create, list, get info, connect, kill | Supported | |
| Pause and resume | Supported | A pause is a Platinum [stop](../sandboxes-lifecycle.md#stop-a-sandbox), which can keep memory and running processes |
| Set timeout | Partial | Maps to Platinum's idle-stop minutes |
| Internet access and network rules | Supported | Maps to Platinum's [egress policy](../networking.md). Header transforms apply to HTTP/1.1; a request whose Host disagrees with its TLS SNI is refused |
| Templates (build) | Unsupported | Build templates with Platinum's native API and CLI |
| Snapshots | Unsupported | Templates cover the same ground |
| Volumes | Unsupported | Use Platinum [volumes](../volumes.md) through the native API |

### Commands

| Capability | Status | Notes |
|---|---|---|
| Run in the foreground | Partial | Output streams as the command writes it |
| Run in the background, list, kill | Supported | |
| Reconnect to a running command | Partial | Replays from the start of what the sandbox still buffers (256 KiB per stream), not from where the caller left off |
| Send stdin | Partial | A command that reads stdin blocks until you close stdin; the vendor sends EOF by default |
| PTY | Supported | Start, resize, keystrokes, signals and reattach |

### Files

| Capability | Status | Notes |
|---|---|---|
| Read, write, list, stat, exists, make dir, remove, rename | Supported | |
| Watch a directory | Unsupported | No streaming channel for watch events |

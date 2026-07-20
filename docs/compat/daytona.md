---
title: Daytona SDK compatibility
icon: Plug
---

Point the Daytona SDK at Platinum — a Platinum API key and Platinum's Daytona endpoint, no code changes. The compatibility layer uses an ordinary Platinum API key and leaves the native `/v1/*` API unchanged.

```sh
export DAYTONA_API_KEY=pt_live_...
export DAYTONA_API_URL=https://api.platinum.dev/api/daytona
```

```ts
import { Daytona } from '@daytona/sdk';

const client = new Daytona();
const sandbox = await client.create({ snapshot: 'pt-base' });
const result = await sandbox.process.executeCommand('echo hello');
await sandbox.fs.uploadFile(Buffer.from('value'), '/tmp/value.txt');
console.log(result.result, String(await sandbox.fs.downloadFile('/tmp/value.txt')));
await client.delete(sandbox);
```

## Compatibility matrix

Validated against the compatibility endpoint's control-plane and toolbox handlers. Unsupported operations return an explicit typed error (`statusCode` · `message` · `code`, HTTP `501`) rather than a misleading success.

| Capability | Status | Notes |
|---|---|---|
| Create, get, list, delete | Supported | List returns `{ items, nextCursor, total }` |
| Start / stop / pause / resume | Supported | |
| Resize (CPU / memory / disk) | Supported | |
| Auto-stop timer | Supported | Minute granularity |
| Auto-archive / auto-delete timers | Supported | Rounded up to Platinum's day granularity |
| List filters and sort | Supported | id, name, labels, state, snapshot, region, CPU/memory/disk ranges, created-at range |
| Environment variables and metadata | Supported | |
| Template (snapshot) selection | Supported | e.g. `pt-base` |
| Preview URL | Supported | Returns `url` + `token` |
| Foreground command execution | Supported | Output buffered (returned on completion), not streamed live |
| Code execution | Supported | Text output only — chart artifacts are empty; `argv` and env overrides are rejected |
| Files: list, read, write, stat, mkdir, delete, find | Supported | Bulk upload/download included (≤ 64 paths, ≤ 128 MiB per batch) |
| Rename / move files | Unsupported | |
| Background / reconnectable sessions, PTY | Unsupported | |
| Git, LSP, GUI (computer-use) automation | Unsupported | |
| Snapshot management, volumes, image builds | Unsupported | Rejected at create |
| Object storage | Unsupported | |

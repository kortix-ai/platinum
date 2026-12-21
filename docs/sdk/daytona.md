---
title: Daytona SDK compatibility
sidebarTitle: From Daytona
description: Run the Daytona SDK against Platinum with no code changes.
---

The Daytona compatibility layer lets the Daytona SDK talk to Platinum. Point the SDK at a Platinum API key and Platinum's Daytona endpoint. Your Daytona code needs no changes.

The layer uses an ordinary Platinum [API key](../api-keys.md). The native `/v1/*` API stays unchanged.

## Setup

Set two environment variables:

```sh
export DAYTONA_API_KEY=pt_live_...
export DAYTONA_API_URL=https://api.platinum.dev/api/daytona
```

Use the 0.x SDK: `npm install @daytona/sdk@0` (tested with 0.199.0 and 0.240.0). Do not use SDK 2.x (released 2026-11-13): it works only with Daytona Cloud. It refuses a custom `apiUrl`, and with the environment variables above it ignores `DAYTONA_API_URL` and sends `DAYTONA_API_KEY`, your Platinum key, to `app.daytona.io` (checked with 2.12.0).

Then use the Daytona SDK as before. Daytona's `snapshot` parameter selects a Platinum [template](../templates.md).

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

The matrix covers the layer's control-plane and toolbox handlers. An unsupported operation returns HTTP `501` with `statusCode`, `message` and `code`. It never returns a false success. Services the layer does not host, such as the snapshot registry, a volume API and object storage, answer `404`.

### Sandbox lifecycle

| Capability | Status | Notes |
|---|---|---|
| Create, get, list, delete | Supported | List returns `{ items, nextCursor, total }` |
| Start / stop / pause / archive | Supported | |
| Fork | Supported | Disk only: the fork cold-boots, so files survive and processes do not ([details](../snapshots.md#pick-an-operation)) |
| Resize (CPU / memory / disk) | Supported | |
| Auto-stop timer | Supported | Minute granularity |
| Auto-archive / auto-delete timers | Supported | Rounded up to Platinum's day granularity |
| List filters and sort | Supported | id, name, labels, state, snapshot, region, CPU/memory/disk ranges, created-at range |
| Environment variables and labels | Supported | Labels are set at create and returned verbatim |
| Template selection (Daytona `snapshot`) | Supported | e.g. `pt-base` |
| Preview URL | Supported | Returns `url` + `token` |
| Network settings (read and update) | Supported | Maps to Platinum's [egress policy](../networking.md), including `networkBlockAll` at create |
| Sandbox metrics | Supported | CPU, memory and disk telemetry for one sandbox |
| Set labels after create (`PUT /labels`) | Unsupported | Returns `501` |
| Inline image build (`buildInfo`) | Unsupported | Rejected at create with `501`. Name a template through `snapshot` |
| Volumes | Unsupported | `volumes` at create returns `501`. Use Platinum [volumes](../volumes.md) through the native API |
| Snapshot registry | Unsupported | `snapshot` on create names a template instead |

### Run code and commands

| Capability | Status | Notes |
|---|---|---|
| Foreground command execution | Supported | `result` is stdout and stderr joined, returned on completion, not streamed |
| Code execution | Supported | `argv` and `envs` are honoured |
| Chart artifacts | Always empty | The call succeeds, and `artifacts.charts` is `[]` |
| Sessions | Partial | One shell per session, so `cd` and `export` persist between commands. `getSessionCommandLogs` returns the command's output. `sendSessionCommandInput` returns `501` |
| PTY | Unsupported | See below |

> **PTY is not available through this compatibility layer.** Use
> Platinum [managed processes](../processes.md) directly for interactive work.

### Files

| Capability | Status | Notes |
|---|---|---|
| List, read, write, stat, mkdir, delete | Supported | `info` returns `owner` and `group` as empty strings: the guest reports no uid/gid, and `""` means unknown rather than asserting `root` |
| Upload | Supported | Both the original and the `upload-v2` multipart shapes |
| Bulk upload / bulk download | Supported | A bulk download takes up to 64 paths and 128 MiB |
| Move / rename | Supported | |
| Permissions | Supported | |
| Find | Supported | Searches file **contents** and returns matches with line numbers |
| Search | Supported | Searches file **names** by glob and returns `{ files: [] }` |
| Replace | Supported | The pattern is a **regular expression**, not a literal, matching the vendor contract. A path that does not exist is reported as a per-file failure |
| Git, LSP, GUI automation | Unsupported | No platform capability at any layer |

> **`find` and `search` are not interchangeable.** `find` greps contents; `search` globs filenames. Calling the wrong one returns an empty result rather than an error.

### Sandbox info

| Capability | Status | Notes |
|---|---|---|
| User home directory, working directory | Supported | |
| Toolbox version | Supported | |
| System metrics | Supported | Guest CPU, memory and disk |
| List ports, port-in-use check | Supported | Reports listeners inside the guest |

### Secrets

The layer does not map Daytona secrets. Platinum org secrets never reach the guest as their value: the host egress proxy writes them into allowed request headers. Attach them through the native API. See [Secrets](../secrets.md).

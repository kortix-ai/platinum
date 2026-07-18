---
title: SDK compatibility matrix
icon: Table
---

Both compatibility SDKs use an ordinary Platinum API key and leave the native `/v1/*` API unchanged. Unsupported calls return a stable typed error rather than a misleading success.

| Capability | E2B | Daytona |
|---|---|---|
| Create, get, list, delete | Supported | Supported |
| Pause/stop and resume/start | Supported | Supported |
| Timeout and lifecycle timers | Partial — timeout becomes idle-stop | Supported; day-granularity caveat |
| Environment variables and metadata | Supported | Supported |
| Template selection | Supported | Supported |
| Cursor pagination | `x-next-token` | `{ items, nextCursor }` |
| Foreground shell commands | Supported; buffered output | Supported |
| Text code execution | Not exposed by the SDK | Supported |
| Read, write, list, stat, mkdir, delete, find | Supported except find | Supported |
| Rename files | Supported | Unsupported |
| Preview URL | Supported | Supported |
| Background sessions and PTY | Unsupported | Unsupported |
| Template builds, snapshots, volumes | Unsupported | Unsupported |

See [E2B](e2b.md) and [Daytona](daytona.md) for setup and examples.

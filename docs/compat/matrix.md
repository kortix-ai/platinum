---
title: SDK compatibility matrix
icon: table
---

# SDK compatibility matrix

Both compatibility APIs are disabled by default and use ordinary Platinum API
keys. Existing `/v1/*` behavior is unchanged.

| Capability | E2B surface | Daytona surface |
|---|---|---|
| Create, get, list, delete | Supported | Supported |
| Pause/stop and resume/start | Supported | Supported |
| Timeout and lifecycle timers | Partial: timeout becomes idle-stop | Supported; day-granularity caveat |
| Environment variables and metadata | Supported | Supported |
| Template selection | Supported | Supported |
| Cursor pagination | `x-next-token` | `{ items, nextCursor }` |
| Foreground shell commands | Supported; buffered output | Supported |
| Text code execution | Not exposed by the base SDK | Supported |
| Read, write, list, stat, mkdir, delete, find | Supported except find | Supported |
| Rename files | Supported | Unsupported |
| Preview URL | Derived host | Supported |
| Background sessions and PTY | Unsupported | Unsupported |
| Template builds, snapshots, volumes | Unsupported | Unsupported |

Unsupported calls return a stable typed error rather than a misleading success.
The machine-readable source is `packages/compat-matrix.json`; the live
conformance drivers are under `verify/compat`.

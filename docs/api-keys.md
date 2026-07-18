---
icon: KeyRound
title: API keys & auth
description: Bearer API keys — minting, scopes, expiry, and revocation for every /v1 call.
---

API keys authenticate every `/v1` call. Each key is scoped to your org and sees only that org's resources.

## Authenticate

Send your key as a bearer token on every request.

| Credential | Form | Used by |
|---|---|---|
| API key | `Authorization: Bearer pt_live_…` | SDKs, CLI, CI, curl |
| Session cookie | `client.session_token`, set at dashboard sign-in | the dashboard |

Check what a credential resolves to:

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const me = await client.me();
```

```python
from platinum import Platinum

client = Platinum()
me = client.me()
```

```bash
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/me
```

`GET /v1/me` needs a full-access (`*`) key or a session. A scoped key uses `GET /v1/auth/me` instead.

## Create a key

Mint from the dashboard → [API keys](https://platinum.dev/dashboard#apikeys), the CLI, or `POST /v1/auth/api-keys`. The SDKs don't manage keys.

```bash
pt key create --name ci-bot --scope "sandboxes:*" --expires-in 90
```

The same mint over raw HTTP:

```bash
curl -X POST $PT_API_URL/v1/auth/api-keys \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "ci-bot", "scopes": ["sandboxes:*"], "expires_at": "2026-10-15T00:00:00Z" }'
```

| Field | Rules |
|---|---|
| `name` | required, 1–120 chars |
| `scopes` | optional `string[]`, defaults to `["*"]` |
| `expires_at` | optional ISO 8601, must be in the future; omit for a key that never expires |

**The token is shown once, at mint.** It never appears again — not in the dashboard, not in the key list. Store it immediately.

For local dev, `pt login` mints a key and stores it in your OS keychain. In CI, set `PLATINUM_API_KEY` to override it.

## Scope a key

Scopes limit what a key can touch. Only user-minted keys carry them — dashboard sessions are unscoped. Four resources are scopeable, each matching its `/v1/<resource>` route group:

| Resource | Covers |
|---|---|
| `sandboxes` | Spin up and drive sandboxes — [sandboxes](sandboxes.md) |
| `templates` | Build and version images — [templates](templates.md) |
| `volumes` | Persistent disks to mount — [volumes](volumes.md) |
| `apps` | Long-running deployments |

| Scope token | Grants |
|---|---|
| `*` | Everything (the default) |
| `<resource>:read` | Read-only (`GET`/`HEAD`) |
| `<resource>:write` | Full access, implies read |

`<resource>` and `<resource>:*` are aliases for `:write`. Account-level routes — auth, billing, org, audit, key management — require `*` (the one exception is `GET /v1/auth/me`).

List the full scope model with `pt key scopes`.

## List, revoke, rotate

| Operation | Endpoint | CLI |
|---|---|---|
| List | `GET /v1/auth/api-keys` | `pt key list` |
| Revoke | `DELETE /v1/auth/api-keys/:id` | `pt key rm <id>` |

List rows carry `id`, `prefix`, `name`, `scopes`, `createdAt`, `lastUsedAt`, `expiresAt`, and `revokedAt` — never the token. The `prefix` is the leading part of the key, shown so you can tell keys apart.

There is no rotate endpoint: mint a new key, move traffic over, then revoke the old one. Revocation is immediate — the next request with a revoked key fails.

Keys belong to the org, so any member can list, mint, and revoke them. Every mint and revocation lands in the [audit log](audit.md) as `apikey.created` / `apikey.revoked`.

## Errors

A request outside a key's scopes fails:

```json
403 { "code": "insufficient_scope", "required": "sandboxes:write" }
```

| Status | When |
|---|---|
| `400` | `bad_scope` — unknown resource or malformed scope at mint |
| `401` | `unauthorized` — revoked or expired key |
| `403` | a scoped key on `GET /v1/me` (the SDKs' `me()` included) |
| `308` | `/v1/api-keys` redirects to `/v1/auth/api-keys` — use the canonical path |

Auth goes in the `Authorization` header, never a `?token=` query param. The sole exception is the [`/terminal` WebSocket](terminal.md), where browsers can't set headers.

Full request/response shapes: [API reference](/docs/api).

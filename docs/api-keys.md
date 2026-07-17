---
icon: KeyRound
title: API keys & auth
description: Bearer API keys — minting, scopes, expiry, and revocation for every /v1 call.
---

API keys authenticate every `/v1` call, scoped to your org — a credential sees only its own org's resources.

## Authenticate

| Credential | Form | Used by |
|---|---|---|
| API key | `Authorization: Bearer pt_live_…` | SDKs, CLI, CI, curl |
| Session cookie | `client.session_token`, set on dashboard sign-in | the dashboard |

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

`GET /v1/me` needs a full-access (`*`) key or a session — a scoped key identifies itself with `GET /v1/auth/me` instead.

## Create a key

Dashboard → [API keys](https://platinum.dev/dashboard#apikeys), the CLI, or `POST /v1/auth/api-keys`. The SDKs don't manage keys.

| Field | Rules |
|---|---|
| `name` | required, 1–120 chars |
| `scopes` | optional `string[]`, defaults to `["*"]` |
| `expires_at` | optional ISO 8601, must be in the future; omit for a key that never expires |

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

The `token` is returned exactly once, at mint — never again, not in the dashboard, not in the key list. Store it immediately.

For local dev, `pt login` opens the dashboard's `/cli-auth` page and stores the minted key in your OS keychain (or a `0600` credentials file). In CI, the `PLATINUM_API_KEY` env var overrides it.

## Scope a key

Only user-minted keys carry scopes — dashboard sessions are unscoped. Four resources are scopeable, each matching its `/v1/<resource>` route group:

| Resource | Covers |
|---|---|
| `sandboxes` | Spin up and drive microVMs — [sandboxes](sandboxes.md) |
| `templates` | Build and version images — [templates](templates.md) |
| `volumes` | Persistent disks to mount — [volumes](volumes.md) |
| `apps` | Long-running deployments |

| Scope token | Grants |
|---|---|
| `*` | Everything (the default) |
| `<resource>:read` | `GET`/`HEAD` on that resource |
| `<resource>:write` | All methods on that resource (implies read) |
| `<resource>` or `<resource>:*` | Same as `:write` |

Account-level routes — auth, billing, org, audit, key management — require `*`. The one exception: `GET /v1/auth/me`.

Discover the scope model with `pt key scopes` or `GET /v1/auth/scopes` → `{ resources, presets }`.

## List, revoke, rotate

| Operation | Endpoint | CLI |
|---|---|---|
| List | `GET /v1/auth/api-keys` | `pt key list` |
| Create | `POST /v1/auth/api-keys` | `pt key create` |
| Revoke | `DELETE /v1/auth/api-keys/:id` | `pt key rm <id>` |

List rows carry `id`, `prefix`, `name`, `scopes`, `createdAt`, `lastUsedAt`, `expiresAt`, and `revokedAt` — never the token. There is no rotate endpoint: mint a new key, move traffic, revoke the old one.

Revocation is immediate — the next request with a revoked key fails. Keys belong to the org — any member can list, mint, and revoke them with a session or full-access key. Every mint and revocation lands in the [audit log](audit.md) as `apikey.created` / `apikey.revoked`.

## Handle limits and errors

| | |
|---|---|
| Coverage | every `/v1/*` call except the sign-in/sign-up endpoints |
| Auth model | bearer keys, not JWTs |
| Precedence | Bearer header wins when both credentials are present |
| Query auth | `?token=` not accepted — sole exception: the [`/terminal` WebSocket upgrade](terminal.md), where browsers can't set headers |
| Token format | `pt_live_<13-char>_<52-char>` — the first 21 chars are the **prefix** shown in key lists |
| Storage | only a SHA-256 hash is stored; plaintext is never persisted |
| Revocation | keys are re-checked against the database every request; sessions are cached ~30 s, so a revoked one can linger |

A request outside a key's scopes fails:

```json
403 { "code": "insufficient_scope", "required": "sandboxes:write" }
```

| Status | When |
|---|---|
| `400` | `{ "code": "bad_scope" }` — unknown resource or malformed scope token at mint |
| `401` | `{ "error": "unauthorized" }` — revoked or expired key |
| `403` | `{ "code": "scope_forbidden" }` — minting `host` / `host:*` (operator-only) |
| `403` | a scoped key on `GET /v1/me`, the SDKs' `me()` included |
| `308` | legacy `/v1/api-keys` redirects to `/v1/auth/api-keys` — use the canonical path |

Full request/response shapes: [API reference](/docs/api).

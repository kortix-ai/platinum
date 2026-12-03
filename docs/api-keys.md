---
icon: KeyRound
title: API keys & auth
description: "Mint, scope, list, and revoke the bearer API keys that authenticate every API call."
---

An API key is a bearer token that authenticates calls to the Platinum API. Each key belongs to one organization, and its scopes decide which resources it can reach.

Manage keys in the **API Keys** tab of the [dashboard](https://www.platinum.dev/dashboard#apikeys). Send a key in the `Authorization: Bearer pt_live_…` header on every request.

## Quickstart

Mint a read-only key, use it, then revoke it. The SDKs have no typed key methods, so the example uses `client.request()`.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const key = await client.request<{ id: string; token: string }>("POST", "/v1/auth/api-keys", {
  name: "quickstart-reader",
  scopes: ["sandboxes:read"],
});
// { id: "key_01M8…", prefix: "pt_live_gk8p…", token: "pt_live_…", scopes: ["sandboxes:read"], expiresAt: null }

const reader = new Platinum({ url: process.env.PT_API_URL, token: key.token });
await reader.sandboxes.list();                                   // allowed
await client.request("DELETE", `/v1/auth/api-keys/${key.id}`);   // { ok: true }
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
key = client.request("POST", "/v1/auth/api-keys", json={
    "name": "quickstart-reader",
    "scopes": ["sandboxes:read"],
})
# {"id": "key_01M8…", "prefix": "pt_live_…", "token": "pt_live_…", "scopes": ["sandboxes:read"], "expiresAt": None}

reader = Platinum(token=key["token"], api_url=os.environ["PT_API_URL"])
reader.sandboxes.list()                                        # allowed
client.request("DELETE", f"/v1/auth/api-keys/{key['id']}")    # {"ok": True}
```

The new key can read sandboxes and nothing else. After the revoke, the same token gets `401 unauthorized`.

## Choose the access a key gets

A key gets `["*"]` (full access) when you name no scopes. Name scopes to give it less.

| Scope | Grants |
|---|---|
| `*` | Every route, including account routes: billing, audit, webhooks, organization, and key management |
| `<resource>:read` | `GET` and `HEAD` on `/v1/<resource>` |
| `<resource>:write` | Every method on `/v1/<resource>`. It includes read. |
| `<resource>` or `<resource>:*` | Every action the resource has |
| `secrets:use` | Attach a secret to a sandbox. Only `secrets` has this action. |
| `sandbox:<id>` | One sandbox and its direct children. See [Scope a key to one sandbox](#scope-a-key-to-one-sandbox). |

These resources take scopes:

| Resource | Covers | Actions |
|---|---|---|
| `sandboxes` | [Sandboxes](sandboxes.md) | `read`, `write` |
| `templates` | [Templates](templates.md) | `read`, `write` |
| `volumes` | [Volumes](volumes.md) | `read`, `write` |
| `inference` | [Inference](inference.md) | `read`, `write` |
| `browsers` | [Browsers](browsers.md) | `read`, `write` |
| `secrets` | [Secrets](secrets.md) | `read`, `write`, `use` |
| `caches` | Saved directories that a sandbox starts from | `read`, `write` |
| `apps` | Long-running deployments | `read`, `write` |

Three account reads are open to narrower keys:

- Any key can call `GET /v1/auth/me`. `GET /v1/me` needs `*`.
- A key with read on `sandboxes`, `templates`, `apps`, or `browsers` can call `GET /v1/regions`.
- A key with read on `sandboxes` can call `GET /v1/runtimes`, `GET /v1/capacity`, and `GET /v1/gpu/capacity`.

`secrets:write` does not include `secrets:use`. The dashboard presets never include a `secrets` scope. Build one under **Custom**. See [Secrets: rules and limits](secrets-reference.md#check-scopes-and-roles).

Print the scope model the server enforces with `pt key scopes` or `GET /v1/auth/scopes`.

## Create a key

Create a key by its name and its scopes. The response holds the token once: no later call returns it.

In the dashboard:

1. Open **API Keys**.
2. Click **New API key**.
3. Enter a **Name**, then pick an access level or **Custom**.
4. Click **Create key**, then copy the token.

```ts
const key = await client.request("POST", "/v1/auth/api-keys", {
  name: "ci-bot",
  scopes: ["sandboxes:*"],
  expires_at: "2027-06-30T00:00:00Z",
});
```
```python
key = client.request("POST", "/v1/auth/api-keys", json={
    "name": "ci-bot",
    "scopes": ["sandboxes:*"],
    "expires_at": "2027-06-30T00:00:00Z",
})
```
```bash
pt key create --name ci-bot --scope "sandboxes:*" --expires-in 90
```
```curl
curl -X POST "$PT_API_URL/v1/auth/api-keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "ci-bot", "scopes": ["sandboxes:*"], "expires_at": "2027-06-30T00:00:00Z"}'
```

| Field | Rule |
|---|---|
| `name` | Required, 1 to 120 characters |
| `scopes` | Optional. Default `["*"]`. At most 64 after duplicates are removed. |
| `expires_at` | Optional ISO 8601 time in the future. Leave it out for a key that never expires. |

`pt login` stores a key in `~/.config/platinum/credentials`, a file only you can read (mode 0600). A `PLATINUM_API_KEY` environment variable overrides the stored key, which suits CI.

## Scope a key to one sandbox

Confine a key to one sandbox with the `sandbox:<id>` scope. Use it to give an agent inside a sandbox a key that cannot reach your other sandboxes.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base" });
// no typed method in the published SDK; client.request() sends POST /v1/sandboxes/:id/keys
const key = await client.request<{ token: string }>("POST", `/v1/sandboxes/${sbx.id}/keys`, { name: "agent" });
await sbx.setEnv({ PT_TOKEN: key.token });   // scope sandbox:<sbx.id>, expires in 24 h
```
```python
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)
# no typed method in the published SDK; client.request() sends POST /v1/sandboxes/:id/keys
key = client.request("POST", f"/v1/sandboxes/{sbx.id}/keys", json={"name": "agent"})
sbx.set_env({"PT_TOKEN": key["token"]})   # scope sandbox:<sbx.id>, expires in 24 h
```
```bash
pt key create --name agent --scope "sandbox:$SBX"
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "agent"}'
```

`pt key create` mints a full key with that scope: it has no 24-hour default expiry and counts toward the organization's key limit.

| Request with the key | Result |
|---|---|
| Any call on the scoped sandbox or a direct child | Allowed |
| Create a sandbox | Allowed. The new sandbox is a child of the scoped sandbox. |
| List sandboxes | Returns the scoped sandbox and its children only |
| A call on any other sandbox | `403 sandbox_out_of_scope` |
| Templates, volumes, secrets, and other resources | `403 insufficient_scope`. Add those scopes separately. |

The scope covers one level. A grandchild is out of scope: its own parent's key reaches it. `sandbox:*` is refused at mint. For every sandbox in the organization, use the `sandboxes` scope.

## Hand a child sandbox its own key

Mint a key for a child by calling `POST /v1/sandboxes/:id/keys` with the parent's own key. A key confined to a sandbox mints keys only for that sandbox's direct children.

```ts
// Inside the parent sandbox, with its own sandbox key as PT_TOKEN:
const child = await client.sandboxes.create({ template: "pt-base" });
const key = await client.request<{ token: string }>("POST", `/v1/sandboxes/${child.id}/keys`, { name: "worker-1" });
await child.setEnv({ PT_TOKEN: key.token });
```
```python
child = client.sandboxes.create(template="pt-base", wait_for_running=True)
key = client.request("POST", f"/v1/sandboxes/{child.id}/keys", json={"name": "worker-1"})
child.set_env({"PT_TOKEN": key["token"]})
```
```bash
# no dedicated command; pt api sends the raw request
pt api POST "/v1/sandboxes/$CHILD/keys" -d '{"name": "worker-1"}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$CHILD/keys" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "worker-1"}'
```

| Rule | Value |
|---|---|
| Expiry | 24 hours by default, at most 30 days, and never later than the key that mints it |
| Narrower only | A confined key that mints for its own sandbox gets `403 key_not_narrower` |
| Depth | At most 15 levels below a root sandbox, else `409 delegation_too_deep` |
| Per sandbox | At most 5 live keys, else `409 sandbox_key_limit` |
| Per organization | At most 1,000 live sandbox keys, else `409 delegated_key_limit`. They do not count toward the 200 below. |
| Revocation | Revoking a key revokes every key minted from it |

List a sandbox's live keys with `GET /v1/sandboxes/:id/keys`. Revoke one, and every key minted from it, with `DELETE /v1/sandboxes/:id/keys/:keyId`.

A [`max_cost_usd`](billing.md#cap-one-sandbox) on any ancestor also covers the sandboxes these keys create.

## List keys

List keys to see their names, scopes, and last use. A row never holds the token. Use `prefix` to tell keys apart.

```ts
const keys = await client.request("GET", "/v1/auth/api-keys");
// [{ id, prefix, name, scopes, createdAt, lastUsedAt, revokedAt, expiresAt }]
```
```python
keys = client.request("GET", "/v1/auth/api-keys")
```
```bash
pt key list
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/auth/api-keys"
```

Owners and admins see every key in the organization. A member sees only the keys they minted.

## Revoke a key

Revoke a key by its id. The next request with that key gets `401 unauthorized`.

```ts
await client.request("DELETE", `/v1/auth/api-keys/${keyId}`);   // { ok: true }
```
```python
client.request("DELETE", f"/v1/auth/api-keys/{key_id}")        # {"ok": True}
```
```bash
pt key rm "$KEY_ID"
```
```curl
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/auth/api-keys/$KEY_ID"
```

A member can revoke only their own keys. To rotate a key, mint a new key, move traffic to it, then revoke the old one. Every mint and revoke lands in the [audit log](audit.md) as `apikey.created` or `apikey.revoked`.

## When a call fails

### When a key lacks a scope

A call outside the key's scopes answers `403 insufficient_scope`. The body names the scope it needed in `required`.

```ts
import { PlatinumError } from "@platinum-dev/sdk";

try {
  await reader.request("POST", "/v1/sandboxes", { template: "pt-base" });
} catch (e) {
  if (e instanceof PlatinumError && e.code === "insufficient_scope") {
    // "this API key is not authorized for sandboxes:write — its scopes are [sandboxes:read]"
  }
}
```
```python
from platinum import PlatinumError

try:
    reader.request("POST", "/v1/sandboxes", json={"template": "pt-base"})
except PlatinumError as e:
    if e.code == "insufficient_scope":
        ...  # "this API key is not authorized for sandboxes:write — its scopes are [sandboxes:read]"
```

An account route, such as `/v1/billing/limits`, needs `*`. A scoped key gets the same `403 insufficient_scope` there.

### When a mint is refused

| Status | `code` | Cause |
|---|---|---|
| `400` | `bad_scope` | An unknown resource, an action the resource does not have (`sandboxes:use`), or too many scopes |
| `400` | `bad_request` | `expires_at` is not in the future |
| `403` | `oauth_forbidden` | The call came with an OAuth app's token. Mint with an API key or a dashboard session. |
| `404` | `api_key_not_found` | The id to revoke is unknown, or it belongs to another member |
| `409` | `api_key_limit` | The organization holds 200 live keys. Revoke one. |

## Limits

| Limit | Value |
|---|---|
| Live keys per organization | 200, not counting sandbox keys |
| Scopes per key | 64 |
| Characters per scope | 128 |
| Key name | 1 to 120 characters |
| Live keys per sandbox | 5 |
| Live sandbox keys per organization | 1,000 |
| Sandbox key expiry | 24 hours by default, 30 days at most |

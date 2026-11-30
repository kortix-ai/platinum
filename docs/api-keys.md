---
icon: KeyRound
title: API keys & auth
description: Create, scope and revoke the keys that authenticate every call.
---

An API key authenticates every call from the SDKs, the CLI, CI and curl. Each key belongs to one organization and sees only its resources.

## Authenticate

Send the key as a bearer token on every request:

```curl
curl "$PT_API_URL/v1/auth/me" -H "Authorization: Bearer $PT_TOKEN"
```

`GET /v1/auth/me` works with any key and tells you what it resolves to. From the CLI, run `pt whoami`.

For local work, `pt login` stores a key in `~/.config/platinum/credentials`, readable only by you. In CI, set `PLATINUM_API_KEY` instead.

## Create a key

```ts
const key = await client.request("POST", "/v1/auth/api-keys", {
  name: "ci-bot",
  scopes: ["sandboxes:*"],
  expires_at: "2027-06-30T00:00:00Z",
});
console.log(key.token); // pt_live_…
```
```python
key = client.request("POST", "/v1/auth/api-keys", json={
    "name": "ci-bot",
    "scopes": ["sandboxes:*"],
    "expires_at": "2027-06-30T00:00:00Z",
})
print(key["token"])  # pt_live_…
```
```bash
pt key create --name ci-bot --scope "sandboxes:*" --expires-in 90
```
```curl
curl -X POST "$PT_API_URL/v1/auth/api-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "ci-bot", "scopes": ["sandboxes:*"], "expires_at": "2027-06-30T00:00:00Z"}'
```

**The token is shown once.** Store it right away. The dashboard's [API keys](https://www.platinum.dev/dashboard#apikeys) page does the same.

| Field | Rules |
|---|---|
| `name` | Required, 1 to 120 characters. |
| `scopes` | Optional. Defaults to `["*"]`, full access. |
| `expires_at` | Optional ISO 8601 time in the future. Leave it out for a key that never expires. |

## Scope a key

Scopes limit what a key can touch. Each resource matches its `/v1/<resource>` routes.

| Scope | Grants |
|---|---|
| `*` | Everything (the default) |
| `<resource>:read` | `GET` and `HEAD` only |
| `<resource>:write` | Read and write |
| `<resource>` or `<resource>:*` | Every action on the resource |
| `secrets:use` | Attach a secret to a sandbox |

The resources are `sandboxes`, `templates`, `volumes`, `apps`, `inference`, `browsers`, `caches` and `secrets`. Run `pt key scopes` to list them.

Account routes (billing, org, audit, key management) need `*`. An action a resource doesn't have, such as `sandboxes:use`, is refused at create.

### The secrets scopes

`secrets:write` does not include `secrets:use`. They are separate on purpose.

| Scope | Lets you |
|---|---|
| `secrets:read` | List secrets and their metadata. Values are never returned. |
| `secrets:write` | Create, rotate and delete secrets. |
| `secrets:use` | Attach a secret to a sandbox, so the proxy sends it on that sandbox's requests. |

Changing a secret's allowed hosts or headers needs both: pointing a secret at a host you control reveals it. No dashboard preset includes a secrets scope (use **Custom**), and they can't be granted over OAuth.

### Service integrations

A key with no user behind it can't manage secrets by default, even with `*`. An operator has to approve that key's id on the control plane, and the key must hold both `secrets:write` and `secrets:use`.

## Scope a key to one sandbox

A sandbox key works on one sandbox and the sandboxes it creates, and nothing else. Give one to an agent running inside the sandbox.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base" });
const key = await sbx.createKey({ name: "agent" });
await sbx.setEnv({ PT_TOKEN: key.token });
```
```python
sbx = client.sandboxes.create(template="pt-base")
key = sbx.create_key(name="agent")
sbx.set_env({"PT_TOKEN": key["token"]})
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "agent"}'
```

- It drives its sandbox and direct children. Sandboxes it creates become children.
- Any other sandbox fails with `403 sandbox_out_of_scope`. Templates, volumes and secrets need their own scopes.
- It expires after 24 hours by default, and never after the key that made it.
- `listKeys()` / `list_keys()` and `revokeKey()` / `revoke_key()` manage a sandbox's keys.

An agent holding a sandbox key can run the same code on each child it creates, giving the child a key of its own. It can't mint another key for its own sandbox (`403 key_not_narrower`). Revoking a key revokes every key minted from it, and a [`max_cost_usd`](billing.md) on a parent counts the spend of every sandbox below it.

## List and revoke keys

```bash
pt key list
pt key rm key_123
```
```curl
curl "$PT_API_URL/v1/auth/api-keys" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/auth/api-keys/key_123" -H "Authorization: Bearer $PT_TOKEN"
```

The list shows each key's `prefix`, `name`, `scopes` and timestamps, never the token. Revoking takes effect on the next request. To rotate, create a new key, move traffic, then revoke the old one.

Owners and admins see and revoke every key in the org, members only their own. Every create and revoke lands in the [audit log](audit.md).

## Limits

| Limit | Value |
|---|---|
| Live keys per org | 200 by default (`409 api_key_limit`) |
| Scopes per key | 64 |
| Sandbox keys per sandbox | 5 (`409 sandbox_key_limit`) |
| Sandbox keys per org | 1,000 (`409 delegated_key_limit`). They don't count toward the 200. |
| Sandbox key depth | 15 levels below the root sandbox (`409 delegation_too_deep`) |
| Sandbox key lifetime | 30 days at most |

## See also

- **[Secrets](secrets.md)**: what the `secrets` scopes protect.
- **[Audit log](audit.md)**: every key created and revoked.
- **[API reference](/docs/api)**: full request and response shapes.

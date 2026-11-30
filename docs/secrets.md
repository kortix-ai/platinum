---
icon: LockKeyhole
title: Secrets
description: Let a sandbox use an API key it can never read.
---

A secret is an organization credential that a sandbox can spend but never holds. You store the value once, and the egress proxy adds it to outbound HTTPS requests for the exact hosts you allow.

Use one to give an agent an API key without putting the key where the agent can read it.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
await client.secrets.create({
  name: "openai",
  value: process.env.OPENAI_API_KEY!,   // the bare key, no "Bearer "
  allow: ["api.openai.com"],
  mode: "placeholder",
});

const sbx = await client.sandboxes.create(
  { template: "pt-base", secrets: [{ secret: "openai", env: "OPENAI_API_KEY" }] },
  { waitForRunning: true },
);
await sbx.exec('curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"');
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
client.secrets.create("openai", os.environ["OPENAI_API_KEY"],
                      allow=["api.openai.com"], mode="placeholder")

sbx = client.sandboxes.create(template="pt-base", wait_for_running=True,
                              secrets=[{"secret": "openai", "env": "OPENAI_API_KEY"}])
sbx.exec('curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"')
```
```bash
printf '%s' "$OPENAI_API_KEY" | pt secret create openai --allow api.openai.com --mode placeholder
pt sandbox create -t pt-base --secret openai=OPENAI_API_KEY
```

Inside the sandbox, `$OPENAI_API_KEY` is a placeholder (`pt_secret_…`). The proxy swaps it for the real key on the way to `api.openai.com`. The key itself never enters the sandbox, and no endpoint ever returns it.

## Know what a secret can carry

A secret is one static header value, sent over HTTPS on port 443 to exact hostnames.

- **Works:** an API key or bearer token in a request header, over HTTP/1.1 and TLS on port 443.
- **Doesn't work:** anything signed with the secret (AWS SigV4, HMAC, presigned URLs, JWTs), a secret in a body or URL, database connections, SSH, HTTP/2, gRPC, certificate pinning, other ports.
- **Plain HTTP** to an allowed host gets `426` and nothing is sent.

The platform sets `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE` and `CURL_CA_BUNDLE` so common clients trust the proxy. Don't set them yourself (`409 secret_tls_env_conflict`).

## Pick a mode

The mode is fixed when you create the secret.

| | **Header** (default) | **Placeholder** |
|---|---|---|
| What the sandbox sees | Nothing | A `pt_secret_…` placeholder in an env var |
| Client code | Sends any dummy key (`apiKey: "unused"`). The proxy overwrites the header. | Unchanged. It reads the env var as usual. |
| Store | The full header value: `Bearer sk-…` | The bare key: `sk-…` |
| `headers` | Required. Where the proxy writes the value. | Optional. Defaults to `authorization`, `x-api-key`. |

Pick **placeholder** for code you don't want to touch. Pick **header** when nothing in the sandbox should hold even a placeholder.

## Use placeholder mode

The proxy swaps the placeholder only in requests to an allowed host, over HTTPS, inside one of the secret's `headers`. It works anywhere in the header (`Bearer pt_secret_…`, `token pt_secret_…`) and inside `Authorization: Basic`, so `git clone https://x-access-token:$GITHUB_TOKEN@github.com/…` works.

- It is never swapped in a URL, query string or body, and is useless outside this sandbox.
- The env var defaults to the secret's name in upper snake case (`openai-key` → `OPENAI_KEY`). Reserved names like `PATH` or `PT_*` are refused.
- Attached at create, every process sees it. Attached later, only new commands do.
- A fork doesn't inherit secrets. Attach them again.

## Create a secret

```ts
await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY!}`,
  allow: ["api.example.com"],
  headers: ["authorization"],
});
```
```python
client.secrets.create("search-api", f"Bearer {os.environ['SEARCH_API_KEY']}",
                      allow=["api.example.com"], headers=["authorization"])
```
```bash
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
```
```curl
jq -n '{name: "search-api", value: ("Bearer " + env.SEARCH_API_KEY),
        allow: ["api.example.com"], headers: ["authorization"]}' \
  | curl -X POST "$PT_API_URL/v1/secrets" -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" --data-binary @-
```

Keep the value out of command arguments: they land in shell history and `ps`. `pt secret create` reads it from stdin or a hidden prompt. The response is metadata, never the value.

| Field | Rules |
|---|---|
| `name` | Required. Lowercase, starts with a letter, up to 64 chars. Unique in the org. |
| `value` | Required. Up to 4096 bytes of printable ASCII. |
| `allow` | Required. 1 to 32 exact hostnames. |
| `headers` | 1 to 16 header names. Required in header mode. |
| `mode` | `header` (default) or `placeholder`. |
| `on_echo` | `block` (default) or `redact`. See [Choose the allowed hosts](#choose-the-allowed-hosts). |
| `description` | Up to 500 characters. |

## Attach a secret to a sandbox

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["search-api"] });
await sbx.exec("curl -sS https://api.example.com/v1/search?q=hi");   // the proxy adds the header
```
```python
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"])
sbx.exec("curl -sS https://api.example.com/v1/search?q=hi")   # the proxy adds the header
```
```bash
pt sandbox create -t pt-base --secret search-api
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "secrets": ["search-api"]}'
```

Each entry is a name, a `sec_…` id, or `{ secret, alias, header }`. A sandbox holds up to 16.

On a running sandbox, `set` replaces the list and `detach` drops one by alias. The change is live when the call returns.

```ts
await sbx.secrets.set(["search-api"]);
await sbx.secrets.detach("search-api");
```
```python
sbx.secrets.set(["search-api"])
sbx.secrets.detach("search-api")
```
```bash
pt api PUT /v1/sandboxes/$SBX/secrets -d '{"secrets": ["search-api"]}'
pt api DELETE /v1/sandboxes/$SBX/secrets/search-api
```
```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$SBX/secrets" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"secrets": ["search-api"]}'
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX/secrets/search-api" -H "Authorization: Bearer $PT_TOKEN"
```

## Check what a sandbox carries

```ts
const { state } = await sbx.secrets.list();
```
```python
state = sbx.secrets.list()["state"]
```
```bash
pt sandbox secrets $SBX
```

| State | Meaning |
|---|---|
| `armed` | Ready. Send requests. |
| `arming` | The sandbox is starting or the change is still landing. Retry. |
| `unavailable` | It can't arm: the secret is gone, its header is taken, or the sandbox is stopped. Fix the config. |

## Rotate, edit or delete

```ts
await client.secrets.rotate(id, `Bearer ${process.env.NEW_KEY!}`);
await client.secrets.update(id, { allow: ["api.example.com", "eu.api.example.com"] });
await client.secrets.delete(id);
```
```python
client.secrets.rotate(secret_id, f"Bearer {os.environ['NEW_KEY']}")
client.secrets.update(secret_id, allow=["api.example.com", "eu.api.example.com"])
client.secrets.delete(secret_id)
```
```bash
printf 'Bearer %s' "$NEW_KEY" | pt secret rotate search-api
pt secret update search-api --allow api.example.com,eu.api.example.com
pt secret rm search-api
```

- **Rotate** (`POST /v1/secrets/:id/versions`) stores a new value. Attached sandboxes pick it up with no restart, and a placeholder stays the same.
- **Update** (`PATCH /v1/secrets/:id`) changes `name`, `description`, `allow`, `headers` or `on_echo`. Each list replaces the old one. The mode can't change (`400 mode_immutable`).
- **Delete** (`DELETE /v1/secrets/:id`) detaches the secret everywhere and erases the value. It can't be undone.

## Choose the allowed hosts

The allowlist is the security boundary. A sandbox with the secret can spend it against every allowed host, as often as it likes.

- **Exact hostnames only.** Wildcards are refused.
- **Only hosts that consume the credential.** A host that echoes requests, or storage the sandbox can write and read back, gives the value away.
- **Editing `allow` equals reading the value.** Add a host you control and you can read it out. So it needs `secrets:use` on top of `secrets:write`.

`on_echo` catches a host that echoes the value by accident. With `block` (default) the response fails with `502` or is cut off. With `redact` it arrives with the value replaced by `[pt-secret-redacted]`. It's a tripwire, not a guarantee: any encoding gets past it.

A secret also opens its hosts through a restricted network policy. See [Networking](networking.md#combine-secrets-with-network-access).

## Who can do what

| Action | Scope | Role |
|---|---|---|
| List and read metadata | `secrets:read` | any member |
| Create, rename, rotate, delete | `secrets:write` | owner or admin |
| Edit `allow`, `headers`, `on_echo` | `secrets:write` + `secrets:use` | owner or admin |
| Attach or detach | `secrets:use` (+ `sandboxes:write` on sandbox routes) | owner or admin |
| Read what a sandbox carries | `sandboxes:read` | any member |

A missing role answers `403 owner_admin_only`, a missing scope `403 insufficient_scope`. Secrets can't be granted over OAuth. Service keys need an operator's approval: see [Service integrations](api-keys.md#service-integrations).

## Limits

| Limit | Value |
|---|---|
| Value | 4096 bytes, printable ASCII |
| Allowed hosts per secret | 32 |
| Headers per secret | 16 |
| Secrets per sandbox | 16 |
| Secrets per org | 1,000 by default |
| List page | 50 by default, up to 200 |

## Errors

| Status | `code` | Cause |
|---|---|---|
| `400` | `wildcard_allow_forbidden` | An `allow` entry starts with `*`. |
| `400` | `value_has_scheme` | A placeholder-mode value starts with a scheme. Store the bare key. |
| `409` | `name_conflict` | The name is taken in your org. |
| `409` | `env_name_conflict` | The sandbox already uses that alias or env var. |
| `409` | `env_owned_by_secret` | You tried to change an env var a placeholder secret owns. Detach it first. |
| `409` | `binding_limit` | The sandbox already holds 16 secrets. |
| `409` | `secret_limit` | The org is at its secret limit. |
| `503` | `policy_apply_failed` | The host couldn't apply the change. Nothing was attached. |

## See also

- **[Networking](networking.md)**: egress policy, and how secrets fit into it.
- **[API keys](api-keys.md#the-secrets-scopes)**: the `secrets` scopes.
- **[CLI](cli.md#manage-secrets)**: every `pt secret` command.
- **[TypeScript](sdk/typescript.md#spend-a-secret-without-holding-it)** and **[Python](sdk/python.md#spend-a-secret-without-holding-it)**: the `client.secrets` methods.

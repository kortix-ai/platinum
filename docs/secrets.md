---
icon: LockKeyhole
title: Secrets
description: "Let a sandbox spend an organization credential it never holds. The egress proxy writes it into request headers for exact hosts, or swaps it for a placeholder the sandbox reads from its env."
---

A secret is an organization credential that a sandbox can spend but never holds. You store the value once. The egress proxy puts it on outbound requests, for the exact hosts you allow, in one of two modes:

- **Header mode** (the default). The proxy writes the value into the request header you name. The sandbox holds nothing.
- **Placeholder mode**. The sandbox's env holds a placeholder, such as `OPENAI_API_KEY=pt_secret_…`. Unmodified clients read it and send it, and the proxy swaps it for the value on the way out. See [Use placeholder mode](#use-placeholder-mode).

## Know what a secret can carry

A secret carries one static header value, over HTTPS on port 443, to exact hostnames. Check your credential against this table before you design around secrets.

| Works | Does not work |
|---|---|
| An API key or bearer token sent in a request header, such as `authorization` or `x-api-key` | A value the client computes over the secret: AWS SigV4, HMAC body signing, S3 or GCS presigned URLs, GCP service-account JWTs |
| HTTP/1.1 over TLS on port 443 | An OAuth2 `client_secret` in a form body, database connections, SSH, mTLS |
| | QUIC, HTTP/3, HTTP/2, gRPC, ECH, certificate pinning, TLS on other ports |
| | Plain HTTP on port 80. The proxy answers `426` and sends nothing. |

The proxy sets a header on a request it did not build. It cannot sign that request, so no future option adds the right-hand column.

## Understand how a secret works

The control plane stores the value encrypted. No endpoint returns it, at any scope, including a platform admin's.

In header mode the sandbox receives nothing: no environment variable, no file, no placeholder. On each outbound HTTPS request to an allowed host, the egress proxy writes the value into the allowed header.

Store the finished header value, scheme prefix included, such as `Bearer sk-…`. The proxy writes it verbatim. It also overwrites any value the sandbox set in that header. A client library that refuses to start without a key accepts any placeholder, such as `new OpenAI({ apiKey: "unused" })`.

The platform sets `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE`, and `CURL_CA_BUNDLE` in the sandbox. Common TLS clients then trust the proxy. A sandbox that sets any of these itself cannot carry a secret.

> **Warning:** a binding grants the authority to make requests, not access to the value. An allowed host that echoes the value back discloses it. Read [Choose the allowed hosts](#choose-the-allowed-hosts) before you write the allowlist.

## Use placeholder mode

Placeholder mode exists for code you do not want to change. Most SDKs and CLIs read their key from an environment variable and put it in a header themselves. In placeholder mode that variable holds a placeholder, and the egress proxy replaces the placeholder with the value on requests to the allowed hosts.

```ts
const secret = await client.secrets.create({
  name: "openai",
  value: process.env.OPENAI_API_KEY!,        // the bare key, without "Bearer "
  allow: ["api.openai.com"],
  mode: "placeholder",
});
const sbx = await client.sandboxes.create({
  template: "pt-base",
  secrets: [{ secret: "openai", env: "OPENAI_API_KEY" }],
});
// Any client that reads the variable works unchanged; curl is the shortest.
await sbx.sh('curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"');
```

```python
client.secrets.create("openai", os.environ["OPENAI_API_KEY"],
                      allow=["api.openai.com"], mode="placeholder")
sbx = client.sandboxes.create(template="pt-base",
                              secrets=[{"secret": "openai", "env": "OPENAI_API_KEY"}])
```

```bash
printf '%s' "$OPENAI_API_KEY" | pt secret create openai --allow api.openai.com --mode placeholder
pt sandbox create -t pt-base --secret openai=OPENAI_API_KEY
```

Inside the sandbox, `echo $OPENAI_API_KEY` prints `pt_secret_` and 26 characters. The value never enters the sandbox.

### Know where the placeholder is replaced

The proxy replaces the placeholder only when all of these hold:

| Condition | Detail |
|---|---|
| The host is on the secret's `allow` list | Exact hostnames, the same rule as header mode. |
| The request is HTTPS on port 443 | The TLS server name must equal the `Host` header. A plain HTTP request to an allowed host is refused with `426`. |
| The placeholder is in one of the secret's `headers` | Placeholder mode defaults to `authorization` and `x-api-key`. List others at create, for example `headers: ["x-goog-api-key"]`. |
| It is the first copy of that placeholder in the request | A second copy is sent as written. |

Inside a header, the placeholder can sit anywhere: `Bearer pt_secret_…`, `token pt_secret_…`, or a bare `pt_secret_…`. The proxy also decodes `Authorization: Basic`, replaces the placeholder in the user or password, and re-encodes it. So `git clone https://x-access-token:$GITHUB_TOKEN@github.com/org/repo.git` works. In a Basic value the user can be at most 255 bytes, the proxy replaces one placeholder, and the stored value can be at most about 2800 bytes. The proxy also scrubs the encoded form it wrote, so `on_echo` applies when an allowed host echoes the Basic header back.

The proxy never replaces a placeholder in a URL, a query string, or a request body. Any placeholder it does not replace goes out unchanged. It is useless outside this sandbox: the proxy resolves it only for requests from the sandbox it was issued to.

Store the bare credential. The client writes the scheme, so a value that starts with `Bearer `, `Basic `, `token ` or `Bot ` is refused with `400 value_has_scheme`.

### Know what the sandbox sees

- **The variable name.** The binding's `alias` is the variable name, and `env` is the same field under that name. It defaults to the secret's name in upper snake case: `openai-key` becomes `OPENAI_KEY`. Names that the platform or the shell depends on, such as `PATH`, `HOME`, `PT_*`, `LD_*` and the TLS trust variables, are refused with `400 invalid_env_name`.
- **When the variable appears.** Attached at create, every process sees the variable, boot services included. Attached to a running sandbox, new commands, processes and terminals see it, and processes already running do not. That is the same rule as [`PATCH /v1/sandboxes/:id/env`](sandboxes.md).
- **Who owns the variable.** If the sandbox already sets a variable of that name, the attach is refused with `409 env_name_conflict`. While the binding is attached, `PATCH /v1/sandboxes/:id/env` refuses to change or remove the variable (`409 env_owned_by_secret`). Detaching the secret removes it.
- **Rotation.** Rotating the value keeps the placeholder. Nothing in the sandbox changes.
- **Forks and clones.** A fork does not inherit secret bindings, so its copy of the env drops the placeholder. A process the fork restored from its parent's memory still holds the parent's placeholder, which resolves nothing in the fork. Attach the secret to the fork, then restart that process.

The placeholder is in the sandbox's env, so it can end up in snapshots, logs and anything the sandbox writes. That is expected: it is not a credential anywhere else.

### Choose a mode

| | Header mode | Placeholder mode |
|---|---|---|
| Client code | The client must send some placeholder key, such as `apiKey: "unused"` | Unchanged: it reads the variable |
| Stored value | The full header value, such as `Bearer sk-…` | The bare credential, such as `sk-…` |
| Which requests carry it | Every request to an allowed host | Only requests whose headers contain the placeholder |
| `headers` | Required. The proxy picks the first free one | Optional. The client picks |
| Placeholder in the guest | Never | In the env |
| Host agent | `secretsV` 2 or later | `secretsV` 3 or later |

Every other rule applies to both modes: `allow`, `on_echo`, HTTPS only, the limits, scopes and roles. The mode is fixed at create. To switch modes, create a new secret, attach it, then delete the old one. A `mode` change on `PATCH` is refused with `400 mode_immutable`.

## Create a secret

Keep the value out of command arguments. Shell history, `ps`, and CI logs all record arguments.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const secret = await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY!}`,
  allow: ["api.example.com"],
  headers: ["authorization"],
});
```

```python
import os
from platinum import Platinum

client = Platinum()
secret = client.secrets.create(
    "search-api",
    f"Bearer {os.environ['SEARCH_API_KEY']}",
    allow=["api.example.com"],
    headers=["authorization"],
)
```

```bash
# the value comes from stdin or a hidden prompt; there is no --value flag
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
```

```curl
# jq reads the key from the environment, so it never appears in an argument
jq -n '{name: "search-api", value: ("Bearer " + env.SEARCH_API_KEY),
        allow: ["api.example.com"], headers: ["authorization"]}' \
  | curl -X POST $PT_API_URL/v1/secrets \
      -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @-
```

The response is `201` with the secret's metadata, never its value. The fields are `id` (`sec_…`), `name`, `description`, `current_gen`, `allow`, `headers`, `on_echo`, `created_at`, `created_by`, and `last_used_at`.

| Field | Rules |
|---|---|
| `name` | required, matches `^[a-z][a-z0-9_-]{0,63}$`, unique in the org (`409 name_conflict`) |
| `value` | required, at most 4096 bytes, printable ASCII, space, and tab only |
| `allow` | required, 1–32 exact hostnames, no wildcards |
| `headers` | 1–16 request header names, stored lowercase. Required in header mode. Placeholder mode defaults to `authorization` and `x-api-key`. |
| `description` | optional, at most 500 characters |
| `on_echo` | optional, `block` (the default) or `redact`. See [Choose the allowed hosts](#choose-the-allowed-hosts). |
| `mode` | optional, `header` (the default) or `placeholder`. Fixed at create. See [Use placeholder mode](#use-placeholder-mode). |

Org owners and admins manage secrets. A service key can manage them too, with an operator's approval: see [service integrations](api-keys.md#service-integrations). Other members can read metadata only.

## Attach a secret when you create a sandbox

Attach at create when you can. The egress the secret needs is in place before the sandbox boots.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["search-api"] });
await sbx.sh("curl -sS https://api.example.com/v1/search?q=platinum");   // the proxy adds the header
```

```python
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"])
sbx.sh("curl -sS https://api.example.com/v1/search?q=platinum")   # the proxy adds the header
```

```bash
pt sandbox create -t pt-base --secret search-api
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "secrets": ["search-api"]}'
```

Each entry is a secret name or `sec_…` id, or an object `{ "secret", "alias", "header" }`:

| Key | Meaning |
|---|---|
| `secret` | The secret's name or id. An unknown secret fails the create. |
| `alias` | The key this binding is addressed by. It defaults to the secret's name. It is not an environment variable. |
| `header` | Which of the secret's `headers` to write. It defaults to the first header no other binding uses on that host. |

A sandbox holds at most 16 bindings. Attaching at create needs `secrets:use` in addition to `sandboxes:write`, and an owner or admin role.

## Check what a sandbox carries

```ts
const state = await sbx.secrets.list();
console.log(state.state);   // "armed" | "arming" | "unavailable"
```

```python
state = sbx.secrets.list()
print(state["state"])   # "armed" | "arming" | "unavailable"
```

```bash
pt sandbox secrets $SBX
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/sandboxes/$SBX/secrets
```

The answer lists each binding with its `alias`, `hosts`, resolved `header`, and `state`. The top-level `state` is the worst of them. It never contains a value or a placeholder, so a key scoped to the sandbox can read it from inside.

| State | Meaning | What to do |
|---|---|---|
| `armed` | The host carries the credential for this sandbox. | Send requests. |
| `arming` | The sandbox is starting, or the host has not caught up with the last change. | Retry. Do not reconfigure. |
| `unavailable` | The credential cannot arm: the secret is gone, its header is taken, or the sandbox is stopped. | Change the configuration. Waiting does not help. |

## Change the secrets on a running sandbox

`set` makes the attached set exactly the list you send. Re-sending an unchanged list changes nothing. An empty list detaches every secret.

```ts
await sbx.secrets.set(["search-api"]);
await sbx.secrets.detach("search-api");   // drop one, by alias
```

```python
sbx.secrets.set(["search-api"])
sbx.secrets.detach("search-api")   # drop one, by alias
```

```bash
# no dedicated command; pt api sends the raw request
pt api PUT /v1/sandboxes/$SBX/secrets -d '{"secrets": ["search-api"]}'
pt api DELETE /v1/sandboxes/$SBX/secrets/search-api
```

```curl
curl -X PUT $PT_API_URL/v1/sandboxes/$SBX/secrets \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"secrets": ["search-api"]}'
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/sandboxes/$SBX/secrets/search-api
```

To bind one secret by a binding id instead, use `bind` and `unbind`:

```ts
const binding = await client.secrets.bind({ sandbox_id: sbx.id, secret: "search-api", alias: "search-api" });
await client.secrets.unbind(binding.id);
```

```python
binding = client.secrets.bind(sandbox_id=sbx.id, secret="search-api", alias="search-api")
client.secrets.unbind(binding["id"])
```

```bash
pt secret bind search-api --sandbox $SBX --alias search-api
pt secret unbind $BINDING_ID
```

```curl
curl -X POST $PT_API_URL/v1/secrets/bindings \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sandbox_id": "'"$SBX"'", "secret": "search-api", "alias": "search-api"}'
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/secrets/bindings/$BINDING_ID
```

On a running sandbox, the host applies the binding before the call returns. If the host refuses it, the call answers `503 policy_apply_failed` and attaches nothing. A sandbox that is still starting arms the binding when it reaches `running`.

Check `warning` on the result of `unbind` and `detach`. It means the binding is revoked, but the host refused the updated egress policy. Requests to that host then fail until you re-apply the policy or restart the sandbox.

## Rotate a secret

Rotation stores a new value and keeps every binding. Bound sandboxes pick up the new value without a restart.

```ts
await client.secrets.rotate(secret.id, `Bearer ${process.env.NEW_SEARCH_API_KEY!}`);
```

```python
client.secrets.rotate(secret["id"], f"Bearer {os.environ['NEW_SEARCH_API_KEY']}")
```

```bash
printf 'Bearer %s' "$NEW_SEARCH_API_KEY" | pt secret rotate search-api
```

```curl
jq -n '{value: ("Bearer " + env.NEW_SEARCH_API_KEY)}' \
  | curl -X POST $PT_API_URL/v1/secrets/$SECRET_ID/versions \
      -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @-
```

Each rotation increments `current_gen`.

## Change where a secret goes

`allow`, `headers`, and `on_echo` decide where the value goes. An edit to any of them needs `secrets:use` in addition to `secrets:write`. Each list you send replaces the stored list.

```ts
await client.secrets.update(secret.id, { allow: ["api.example.com", "eu.api.example.com"] });
```

```python
client.secrets.update(secret["id"], allow=["api.example.com", "eu.api.example.com"])
```

```bash
pt secret update search-api --allow api.example.com,eu.api.example.com
```

```curl
curl -X PATCH $PT_API_URL/v1/secrets/$SECRET_ID \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"allow": ["api.example.com", "eu.api.example.com"]}'
```

A routing change increments `current_gen` and keeps every binding. If a bound sandbox could not carry the new routing, the edit is refused with `409` and nothing changes. An edit to only `name` or `description` does not need `secrets:use`.

## Delete a secret

Delete revokes every binding, then erases the stored value. It cannot be undone.

```ts
await client.secrets.delete(secret.id);
```

```python
client.secrets.delete(secret["id"])
```

```bash
pt secret rm search-api
```

```curl
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/secrets/$SECRET_ID
```

The answer is `{ "id", "name", "deleted": true, "value_erased": true }`.

## Choose the allowed hosts

The allowlist is the security boundary. A bound sandbox can spend the credential against every host on it, as often as it likes.

- **List exact hostnames.** A wildcard such as `*.example.com` is refused with `400 wildcard_allow_forbidden`. A wildcard covers subdomains that an attacker can register or write to.
- **List only hosts that consume the credential.** A host that echoes the value back discloses it. An object store the sandbox can write to and read from is the clearest case.
- **Treat `on_echo` as a tripwire.** It catches an origin that echoes the value by accident. Any encoding defeats it, such as base64, hex, or one byte per response.

| `on_echo` | A response that contains the value |
|---|---|
| `block` (default) | Fails. In a header, the proxy answers `502`. In the body, the proxy cuts the response off and closes the connection. |
| `redact` | Reaches the sandbox with the value replaced by `[pt-secret-redacted]`. |

Widening the allowlist is disclosure. Whoever adds a host they control can read the value out. That is why an `allow` edit needs `secrets:use` as well as `secrets:write`. No mechanism stops a holder of both.

## Combine secrets with network access

A secret adds credential routes. It does not replace your network policy. On restricted access, the secret's exact hosts become reachable. On open access, nothing else changes. See [Combine secrets with network access](networking.md#combine-secrets-with-network-access).

## Scopes and roles

| Action | Scope | Role |
|---|---|---|
| List secrets, read one secret and its bindings | `secrets:read` | any member |
| Create, rename, rotate, delete | `secrets:write` | owner or admin |
| Edit `allow`, `headers`, or `on_echo` | `secrets:write` and `secrets:use` | owner or admin |
| Bind, unbind, attach at create, `set`, `detach` | `secrets:use`. The `/v1/sandboxes` routes also need `sandboxes:write`. | owner or admin |
| Read what a sandbox carries | `sandboxes:read`, or a key scoped to that sandbox | any member |

A missing role answers `403 owner_admin_only`. A missing `secrets:use` answers `403 insufficient_scope`. Secrets are not grantable over OAuth. See [The secrets scopes](api-keys.md#the-secrets-scopes).

## Limits and errors

| Limit | Value |
|---|---|
| Secret name | `^[a-z][a-z0-9_-]{0,63}$` |
| Binding alias | `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` |
| Value | at most 4096 bytes, printable ASCII, space, and tab |
| `allow` | 1–32 exact hostnames |
| `headers` | 1–16 names. Never `host`, `content-length`, `transfer-encoding`, `connection`, `upgrade`, `keep-alive`, `te`, `trailer`, `expect`, `proxy-authenticate`, `proxy-authorization`, or `proxy-connection`. |
| `description` | at most 500 characters |
| Bindings per sandbox | 16 |
| One header on one host | carries one credential |
| Transport | HTTP/1.1 over TLS on port 443 |
| `list` page size | default 50, maximum 200 |
| Spend | not rate-limited and not metered. A runaway loop in a sandbox is a runaway bill at the service. |

| Status | `code` | Cause |
|---|---|---|
| `400` | `wildcard_allow_forbidden` | An `allow` entry starts with `*`. |
| `400` | `forbidden_header` | A header name controls framing or the proxy hop. |
| `400` | `value_too_large`, `value_not_header_safe` | The value breaks the value rules. |
| `400` | `value_has_scheme` | A placeholder-mode value starts with `Bearer `, `Basic `, `token ` or `Bot `. Store the bare credential. |
| `400` | `invalid_mode`, `mode_immutable` | `mode` is not `header` or `placeholder`, or a `PATCH` tries to change it. |
| `400` | `invalid_env_name` | A placeholder-mode alias is not a valid, unreserved environment variable name. |
| `400` | `header_not_applicable` | An attach entry names a `header` for a placeholder-mode secret. The client picks the header. |
| `409` | `name_conflict` | The org already has a secret with that name. |
| `409` | `env_name_conflict` | The sandbox already has a binding with that alias, or, in placeholder mode, already sets that environment variable. |
| `409` | `env_owned_by_secret` | `PATCH /v1/sandboxes/:id/env` touched a variable a placeholder-mode binding owns. Detach the secret first. |
| `409` | `binding_limit` | The sandbox already holds 16 bindings. |
| `409` | `header_already_bound` | Another binding already uses every allowed header on one of the hosts. |
| `409` | `secret_tls_env_conflict` | The sandbox sets one of the four TLS trust variables. |
| `409`, `503` | `secrets_unsupported_host` | No host agent can carry the secret: `409` when the sandbox's own host is too old, `503` when no host can take the sandbox. Placeholder mode needs `secretsV` 3. |
| `503` | `policy_apply_failed` | The host refused the egress policy the binding needs. Nothing was attached. |
| `503` | `secrets_unavailable` | The control plane has no secrets keyring configured. |

## See also

- [Networking](networking.md): network policy and how secrets compose with it
- [AI agent security: three controls a sandbox gives you](/blog/ai-agent-security-sandbox): secrets with isolation and an egress allowlist, tested
- [API keys & auth](api-keys.md): the `secrets` scopes and service keys
- [CLI](cli.md#manage-secrets): every `pt secret` command
- [TypeScript SDK](sdk/typescript.md#spend-a-secret-without-holding-it) and [Python SDK](sdk/python.md#spend-a-secret-without-holding-it): the `client.secrets` methods

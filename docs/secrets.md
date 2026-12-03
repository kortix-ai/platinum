---
icon: LockKeyhole
title: Secrets
description: "Let a sandbox spend an organization credential it never holds: the egress proxy adds it to requests for the hosts you allow."
---

A secret is an organization credential that a sandbox can spend but never holds. You store the value once, and the egress proxy adds it to the sandbox's HTTPS requests to the exact hosts you allow.

Manage secrets in the **Secrets** tab of the [dashboard](https://www.platinum.dev/dashboard#secrets). A control plane with no secrets keyring answers every `/v1/secrets` call with `503 secrets_unavailable`.

## Quickstart

Store a secret, attach it to a new sandbox, check that it is armed, then delete both.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const secret = await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY!}`,
  allow: ["api.example.com"],
  headers: ["authorization"],
});
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["search-api"] });
console.log((await sbx.secrets.list()).state);   // "armed"

await sbx.delete();
await client.secrets.delete(secret.id);   // { deleted: true, value_erased: true, … }
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
secret = client.secrets.create(
    "search-api",
    f"Bearer {os.environ['SEARCH_API_KEY']}",
    allow=["api.example.com"],
    headers=["authorization"],
)
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"], wait_for_running=True)
print(sbx.secrets.list()["state"])   # "armed"

sbx.delete()
client.secrets.delete(secret["id"])   # {"deleted": True, "value_erased": True, …}
```

The sandbox holds nothing. Each HTTPS request it sends to `api.example.com` leaves with `Authorization: Bearer …` set by the proxy.

## Choose a mode

A secret is in header mode unless you create it with `mode: "placeholder"`. The mode is fixed at create.

| | Header mode (default) | Placeholder mode |
|---|---|---|
| What the sandbox holds | Nothing | A placeholder in one environment variable |
| Client code | Sends any dummy key, such as `apiKey: "unused"` | Unchanged: it reads the variable |
| Stored value | The full header value, such as `Bearer sk-…` | The bare credential, such as `sk-…` |
| Which requests carry it | Every request to an allowed host | Requests whose headers hold the placeholder |
| `headers` | Required. The proxy writes the value into one of them. | Optional. Default `authorization` and `x-api-key`. |

Pick header mode when you control the client code. Pick placeholder mode for an SDK or CLI that reads its key from an environment variable.

### Know what a secret can carry

A secret carries one static header value, over HTTPS on port 443, to exact hostnames. It cannot sign a request, so AWS SigV4, HMAC body signing, and presigned URLs do not work. Check your credential against the [full table](secrets-reference.md#know-what-a-secret-can-carry) before you design around secrets.

### Use placeholder mode

Placeholder mode is in the REST API. The published SDKs and CLI do not have it yet. Create the secret with `mode: "placeholder"`, then attach it with the variable name in `env`.

```ts
// not in the published SDK: send POST /v1/secrets with "mode": "placeholder" (see the cURL tab)
```
```python
# not in the published SDK: send POST /v1/secrets with "mode": "placeholder" (see the cURL tab)
```
```bash
# not in the published CLI: use the REST calls in the cURL tab
```
```curl
jq -n '{name: "openai", value: env.OPENAI_API_KEY, allow: ["api.openai.com"], mode: "placeholder"}' \
  | curl -X POST "$PT_API_URL/v1/secrets" -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" --data-binary @-
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "secrets": [{"secret": "openai", "env": "OPENAI_API_KEY"}]}'
```

Inside the sandbox, `OPENAI_API_KEY` holds `pt_secret_` and 26 characters. It works only for requests from that sandbox.

- The proxy replaces the placeholder in the secret's `headers`, on requests to the `allow` hosts. It never looks in a URL, a query string, or a body.
- `Authorization: Basic` works too, so `git clone https://x-access-token:$GITHUB_TOKEN@github.com/org/repo.git` works.
- Store the bare credential. A value that starts with `Bearer `, `Basic `, `token `, or `Bot ` is refused with `400 value_has_scheme`.
- A fork does not inherit attachments. Attach the secret to the fork before you start the processes that need it.

The full rules are on [Secrets: rules and limits](secrets-reference.md#know-where-a-placeholder-is-replaced).

## Create a secret

Create a secret by its name, its value, and the hosts it may go to. Keep the value out of command arguments: shell history, `ps`, and CI logs record them.

In the dashboard:

1. Open **Secrets**.
2. Click **New secret**.
3. Fill in **Name**, **Value**, **Sent to**, and **In header**.
4. Click **Store secret**.

```ts
const secret = await client.secrets.create({
  name: "search-api",
  value: `Bearer ${process.env.SEARCH_API_KEY!}`,
  allow: ["api.example.com"],
  headers: ["authorization"],
});
// { id: "sec_01M8…", name: "search-api", mode: "header", allow: ["api.example.com"],
//   headers: ["authorization"], on_echo: "block", current_gen: 1, last_used_at: null, … }
```
```python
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
  | curl -X POST "$PT_API_URL/v1/secrets" \
      -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @-
```

The response is `201` with the secret's metadata. No endpoint returns the value, at any scope.

| Field | Rule |
|---|---|
| `name` | Required. Matches `^[a-z][a-z0-9_-]{0,63}$`. Unique in the organization. |
| `value` | Required. At most 4096 bytes of printable ASCII, space, and tab. |
| `allow` | Required. 1 to 32 exact hostnames, no wildcards. |
| `headers` | 1 to 16 request header names. Required in header mode. |
| `mode` | `header` (default) or `placeholder` |
| `on_echo` | `block` (default) or `redact`. See [Choose the allowed hosts](secrets-reference.md#choose-the-allowed-hosts). |
| `description` | Optional, at most 500 characters |

In header mode, store the finished header value with its scheme, such as `Bearer sk-…`. The proxy writes it as is, over any value the sandbox set in that header.

## Attach a secret to a sandbox

Attach a secret by its name in the sandbox's `secrets` list. Attach at create when you can: the secret is armed before the sandbox boots.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", secrets: ["search-api"] });
```
```python
sbx = client.sandboxes.create(template="pt-base", secrets=["search-api"], wait_for_running=True)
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

Each entry is a secret name, a `sec_…` id, or an object:

| Key | Meaning |
|---|---|
| `secret` | The secret's name or id. An unknown secret fails the create. |
| `alias` | The key this attachment is addressed by. Default: the secret's name. In placeholder mode it is also the environment variable name. |
| `env` | The same field as `alias`, for placeholder mode. Default: the name in upper snake case, so `openai-key` becomes `OPENAI_KEY`. Set it through the REST API. |
| `header` | Header mode only. Which of the secret's `headers` to write. Default: the first one no other attachment uses on that host. |

A sandbox holds at most 16 attachments.

### Change the secrets on a running sandbox

`set` makes the attached list exactly the list you send. An empty list detaches every secret.

```ts
await sbx.secrets.set(["search-api"]);
await sbx.secrets.detach("search-api");   // by alias
```
```python
sbx.secrets.set(["search-api"])
sbx.secrets.detach("search-api")   # by alias
```
```bash
# no dedicated command; pt api sends the raw request
pt api PUT "/v1/sandboxes/$SBX/secrets" -d '{"secrets": ["search-api"]}'
pt api DELETE "/v1/sandboxes/$SBX/secrets/search-api"
```
```curl
curl -X PUT "$PT_API_URL/v1/sandboxes/$SBX/secrets" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"secrets": ["search-api"]}'
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/sandboxes/$SBX/secrets/search-api"
```

On a running sandbox, the host applies the change before the call returns. If the host refuses it, the call answers `503 policy_apply_failed` and attaches nothing.

To attach one secret and get a binding id, use `client.secrets.bind({ sandbox_id, secret, alias })` (`POST /v1/secrets/bindings`, CLI `pt secret bind`). Remove it with `client.secrets.unbind(bindingId)` (`pt secret unbind`).

In placeholder mode, a running sandbox shows the variable to new commands and processes only. Processes that already run keep their old environment.

## Check what a sandbox carries

Read the attachment state of a sandbox to know when its requests carry the credential. The answer never holds a value or a placeholder.

```ts
const state = await sbx.secrets.list();
// { state: "armed", secrets: [{ alias: "search-api", hosts: ["api.example.com"], header: "authorization", mode: "header", state: "armed", … }] }
```
```python
state = sbx.secrets.list()
print(state["state"])   # "armed"
```
```bash
pt sandbox secrets "$SBX"
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/sandboxes/$SBX/secrets"
```

The top-level `state` is the worst state of all attachments.

| State | Meaning | What to do |
|---|---|---|
| `armed` | Requests from this sandbox carry the credential. | Send requests. |
| `arming` | The sandbox is starting, or the host has not applied the last change yet. | Wait and read again. |
| `unavailable` | The secret is gone, its header is taken, or the sandbox is stopped. | Change the configuration. Waiting does not help. |

## Rotate a secret

Rotate a secret by sending its new value. Every attachment stays, and attached sandboxes use the new value without a restart.

```ts
await client.secrets.rotate(secret.id, `Bearer ${process.env.NEW_SEARCH_API_KEY!}`);
// { current_gen: 2, … }
```
```python
client.secrets.rotate(secret["id"], f"Bearer {os.environ['NEW_SEARCH_API_KEY']}")
```
```bash
printf 'Bearer %s' "$NEW_SEARCH_API_KEY" | pt secret rotate search-api
```
```curl
jq -n '{value: ("Bearer " + env.NEW_SEARCH_API_KEY)}' \
  | curl -X POST "$PT_API_URL/v1/secrets/$SECRET_ID/versions" \
      -H "Authorization: Bearer $PT_TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @-
```

In placeholder mode the placeholder stays the same, so nothing in the sandbox changes.

## Change where a secret goes

Change the hosts or headers by sending the new list. Each list you send replaces the stored list.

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
curl -X PATCH "$PT_API_URL/v1/secrets/$SECRET_ID" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"allow": ["api.example.com", "eu.api.example.com"]}'
```

> **Warning:** A new host on `allow` can read the value. A change to `allow`, `headers`, or `on_echo` needs `secrets:use` as well as `secrets:write`.

If an attached sandbox cannot carry the new routing, the change is refused with `409` and nothing changes. A change to `name` or `description` only needs `secrets:write`.

## Delete a secret

Delete a secret by its id. Delete detaches it from every sandbox and erases the stored value. You cannot undo it.

```ts
await client.secrets.delete(secret.id);
// { id: "sec_01M8…", name: "search-api", deleted: true, value_erased: true }
```
```python
client.secrets.delete(secret["id"])
```
```bash
pt secret rm search-api
```
```curl
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/secrets/$SECRET_ID"
```

## When an attach fails

### When the host cannot carry the secret

A sandbox create or attach answers `secrets_unsupported_host` when no host agent can carry the secret. It is `409` when the sandbox's own host is too old, and `503` when no host can take the sandbox.

### When the environment variable is taken

A placeholder-mode attach answers `409 env_name_conflict` when the sandbox already sets that variable. Pick another `env`, or remove the variable first. While the attachment exists, `PATCH /v1/sandboxes/:id/env` refuses to change it with `409 env_owned_by_secret`.

Every error code, the scopes and roles, and the limits are on [Secrets: rules and limits](secrets-reference.md).

## Billing

Secrets are not billed. Spend through a secret is not rate-limited or metered: a loop in a sandbox becomes a bill at the service that the credential belongs to.

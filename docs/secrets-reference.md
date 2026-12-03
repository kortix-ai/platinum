---
icon: ListChecks
title: "Secrets: rules and limits"
sidebarTitle: Secret rules & limits
description: "The allowlist rules, placeholder rules, scopes, roles, limits, and error codes of organization secrets."
---

This page holds the rules that decide where a [secret](secrets.md) goes, who can change it, and why a call is refused. Read it before you write an allowlist.

## Know what a secret can carry

A secret carries one static header value, over HTTP/1.1 and TLS on port 443, to exact hostnames. The proxy sets a header on a request it did not build. It cannot sign that request.

| Works | Does not work |
|---|---|
| An API key or bearer token in a request header | AWS SigV4, HMAC body signing, presigned URLs, service-account JWTs |
| HTTP/1.1 over TLS on port 443 | Form-body secrets, database connections, SSH, mTLS |
| | HTTP/2, HTTP/3, QUIC, gRPC, certificate pinning, TLS on other ports |
| | Plain HTTP on port 80. A request to an allowed host there gets `426`, and the proxy does not send it. |

The platform sets `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE`, and `CURL_CA_BUNDLE` in a sandbox with a secret, so common TLS clients trust the proxy. A sandbox that sets one of these itself gets `409 secret_tls_env_conflict`.

## Choose the allowed hosts

The `allow` list is the security boundary. An attached sandbox can spend the credential against every host on it, as often as it likes.

- **List exact hostnames.** A wildcard such as `*.example.com` is refused with `400 wildcard_allow_forbidden`.
- **List only hosts that use the credential.** A host that echoes the value back discloses it. An object store that the sandbox can write to and read from is the clearest case.
- **Treat `on_echo` as a tripwire.** It catches a host that echoes the value by accident. Any encoding, such as base64 or hex, gets past it.

| `on_echo` | A response that holds the value |
|---|---|
| `block` (default) | Fails. In a header, the proxy answers `502`. In the body, the proxy cuts the response off. |
| `redact` | Reaches the sandbox with the value replaced by `[pt-secret-redacted]` |

An attachment grants the right to make requests, not access to the value. Whoever can add a host to `allow` can read the value out. That is why a change to `allow`, `headers`, or `on_echo` needs `secrets:use` as well as `secrets:write`.

A secret adds routes for its exact hosts. It does not replace the sandbox's network policy. See [Combine secrets with network access](networking.md#combine-secrets-with-network-access).

## Know where a placeholder is replaced

In placeholder mode, the proxy replaces the placeholder only when all of these hold:

| Condition | Detail |
|---|---|
| The host is on `allow` | Exact hostnames, as in header mode |
| The request is HTTPS on port 443 | The TLS server name must equal the `Host` header |
| The placeholder is in one of the secret's `headers` | Default `authorization` and `x-api-key`. Name others at create, such as `headers: ["x-goog-api-key"]`. |
| It is the first copy in the request | A second copy goes out as written |

Inside a header the placeholder can sit anywhere: `Bearer pt_secret_…`, `token pt_secret_…`, or bare. The proxy also decodes `Authorization: Basic`, replaces the placeholder in the user or the password, and encodes it again. In a Basic value the user can be at most 255 bytes, and the stored value at most about 2800 bytes.

A placeholder the proxy does not replace goes out unchanged. It has no use outside the sandbox it was issued to.

### Know what the sandbox sees

| Topic | Rule |
|---|---|
| Variable name | `env` (or `alias`). Default: the secret's name in upper snake case. `PATH`, `HOME`, `PT_*`, `LD_*`, the proxy variables, and the TLS trust variables are refused with `400 invalid_env_name`. |
| When it appears | Attached at create: every process, boot services included. Attached later: new commands and processes only. |
| Ownership | A sandbox that already sets the variable refuses the attach with `409 env_name_conflict`. While attached, `PATCH /v1/sandboxes/:id/env` refuses to change it with `409 env_owned_by_secret`. |
| Rotation | The placeholder stays the same. |
| Forks and clones | Attachments are not copied. Attach the secret to the copy before you start the processes that need it. |

The placeholder is in the environment, so it can end up in snapshots and logs. It is not a credential anywhere else.

## Check scopes and roles

| Action | API key scope | Organization role |
|---|---|---|
| List secrets, read one and its attachments | `secrets:read` | Any member |
| Create, rename, rotate, delete | `secrets:write` | Owner or admin |
| Change `allow`, `headers`, or `on_echo` | `secrets:write` and `secrets:use` | Owner or admin |
| Attach, detach, `set`, attach at create | `secrets:use`. The `/v1/sandboxes` routes also need `sandboxes:write`. | Owner or admin |
| Read what a sandbox carries | `sandboxes:read`, or a key scoped to that sandbox | Any member |

A missing role answers `403 owner_admin_only`. A missing scope answers `403 insufficient_scope`. A key that is not tied to a user cannot manage secrets unless the operator allows that key. OAuth apps never get the `secrets` scopes, not even under `*`. See [API keys & auth](api-keys.md#choose-the-access-a-key-gets).

## Limits

| Limit | Value |
|---|---|
| Secrets per organization | 1,000 |
| Secret name | `^[a-z][a-z0-9_-]{0,63}$` |
| Attachment alias | `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` |
| Value | At most 4096 bytes of printable ASCII, space, and tab |
| `allow` | 1 to 32 exact hostnames |
| `headers` | 1 to 16 names. Never `host`, `content-length`, `transfer-encoding`, `connection`, `upgrade`, `keep-alive`, `te`, `trailer`, `expect`, `proxy-authenticate`, `proxy-authorization`, or `proxy-connection`. |
| `description` | At most 500 characters |
| Attachments per sandbox | 16 |
| Credentials per header on one host | 1 |
| `list` page size | Default 50, at most 200 |

## Errors

| Status | `code` | Cause |
|---|---|---|
| `400` | `wildcard_allow_forbidden` | An `allow` entry starts with `*` |
| `400` | `forbidden_header` | A header name controls framing or the proxy hop |
| `400` | `value_too_large`, `value_not_header_safe` | The value breaks the value rules |
| `400` | `value_has_scheme` | A placeholder-mode value starts with a scheme. Store the bare credential. |
| `400` | `invalid_mode`, `mode_immutable` | `mode` is not `header` or `placeholder`, or a `PATCH` tries to change it |
| `400` | `invalid_env_name` | A placeholder-mode `env` is not a valid, unreserved variable name |
| `400` | `header_not_applicable` | An attach names a `header` for a placeholder-mode secret |
| `403` | `owner_admin_only` | The caller is a member, not an owner or admin |
| `403` | `insufficient_scope` | The key lacks `secrets:use` or another scope the call needs |
| `409` | `name_conflict` | The organization already has a secret with that name |
| `409` | `secret_limit` | The organization holds 1,000 secrets |
| `409` | `env_name_conflict` | The sandbox already has an attachment with that alias, or already sets that variable |
| `409` | `env_owned_by_secret` | `PATCH /v1/sandboxes/:id/env` touched a variable an attachment owns |
| `409` | `binding_limit` | The sandbox already holds 16 attachments |
| `409` | `header_already_bound` | Another attachment already uses every allowed header on one of the hosts |
| `409` | `secret_tls_env_conflict` | The sandbox sets one of the four TLS trust variables |
| `409`, `503` | `secrets_unsupported_host` | No host agent can carry the secret |
| `503` | `policy_apply_failed` | The host refused the egress policy the attachment needs. Nothing was attached. |
| `503` | `secrets_unavailable` | The control plane has no secrets keyring |

## See also

- [Secrets](secrets.md): create, attach, rotate, and delete secrets
- [Networking](networking.md): network policy and how secrets combine with it
- [CLI](cli.md#manage-secrets): every `pt secret` command
- [TypeScript SDK](sdk/typescript.md#spend-a-secret-without-holding-it) and [Python SDK](sdk/python.md#spend-a-secret-without-holding-it): the `client.secrets` methods

---
icon: ShieldCheck
title: Fingerprint and proxies
sidebarTitle: Fingerprint & proxies
description: Set the desktop a browser presents, route its traffic through a proxy, and sign its requests.
---

Every browser presents one consistent desktop Chrome, and you choose where its traffic leaves from. This page shows how to set the fingerprint, use a proxy, and sign requests with Web Bot Auth. All three are set at create and cannot be changed later. Your organization's signing keys are managed on their own.

## Set the fingerprint

Pass `fingerprint` at create. Without it, the browser presents a US desktop on Linux.

The user agent and client hints agree with the platform and never say `HeadlessChrome`. The browser also reports a screen and window size, core and memory counts, a WebGL GPU, languages, a locale and a timezone. The same values hold in every page, frame and worker.

```ts
// POST /v1/browsers with this field in the body (see the curl tab).
```
```python
# POST /v1/browsers with this field in the body (see the curl tab).
```
```bash
pt api POST /v1/browsers -d '{"profile_id": "bpf_01...", "fingerprint": {"country": "DE", "platform": "windows"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "'$PROFILE_ID'", "fingerprint": {"country": "DE", "platform": "windows"}}'
```

| Field | Default | Meaning |
| --- | --- | --- |
| `country` | the proxy's country, else the exit IP's country, else `US` | ISO 3166-1 alpha-2. Picks the languages and the timezone. One of `US`, `CA`, `GB`, `IE`, `AU`, `NZ`, `IN`, `SG`, `DE`, `AT`, `CH`, `FR`, `BE`, `NL`, `ES`, `PT`, `IT`, `PL`, `SE`, `NO`, `DK`, `FI`, `BR`, `MX`, `AR`, `JP`, `KR`, `TW`, `HK`, `ZA`, `AE`, `IL`, `TR`. |
| `timezone` | the country's | IANA timezone, such as `Europe/Berlin`. |
| `locale` | the country's first language | BCP 47 locale, such as `de-DE`. |
| `platform` | `linux` | `linux` (the browser's real OS), `windows` or `mac`. |

The fingerprint is drawn from the [saved profile](browsers-profiles.md) when you pass `profile_id`, and from the browser otherwise. So every browser you start from one profile is the same machine. A [headful](browsers.md#choose-headless-or-headful) browser presents its 1920x1080 screen; the rest of the fingerprint applies.

Pass `"fingerprint": false` if your client applies a fingerprint of its own.

## Route through your own proxy

Route a browser through your own HTTP, HTTPS or SOCKS5 proxy by passing `proxy` with a `server`.

1. In **Browsers**, click **New browser**.
2. Under **Network**, pick **Your own proxy**.
3. Fill in **Server**, and the username and password if it needs them.
4. Click **Create**.

```ts
// POST /v1/browsers with this field in the body (see the curl tab).
```
```python
# POST /v1/browsers with this field in the body (see the curl tab).
```
```bash
# create.json holds the same body as the curl tab.
pt api POST /v1/browsers -d @create.json
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"proxy": {"server": "socks5://proxy.example.com:1080", "username": "me", "password": "'$PROXY_PASSWORD'", "country": "DE"}}'
```

| Field | Meaning |
| --- | --- |
| `server` | `http://`, `https://` or `socks5://` with host and port. Credentials can go in it (`http://user:pass@host:port`) instead of `username` and `password`. |
| `username`, `password` | At most 255 bytes each. |
| `country` | ISO 3166-1 alpha-2. Sets only the timezone and languages; your proxy picks the exit. Without it, they follow the country of the exit IP. |

- Your proxy is reached from inside the browser's sandbox, so it must be reachable from the internet.
- The proxy resolves hostnames. Chromium resolves none itself.
- WebRTC sends no UDP around the proxy, so a page cannot read the browser's real address. HTTP/3 is off, because it is UDP.
- Platinum stores the username and password encrypted and never returns them.

## Use the managed residential proxy

Use Platinum's residential proxy by passing `proxy` with `type: "managed"`. It is the same proxy that sandboxes use with [`network.residential_proxy`](networking.md). `country` picks the exit country.

```ts
// POST /v1/browsers with this field in the body (see the curl tab).
```
```python
# POST /v1/browsers with this field in the body (see the curl tab).
```
```bash
pt api POST /v1/browsers -d '{"proxy": {"type": "managed", "country": "US"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"proxy": {"type": "managed", "country": "US"}}'
```

In the dashboard's **New browser**, pick a country under **Location**, or **Any country**.

The managed proxy is billed per GiB, like [the residential proxy for sandboxes](billing.md). It needs an organization that has bought credits. It carries ports 80 and 443. Hosts on its default bypass list, such as `github.com` and `*.platinum.dev`, are reached directly.

## Sign requests with Web Bot Auth

Sign every http(s) request a browser sends by passing `web_bot_auth` at create. The signatures follow [Web Bot Auth](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/), an [HTTP Message Signature](https://www.rfc-editor.org/rfc/rfc9421) profile. Sites whose bot manager verifies signed agents, such as Cloudflare, then recognise the browser.

- `web_bot_auth: true` signs under the platform's key. Its public keys are at `/.well-known/http-message-signatures-directory` on the API host.
- `web_bot_auth: { "key_id": "..." }` signs under one of your organization's own [signing keys](#create-a-signing-key).

Use your own key to keep your own reputation. The platform's key gives every customer one identity.

```ts
const browser = await client.browsers.create({ web_bot_auth: true });
```
```python
browser = client.browsers.create(web_bot_auth=True)
```
```bash
pt browser create --web-bot-auth
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"web_bot_auth": true}'
```

In the dashboard's **New browser**, turn on **Web Bot Auth**.

### Create a signing key

Platinum generates an Ed25519 key for your organization. The private key is stored encrypted and is never returned.

```ts
const key = await client.browsers.signingKeys.create({ name: "checkout-agent" });
console.log(key.id, key.signature_agent);
```
```python
key = client.browsers.signing_keys.create(name="checkout-agent")
print(key["id"], key["signature_agent"])
```
```bash
pt browser signing-key create --name checkout-agent
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/signing-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "checkout-agent"}'
```

To bring your own key, pass its private key as `private_key`, in PKCS#8 PEM or as a JWK (`--private-key-file key.pem` in the CLI). Only Ed25519 keys are accepted.

| Field | Meaning |
| --- | --- |
| `id` | The key's JWK thumbprint ([RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)). Sites see it as `keyid`. |
| `public_key` | The public key as a JWK. |
| `source` | `generated` or `uploaded`. |
| `signature_agent` | The URL each signature names in its `Signature-Agent` header. |
| `directory_url` | Where Platinum serves this key's signed key directory. |
| `status` | `active`, then `retiring` after a rotation, then `retired` when the overlap ends. |

List keys with `signingKeys.list` and read one with `signingKeys.get`. Reads need `browsers:read`. Creating, rotating and deleting need `browsers:write`, and each is recorded in the [audit log](audit.md).

### Sign with your key

Pass the key's `id` as `web_bot_auth.key_id`.

```ts
const browser = await client.browsers.create({ web_bot_auth: { key_id: key.id } });
```
```python
browser = client.browsers.create(web_bot_auth={"key_id": key["id"]})
```
```bash
pt browser create --web-bot-auth-key "$KEY_ID"
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"web_bot_auth": {"key_id": "'$KEY_ID'"}}'
```

`get` shows the key as `web_bot_auth_key_id`. The private key never enters the browser. The browser asks Platinum for one signature per site, good for one minute. If signing fails, that request goes out unsigned.

Each request carries three headers:

```http
Signature-Agent: "https://api.platinum.dev/v1/web-bot-auth/directories/wbd_..."
Signature-Input: sig1=("@authority" "signature-agent");created=1764700000;keyid="...";alg="ed25519";expires=1764700060;nonce="...";tag="web-bot-auth"
Signature: sig1=:...:
```

### Serve the key directory

By default, a key names your organization's directory on Platinum, at `/v1/web-bot-auth/directories/<id>`. It lists your organization's keys and no one else's. Verifiers fetch it from the `Signature-Agent` URL.

To use your own domain, pass `signature_agent` when you create the key. Then serve the directory at `/.well-known/http-message-signatures-directory` on that host, for example by proxying that path to the key's `directory_url`. Pass the body and the `Content-Type`, `Content-Digest`, `Signature-Input` and `Signature` headers through unchanged.

To register with [Cloudflare's signed agents](https://developers.cloudflare.com/bots/concepts/bot/signed-agents/), use a key with your own `signature_agent`. Cloudflare needs the directory on your own host. Submit its URL in the Cloudflare dashboard's **Bot Submission Form**, with **Request Signature** as the verification method.

### Rotate a key

Rotation adds a new key beside the old one, with the same `signature_agent`. Both stay published and both sign for `overlap_seconds`, one day by default. A browser keeps signing with the key it was created with. When the overlap ends, the old key leaves the directory and its browsers sign with the newest key.

```ts
const next = await client.browsers.signingKeys.rotate(key.id, { overlap_seconds: 86400 });
```
```python
next_key = client.browsers.signing_keys.rotate(key["id"], overlap_seconds=86400)
```
```bash
pt browser signing-key rotate "$KEY_ID" --overlap 86400
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/signing-keys/$KEY_ID/rotate" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overlap_seconds": 86400}'
```

Pass `private_key` to rotate to a key you bring. A key rotates once; rotate its newest successor next. After a leak, rotate with `overlap_seconds: 0`.

### Delete a key

Deleting a key removes it and its private key. Within 30 seconds, its browsers move to the newest key of its rotation. With no key left, they send requests unsigned.

```ts
await client.browsers.signingKeys.delete(key.id);
```
```python
client.browsers.signing_keys.delete(key["id"])
```
```bash
pt browser signing-key rm "$KEY_ID"
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/signing-keys/$KEY_ID" -H "Authorization: Bearer $PT_TOKEN"
```

## Errors

A failed create leaves no browser behind.

| Code | Status | Meaning |
| --- | --- | --- |
| `proxy_invalid` | 400 | The `server` is not a valid proxy URL, or the credentials are too long or given twice. |
| `proxy_auth_failed` | 400 | Your proxy refused the username and password. |
| `residential_proxy_unavailable` | 400 | The managed proxy is not available on this deployment. |
| `web_bot_auth_unavailable` | 400 | `web_bot_auth: true` on a deployment with no platform key. |
| `unsupported_key_type` | 400 | An uploaded signing key is not Ed25519. |
| `residential_proxy_requires_payment` | 402 | The managed proxy needs an organization that has bought credits. |
| `signing_key_not_found` | 404 | No such signing key in your organization. |
| `signing_key_exists` | 409 | That key is already one of your organization's signing keys. |
| `signing_key_rotated` | 409 | The key was already rotated. Rotate its newest successor. |
| `signing_key_retired` | 409 | The key's overlap ended. Create the browser with its successor. |
| `signing_key_limit` | 409 | Your organization holds 20 signing keys. Delete a retired one first. |
| `proxy_unreachable` | 502 | Your proxy could not be reached, or refused the connection. |
| `proxy_exit_unreachable` | 502 | The managed proxy's exit answers no request. Create the browser again. |

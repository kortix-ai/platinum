---
icon: ShieldCheck
title: Fingerprint and proxies
sidebarTitle: Fingerprint & proxies
description: Set the desktop a browser presents, route its traffic through a proxy, and sign its requests.
---

Every browser presents one consistent desktop Chrome, and you choose where its traffic leaves from. This page shows how to set the fingerprint, use a proxy, and sign requests with Web Bot Auth. All three are set at create and cannot be changed later.

## Set the fingerprint

Set the fingerprint by passing `fingerprint` to `create`. Without it, the browser presents a US desktop on Linux.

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

Before `create` returns, the browser makes one HTTPS request through the proxy to learn the exit IP and its country.

- Your proxy is reached from inside the browser's sandbox, so it must be reachable from the internet.
- The proxy resolves hostnames. Chromium resolves none itself.
- WebRTC sends no UDP around the proxy, so a page cannot read the browser's real address. HTTP/3 is off, because it is UDP.
- Reads show `proxy` without the username or password. Platinum stores them encrypted and never returns them.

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

In the dashboard, pick **Residential** under **Network**, and set an **Exit country**.

The managed proxy is billed per GiB, like [the residential proxy for sandboxes](billing.md). It needs an organization that has bought credits. It carries ports 80 and 443. Hosts on its default bypass list, such as `github.com` and `*.platinum.dev`, are reached directly.

If the exit lookup gets no answer, the browser makes a second request through the same exit. If that one answers, the browser starts with `exit_ip: null`. If neither answers, the create fails with `proxy_exit_unreachable`. Create the browser again to get a new exit.

### When a proxy fails the create

A proxy error leaves no browser behind.

| Code | Status | Meaning |
| --- | --- | --- |
| `proxy_invalid` | 400 | The `server` is not a valid proxy URL, or the credentials are too long or given twice. |
| `proxy_auth_failed` | 400 | Your proxy refused the username and password. |
| `residential_proxy_unavailable` | 400 | The managed proxy is not available on this deployment. |
| `residential_proxy_requires_payment` | 402 | The managed proxy needs an organization that has bought credits. |
| `proxy_unreachable` | 502 | Your proxy could not be reached, or refused the connection. |
| `proxy_exit_unreachable` | 502 | The managed proxy's exit answers no request. Create the browser again. |

## Sign requests with Web Bot Auth

Sign every http(s) request a browser sends by passing `web_bot_auth: true`. The signatures follow Web Bot Auth (RFC 9421) under the platform's key. Sites that verify signed agents then recognise the browser.

```ts
// POST /v1/browsers with this field in the body (see the curl tab).
```
```python
# POST /v1/browsers with this field in the body (see the curl tab).
```
```bash
pt api POST /v1/browsers -d '{"web_bot_auth": true}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"web_bot_auth": true}'
```

Reads show `web_bot_auth: true`. The public keys are at `/.well-known/http-message-signatures-directory` on the API host. A create fails with `400 web_bot_auth_unavailable` when the deployment has no signing key. In the dashboard, tick **Sign requests (Web Bot Auth)**.

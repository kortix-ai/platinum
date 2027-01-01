---
icon: Globe
title: Ports & preview URLs
description: Publish a port in a sandbox as a signed HTTPS preview URL or a raw TCP address, and take access back.
---

Exposing a port publishes a server in a sandbox to the internet. An HTTP port gets an HTTPS preview URL, and any other TCP service gets a host and port.

Manage ports in the **Network** tab of a sandbox in the [dashboard](https://www.platinum.dev/dashboard#sandboxes). The sandbox must be `running` to expose a port. For traffic going out of a sandbox, see [Outbound traffic](egress.md).

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create({ cpu: 1 }, { waitForRunning: true });

await sbx.process.start({ cmd: ["python3", "-m", "http.server", "8000"] });
const { url } = await sbx.expose(8000);
const res = await fetch(url);
console.log(res.status); // 200

await sbx.delete();
```
```python
import os, urllib.request
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(cpu=1, wait_for_running=True)

sbx.process.start(["python3", "-m", "http.server", "8000"])
url = sbx.expose(8000)["url"]
print(urllib.request.urlopen(url).status)  # 200

sbx.delete()
```

The server runs as a [managed process](processes.md), so it outlives the call. The URL carries a signed token, so only holders of the URL can open it.

## Choose the kind of port

| | Private HTTP (default) | Public HTTP | Raw TCP |
| --- | --- | --- | --- |
| Set with | nothing | `public: true` | `protocol: "tcp"` |
| Address | `https://` URL with `?t=<token>` | `https://` URL | `host:public_port` |
| Who can connect | Anyone with a valid token | Anyone with the URL | Anyone with the address |
| Carries | HTTP and WebSocket | HTTP and WebSocket | Any TCP protocol |

Use a private port for previews you share with a few people. Use a public port for a site or a webhook receiver. Use a TCP port for a database, a game server or SSH.

## Expose ports at create

Expose up to 8 ports by passing them in `expose`. The URLs come back with the sandbox.

```ts
const sbx = await client.sandboxes.create(
  { expose: [{ port: 8000 }, { port: 3000, public: true }] },
  { waitForRunning: true },
);
sbx.exposedUrl(8000); // "https://8000-01m8yh….eu-west.sbx-…/?t=eyJz…"
```
```python
sbx = client.sandboxes.create(
    expose=[{"port": 8000}, {"port": 3000, "public": True}],
    wait_for_running=True,
)
sbx.exposed_url(8000)
```
```bash
# no create flag in the CLI: create, then expose
pt sandbox expose $ID 8000
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"expose": [{"port": 8000}, {"port": 3000, "public": true}]}'
# {"id":"sbx_…","state":"running","exposed":[{"port":8000,"url":"https://8000-….sbx-…/?t=…","token":"…","public":false},…]}
```

## Expose a port after create

Expose a port on a running sandbox by passing its number.

1. In the [dashboard](https://www.platinum.dev/dashboard#sandboxes), open **Sandboxes** and select a running sandbox.
2. Open the **Network** tab.
3. Type the port, pick **Private** or **Public**, and click **Expose**.

```ts
const { url, token } = await sbx.expose(8000, { ttlSeconds: 3600 });
```
```python
res = sbx.expose(8000, ttl_seconds=3600)
print(res["url"])
```
```bash
pt sandbox expose $ID 8000
pt sandbox open $ID 8000   # expose, then open it in your browser
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 8000, "ttl_seconds": 3600}'
# {"port":8000,"url":"https://8000-….sbx-…/?t=eyJz…","token":"eyJz…","public":false,"protocol":"http","sandbox_id":"sbx_…"}
```

A private token lasts 1 day by default. `ttl_seconds` sets it, up to 1 year. Exposing the same port again mints a new token. Earlier tokens keep working until they expire.

## Use preview URLs

Open the `url` the API returns. Do not build it yourself: its host name depends on the port, the sandbox id and the region.

- A private port needs its token, as `?t=` or in the `x-pt-preview-token` header. The URL already carries it. A public port needs none.
- WebSocket upgrades pass through. A message from the client may be 8 MiB, and one from your app 128 MiB.
- Your app has 100 seconds to start its response. A started response may also pause for 100 seconds at most. To keep a longer answer open, stream it.
- A request to a `stopped` or `archived` sandbox starts it, then goes through. The token is checked first, so a request without one never starts a sandbox. A sandbox with `auto_resume: false` is not started. See [Turn off wake on preview](sandboxes-lifecycle.md#turn-off-wake-on-preview).

Traffic to an exposed port is not billed as egress. See [Billing](billing.md#network).

## Expose a raw TCP port

Expose a non-HTTP service by passing `protocol: "tcp"`. The response gives the `host` and `public_port` to connect to.

```ts
const { host, public_port } = await sbx.expose(25565, { protocol: "tcp" });
// host: "25565-01m8yh….eu-west.sbx-…", public_port: 29517
```
```python
res = sbx.expose(25565, protocol="tcp")
print(f'{res["host"]}:{res["public_port"]}')
```
```bash
pt sandbox expose $ID 25565 --tcp
# 25565-01m8yh….eu-west.sbx-…:25214
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 25565, "protocol": "tcp"}'
# {"port":25565,"url":"tcp://25565-….sbx-…:29517","public":true,"protocol":"tcp","host":"25565-….sbx-…","public_port":29517,…}
```

> **Warning:** A TCP port is public. Anyone who finds the address can connect, so the service must check its own passwords or keys.

`public_port` is a random free port. Exposing the same port again keeps it. UDP is not supported. A new connection to a stopped sandbox starts it, unless `auto_resume` is `false`.

The service sees every connection come from the host. Pass `proxy_protocol: true` (`--proxy-protocol`) to send it a PROXY v1 line with the client's address first. Leave it off for a service that does not expect that line.

Pass `direct: true` (`--direct`) to also open `public_port` on the host that runs the sandbox. The response then carries `direct_host` and `direct_url`. The direct address skips one hop, but it changes when the sandbox moves to another host. Keep the region address as the fallback.

## Revoke access

### Revoke one token

Revoke a leaked token by passing it. The port stays exposed, and other tokens keep working.

```ts
await sbx.revokeExposeToken(token, "leaked in a screenshot");
```
```python
sbx.revoke_expose_token(token, reason="leaked in a screenshot")
```
```bash
pt sandbox revoke $ID "<the t= value>" --reason "leaked in a screenshot"
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose/revoke" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"token": "<the t= value>", "reason": "leaked in a screenshot"}'
# {"ok":true}
```

Requests with the revoked token then fail. Unexpose the port to cut off every token at once.

### Unexpose a port

Close a port by passing its number.

> **Warning:** Unexposing a port ends every token ever minted for it. Those tokens stay dead after you expose the port again.

```ts
await sbx.unexpose(8000);
```
```python
sbx.unexpose(8000)
```
```bash
pt sandbox unexpose $ID 8000
```
```curl
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/expose/8000" -H "Authorization: Bearer $PT_TOKEN"
# {"ok":true,"id":"sbx_…","port":8000,"remaining":[]}
```

Unexposing a TCP port also closes its open connections.

## Limits

| Limit | Value |
| --- | --- |
| Ports in `expose` at create | 8 |
| Exposed ports per sandbox | 64 |
| TCP ports | 8 per sandbox, 32 per organization per region |
| Token lifetime | Default 1 day, at most 1 year |
| Response start, and silence in a response | 100 s each |
| WebSocket messages | 8 MiB to your app, 128 MiB from it |
| Open preview WebSockets | 1024 per sandbox, 256 per client address |
| TCP connections | 256 per port, 64 per client address |

## Errors

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | | `public: false` with `protocol: "tcp"`. A TCP port is always public. |
| `403` | `browser_sandbox_expose_refused` | The sandbox runs a [browser](browsers.md). Its ports are reached through its CDP URL and live links, not exposed through the sandbox API. |
| `404` | | The preview token was revoked, or the port is not exposed. |
| `409` | `sandbox_not_running` | Expose needs a `running` sandbox. |
| `409` | `exposure_limit` | The sandbox has 64 exposed ports. |
| `409` | `tcp_exposure_limit` | The sandbox has 8 TCP ports. |
| `409` | `revocation_limit` | The organization holds its limit of live revocations. Unexpose the port instead. |
| `503` | `tcp_ports_exhausted` | The region has no free TCP port. |
| `503` | | Too many open preview WebSockets. Retry after `retry-after`. |
| `504` | | Your app did not start its response within 100 seconds. |

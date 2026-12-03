---
icon: Waypoints
title: Residential proxy
description: Send a sandbox's web traffic out through a residential IP address instead of the datacenter address.
---

A residential proxy sends a sandbox's web traffic (ports 80 and 443) out through a home-network IP address. Use it when a site blocks or challenges datacenter addresses.

Turn it on with **residential IP: off** in the **Network** tab of a sandbox in the [dashboard](https://www.platinum.dev/dashboard#sandboxes). It is available once your organization has [bought credits](billing.md#add-credits). Until then, a request that turns it on gets `402 residential_proxy_requires_payment`.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create(
  { cpu: 1, network: { residentialProxy: { country: "us" } } },
  { waitForRunning: true },
);

const r = await sbx.runCode("import urllib.request as u; print(u.urlopen('https://api.ipify.org').read().decode())");
console.log(r.stdout); // a residential IP address in the United States

await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(
    cpu=1,
    network={"residential_proxy": {"country": "us"}},
    wait_for_running=True,
)

r = sbx.run_code("import urllib.request as u; print(u.urlopen('https://api.ipify.org').read().decode())")
print(r.stdout)  # a residential IP address in the United States

sbx.delete()
```

Every web request from the sandbox now leaves from a residential address in the country you named.

## Choose the exit country

| | Any country | One country |
| --- | --- | --- |
| Set with | `residentialProxy: true` | `residentialProxy: { country: "us" }` |
| Exit address | From any country | From that country |

`country` is a two-letter ISO 3166-1 code in lower case, such as `us` or `de`. Any other value gets `400 network_policy_invalid`.

## Turn it on for a running sandbox

Turn it on by passing `residentialProxy` in the policy.

> **Warning:** A policy change replaces the whole policy. Sending only `residentialProxy` removes your allow, deny and header rules. Read the policy with `pt sandbox network $ID --show`, then send all of it in one call.

```ts
await sbx.updateNetwork({ residentialProxy: { country: "us" } });
```
```python
sbx.update_network({"residential_proxy": {"country": "us"}})
```
```bash
pt sandbox network $ID --residential-proxy us   # or: on
pt sandbox create --residential-proxy on
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"residential_proxy": {"country": "us"}}'
```

It combines with the rest of the [outbound policy](egress.md). Each sandbox asks the provider for its own session, so it keeps one exit address while the provider keeps it.

## Send some hosts directly

Send hosts past the proxy by listing them in `bypass`. Exact names and `*.` wildcards work.

```ts
await sbx.updateNetwork({ residentialProxy: { country: "us", bypass: ["api.example.com"] } });
```
```python
sbx.update_network({"residential_proxy": {"country": "us", "bypass": ["api.example.com"]}})
```
```bash
pt sandbox network $ID --residential-proxy us --residential-bypass api.example.com
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"residential_proxy": {"country": "us", "bypass": ["api.example.com"]}}'
```

These hosts always go directly, so package installs stay fast and unbilled: `registry.npmjs.org`, `registry.yarnpkg.com`, `bun.sh`, `pypi.org`, `files.pythonhosted.org`, `github.com`, `*.github.com`, `*.githubusercontent.com`, `ghcr.io`, the Docker Hub registry hosts, the Go, Rust, Debian, Ubuntu, Alpine, Maven and RubyGems package hosts, and `*.platinum.dev`.

## Turn it off

Turn it off by sending the policy without it, or with `residentialProxy: false`.

```ts
await sbx.updateNetwork({ residentialProxy: false });
```
```python
sbx.update_network({"residential_proxy": False})
```
```bash
pt sandbox network $ID --residential-proxy off
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" -d '{"residential_proxy": false}'
```

## Know what changes while it is on

- Traffic on ports 80 and 443 leaves through the residential address. Other TCP ports leave from the datacenter address.
- UDP is dropped, except DNS. Browsers fall back from HTTP/3 to TCP.
- When the proxy cannot carry a connection, the connection fails. It never falls back to the datacenter address.

### When it is refused

| Error | Cause |
| --- | --- |
| `402 residential_proxy_requires_payment` | The organization has not bought credits. Trial and promotional credit do not count |
| `400 residential_proxy_unavailable` | The proxy is not available on this deployment |
| `400 network_policy_invalid` | A bad `country`, or too many `bypass` hosts |

If the organization runs out of credits or has its purchases refunded, new web connections fail within 5 minutes.

## Limits

| Limit | Value |
| --- | --- |
| Ports carried | 80 and 443 |
| `bypass` hosts | 64 in total, including the built-in list |

## Billing

Traffic through the proxy is billed per GiB, in both directions, on top of egress. It shows as **Residential proxy** on the usage page. See [Billing](billing.md) for the rate.

---
icon: Waypoints
title: Residential proxy
description: Send a sandbox's web traffic out through a residential IP address instead of the datacenter address.
---

A residential proxy sends a sandbox's web traffic (ports 80 and 443) out through a home-network IP address. Use it when a site blocks or challenges datacenter addresses. It is available once your organization has [bought credits](billing.md#add-credits).

In the [dashboard](https://www.platinum.dev/dashboard#sandboxes), pick **Residential** under the network options when you create a sandbox. On a running sandbox, open its **Network** tab, click **residential IP: off**, then **Turn on**.

[Browsers](browsers.md) use the same proxy through `proxy: { type: "managed" }`. See [Use the managed residential proxy](browsers-identity.md#use-the-managed-residential-proxy).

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
```bash
pt sandbox create --cpu 1 --residential-proxy us
pt sandbox exec $ID -- curl -s https://api.ipify.org   # a residential IP address in the United States
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cpu": 1, "network": {"residential_proxy": {"country": "us"}}}'
```

Every web request from the sandbox now leaves from a residential address in the country you named.

## Choose the exit country

| | Any country | One country |
| --- | --- | --- |
| Set with | `residentialProxy: true` | `residentialProxy: { country: "us" }` |
| Exit address | From any country | From that country |

`country` is a two-letter ISO 3166-1 code in lower case, such as `us` or `de`.

## Target a state, city or network

Narrow the exit beyond its country with `state`, `city`, `asn` or `network`. This example asks for an exit in Austin, Texas, and refuses one elsewhere.

```ts
const sbx = await client.sandboxes.create(
  { cpu: 1, network: { residentialProxy: { country: "us", state: "US-TX", city: "Austin", strict_target: true } } },
  { waitForRunning: true },
);
```
```python
sbx = client.sandboxes.create(
    cpu=1,
    network={"residential_proxy": {"country": "us", "state": "US-TX", "city": "Austin", "strict_target": True}},
    wait_for_running=True,
)
```
```bash
# pt sandbox create takes only a country. Send the body with pt api.
pt api POST /v1/sandboxes -d '{"cpu": 1, "network": {"residential_proxy": {"country": "us", "state": "US-TX", "city": "Austin", "strict_target": true}}}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cpu": 1, "network": {"residential_proxy": {"country": "us", "state": "US-TX", "city": "Austin", "strict_target": true}}}'
```

| Field | Meaning |
| --- | --- |
| `state` | ISO 3166-2 state or region, such as `US-CA`, or `CA` with `country: "us"`. Without `country`, the state gives it. |
| `city` | The city as commonly spelled in English, such as `New York`. Needs `country` or `state`. |
| `asn` | Autonomous system number of the exit's network, such as `7922` or `"AS7922"`. |
| `network` | `residential` (the default) or `mobile`, for exits on mobile carriers. |
| `strict_target` | `true` refuses an exit that lands outside the `state` or `city`. Needs a `state` or a `city`. |

- Targeting is off until the deployment turns it on, for everyone or for your organization. Until then, a `state`, `city`, `asn` or `network: "mobile"` gets `400 residential_targeting_unsupported`. `network: "residential"` always works.
- A combination none of the deployment's providers serves gets `400 residential_targeting_unsupported`, and the message says what each provider lacks. A filter you asked for is never dropped on the way to a provider.
- Each combination is its own session, so its own exit address.

### Check where the exit landed

Before the create or the policy change applies, Platinum looks the sandbox's exit up through its own session. This adds a few seconds. An exit in another network than the `asn` is refused with `502 proxy_exit_asn_mismatch`, and nothing is created or changed. A `state` or `city` miss is reported, and refused with `502 proxy_exit_outside_target` only with `strict_target`. The answer carries what the lookup saw:

```json
"residential_exit": { "ip": "73.12.1.9", "country": "US", "city": "Austin", "region": "Texas", "asn": 7922, "in_target": true }
```

`in_target` is `false` when the exit is outside the `state`, `city` or `asn` you asked for, and `null` when the lookup did not say. [Browsers](browsers-identity.md#target-a-state-city-or-network) report their exits the same way.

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
pt sandbox network $ID --residential-proxy us   # or: on, for any country
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"residential_proxy": {"country": "us"}}'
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
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"residential_proxy": {"country": "us", "bypass": ["api.example.com"]}}'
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
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"residential_proxy": false}'
```

## Know what changes while it is on

- Traffic on ports 80 and 443 leaves through the residential address. Other TCP ports leave from the datacenter address.
- UDP is dropped, except DNS. Browsers fall back from HTTP/3 to TCP.
- When the proxy cannot carry a connection, the connection fails. It never falls back to the datacenter address.

If the organization runs out of credits or has its purchases refunded, new web connections fail within 5 minutes.

## Limits

| Limit | Value |
| --- | --- |
| Ports carried | 80 and 443 |
| `bypass` hosts | 64 in total, including the built-in list |

## Errors

| Error | Cause |
| --- | --- |
| `402 residential_proxy_requires_payment` | The organization has not bought credits. Trial and promotional credit do not count |
| `400 residential_proxy_unavailable` | The proxy is not available on this deployment |
| `400 network_policy_invalid` | A bad `country`, `state`, `city` or `asn`, or too many `bypass` hosts |
| `400 residential_targeting_unsupported` | Targeting is off for your organization, or no provider of the deployment serves the combination |
| `502 proxy_exit_asn_mismatch` | The exit is in another network than the `asn`. Nothing was created or changed; try again for another exit |
| `502 proxy_exit_outside_target` | With `strict_target`, the exit landed outside the `state` or `city`. Try again, or leave `strict_target` off |

## Billing

Traffic through the proxy is billed per GiB, in both directions, on top of egress. It shows as **Residential proxy** on the usage page. See [Billing](billing.md#what-is-billed) for the rate.

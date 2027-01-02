---
icon: Network
title: Outbound network policy
sidebarTitle: Outbound traffic
description: Control which addresses and hostnames a sandbox can reach, see what was blocked, and add headers to outbound requests.
---

A network policy controls where a sandbox can connect. Use it to block the internet, allow only some hosts, or add headers to requests to one host.

A new sandbox has no policy, so it can reach the whole internet. Edit the policy in the **Network** tab of a sandbox in the [dashboard](https://www.platinum.dev/dashboard#sandboxes). To send web traffic out through a home-network IP address, see [Residential proxy](residential-proxy.md).

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create(
  { cpu: 1, network: { allowOut: ["example.com"], denyOut: ({ allTraffic }) => [allTraffic] } },
  { waitForRunning: true },
);

const r = await sbx.runCode("import urllib.request as u; print(u.urlopen('https://example.com').status)");
console.log(r.stdout); // "200\n". Any other host fails.

await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(
    cpu=1,
    network={"allow_out": ["example.com"], "deny_out": lambda ctx: [ctx.all_traffic]},
    wait_for_running=True,
)

r = sbx.run_code("import urllib.request as u; print(u.urlopen('https://example.com').status)")
print(r.stdout)  # "200\n". Any other host fails.

sbx.delete()
```

`denyOut` blocks everything, and `allowOut` lets `example.com` through. The policy is in force before the sandbox sends its first packet.

## Choose a policy

| | Open (default) | No internet | Allow-list | Block-list |
| --- | --- | --- | --- | --- |
| Set with | nothing | `allowInternetAccess: false` | `allowOut` plus `denyOut: ["0.0.0.0/0"]` | `denyOut` with addresses |
| Reaches | Everything | Nothing | Only the listed hosts and addresses | Everything but the listed addresses |
| Takes hostnames | | | Yes | No: addresses only |

### Block internet access

Block every outbound connection by passing `allowInternetAccess: false`. It is the same policy as `denyOut: ["0.0.0.0/0"]`.

```ts
const sbx = await client.sandboxes.create({ allowInternetAccess: false }, { waitForRunning: true });
```
```python
sbx = client.sandboxes.create(allow_internet_access=False, wait_for_running=True)
```
```bash
pt sandbox network $ID --no-internet
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"allow_internet_access": false}'
```

## Allow only some destinations

Allow some destinations by listing them in `allowOut` and denying all other traffic.

```ts
await sbx.updateNetwork({
  allowOut: ["api.example.com", "*.github.com", "8.8.8.8"],
  denyOut: ({ allTraffic }) => [allTraffic],
});
```
```python
sbx.update_network({
    "allow_out": ["api.example.com", "*.github.com", "8.8.8.8"],
    "deny_out": lambda ctx: [ctx.all_traffic],
})
```
```bash
pt sandbox network $ID --allow-out 'api.example.com,*.github.com,8.8.8.8' --deny-out all
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"allow_out": ["api.example.com", "*.github.com", "8.8.8.8"], "deny_out": ["0.0.0.0/0"]}'
# {"ok":true,"allow_internet_access":false,"allow_out":["8.8.8.8/32","api.example.com","*.github.com"],"deny_out":["0.0.0.0/0"],…,"pending":false}
```

`allowOut` takes IPv4 addresses, IPv4 CIDR blocks, hostnames and `*.` wildcards. `denyOut` takes addresses only. A hostname in `allowOut` needs `0.0.0.0/0` in `denyOut`. An address allow wins over an address deny.

### How hostnames match

- `*.github.com` matches every name under `github.com`, such as `api.github.com`, but not `github.com` itself.
- Hostnames must be ASCII. Write an international name in punycode.
- Platinum reads the name from TLS on port 443 and from the `Host` header on port 80. Other ports are checked by address only.
- Platinum resolves an allowed name itself and connects to that address. A sandbox cannot reach another address by claiming an allowed name.
- A redirect to another host is a new connection, and it needs its own entry.

### DNS under an allow-list

With `0.0.0.0/0` in `denyOut`, the host answers every DNS query the sandbox sends:

- An allowed name gets its public IPv4 addresses, with a 30-second TTL. A name that resolves to a private address gets none.
- Every other name gets `REFUSED` and is never sent on. DNS cannot carry data out of the sandbox. [AI agent security](/blog/ai-agent-security-sandbox#test-dns-as-well-as-http) shows a probe of this.
- IPv6 is refused.
- A policy with addresses only resolves no names. Connect to its addresses by IP.

## Change the policy later

Replace the policy by passing the complete new one. It does not merge: send every rule you want to keep. An empty policy opens all traffic again.

1. In the [dashboard](https://www.platinum.dev/dashboard#sandboxes), open **Sandboxes**, select the sandbox, and open the **Network** tab.
2. Use **block all** or **allow all**, or edit **Reachable** and **Blocked**.
3. Click **Apply**.

```ts
await sbx.updateNetwork({ denyOut: ["8.8.8.8"] });
const current = await sbx.getNetwork();
await sbx.updateNetwork({}); // open again
```
```python
sbx.update_network({"deny_out": ["8.8.8.8"]})
current = sbx.get_network()
sbx.update_network({})  # open again
```
```bash
pt sandbox network $ID --deny-out 8.8.8.8
pt sandbox network $ID --show
pt sandbox network $ID          # no flags: open again
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" -d '{"deny_out": ["8.8.8.8"]}'
curl "$PT_API_URL/v1/sandboxes/$ID/network" -H "Authorization: Bearer $PT_TOKEN"
```

The policy survives a stop and a start, and a clone or fork starts with it. What happens depends on the sandbox state:

| State | Result |
| --- | --- |
| `running` | Applied at once. `pending: false` |
| `stopped`, `archived`, `failed-start` | Stored, `pending: true`. The next start applies it before the first packet |
| Any state in between, such as `starting` or `stopping` | Refused, and nothing is stored. Send it again |

A policy that cannot be enforced is refused whole, and the old policy stays.

## See blocked connections

List what the policy refused by reading the blocked connections, newest first.

```ts
const blocked = await sbx.getBlockedConnections();
```
```python
blocked = sbx.get_blocked_connections()
```
```bash
pt sandbox network $ID --blocked
```
```curl
curl "$PT_API_URL/v1/sandboxes/$ID/network/blocked" -H "Authorization: Bearer $PT_TOKEN"
```
```json
{
  "sandbox_id": "sbx_…", "live": true, "state": "running", "capacity": 200, "evicted": 0, "firewall_recording": true,
  "entries": [
    { "destination": "example.org", "port": 53, "protocol": "dns", "via": "dns", "count": 12,
      "first_seen": "2026-12-03T18:11:30.288Z", "last_seen": "2026-12-03T18:11:30.668Z" },
    { "destination": "1.1.1.1", "port": 80, "protocol": "tcp", "via": "proxy", "count": 1,
      "first_seen": "2026-12-03T18:11:30.352Z", "last_seen": "2026-12-03T18:11:30.352Z" }
  ]
}
```

| `via` | What was refused |
| --- | --- |
| `proxy` | A request on port 80 or 443, by its host name or address |
| `firewall` | A packet to a refused address, at most 10 records a second per rule |
| `dns` | A name lookup under an allow-list |

Entries group by destination, port and protocol. A sandbox keeps 200, and `evicted` counts the oldest ones dropped. No path, header or body is recorded. The list is kept only while the sandbox runs: a sandbox that is not running answers `live: false` with no entries.

### Recognise a blocked connection

A blocked HTTP request gets `403` with the header `X-Platinum-Egress: blocked`. A blocked HTTPS connection closes without a TLS handshake. A blocked name does not resolve. A blocked TCP connection can look open at first, because the host accepts it before it reads the name.

## Add headers to outbound requests

Add headers to every request to one host by passing a rule for that host.

> **Warning:** A rule grants no access. Under an allow-list, also list the host in `allowOut`.

```ts
await sbx.updateNetwork({
  rules: { "api.example.com": [{ transform: { headers: { "X-Tenant": "acme" } } }] },
});
```
```python
sbx.update_network({
    "rules": {"api.example.com": [{"transform": {"headers": {"X-Tenant": "acme"}}}]},
})
```
```bash
pt sandbox network $ID --header 'api.example.com:X-Tenant:acme'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"rules": {"api.example.com": [{"transform": {"headers": {"X-Tenant": "acme"}}}]}}'
```

For a host with a rule, Platinum ends TLS with a certificate authority made for that sandbox alone, and the sandbox trusts it. It checks the real server's certificate on the way out. Hosts without a rule pass through untouched.

A rule cannot set `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `Keep-Alive`, `TE`, `Trailer`, `Expect` or the `Proxy-` headers. Header values can be read back, so do not put a credential in one.

### Use a secret instead

Attach a [secret](secrets.md) to send a credential. Its value is never returned, and it goes out on port 443 only. Attaching a secret does not replace your policy:

| Your policy | After you attach a secret |
| --- | --- |
| Open | Everything stays reachable. Only the secret's hosts get the credential |
| Allow-list | The secret's hosts become reachable. Everything else stays blocked |
| Block-list | Your rules stay. An address deny still blocks a secret host |

Credential headers work with HTTP/1.1 on port 443. They do not work with HTTP/2, HTTP/3, gRPC, client certificates or certificate pinning.

## Set an address policy (original API)

`setEgressPolicy` filters by CIDR only. It is stored as the same policy as above.

```ts
await sbx.setEgressPolicy({ mode: "allow", cidrs: ["10.0.0.0/8", "169.254.169.254/32"] });
```
```python
sbx.set_egress_policy("allow", ["10.0.0.0/8", "169.254.169.254/32"])
```
```bash
pt sandbox egress $ID --mode allow --cidrs 10.0.0.0/8,169.254.169.254/32
pt sandbox egress-clear $ID   # open again
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/egress-policy" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"mode": "allow", "cidrs": ["10.0.0.0/8", "169.254.169.254/32"]}'
# {"ok":true,"mode":"allow","cidrs":["10.0.0.0/8","169.254.169.254/32"]}
```

The mode names what happens to everything not listed:

| `mode` | Listed CIDRs | Everything else |
| --- | --- | --- |
| `allow` | Blocked | Allowed |
| `deny` | Allowed | Blocked |

Block all traffic with `{"mode": "deny", "cidrs": []}`.

## Limits

| Limit | Value |
| --- | --- |
| `allowOut`, `denyOut` | 64 entries each |
| Hostname | 253 characters |
| Hosts with header rules | 32 |
| Headers per host | 16. Name up to 64 characters, value up to 1024 |
| Whole `network` object | 8 KiB |
| Blocked-connection entries | 200 per sandbox |

## Errors

| Status | `code` | Cause |
| --- | --- | --- |
| `400` | `network_policy_invalid` | The policy is not valid, such as a hostname in `allowOut` without `0.0.0.0/0` in `denyOut`. |
| `409` | `sandbox_not_running` | The sandbox is between states, such as `starting`. Nothing is stored. Send it again. |
| `500` | `network_apply_failed` | The policy could not be enforced. The old policy stays. |
| `504` | `blocked_read_timeout` | The blocked-connection list did not arrive within 5 s. |

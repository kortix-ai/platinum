---
icon: Globe
title: Networking & ports
description: Expose sandbox ports with signed preview URLs or as raw TCP, revoke access, and filter outbound traffic per sandbox.
---

Networking controls traffic in and out of a sandbox. Expose HTTP ports through signed preview URLs and other TCP services on a public port. Filter outbound traffic per sandbox by address or hostname, and add headers to outbound requests.

## Expose ports at create

`expose` accepts up to 8 ports. Ports open when the sandbox reaches `running`.

```ts
const sbx = await client.sandboxes.create(
  { expose: [{ port: 8000 }, { port: 3000, public: true }] },
  { waitForRunning: true },
);
sbx.exposedUrl(8000);
```

```python
sbx = client.sandboxes.create(
    expose=[{"port": 8000}, {"port": 3000, "public": True}],
    wait_for_running=True,
)
sbx.exposed_url(8000)
```

```bash
# no create flag in the CLI — expose after create: pt sandbox expose <id> <port>
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-base", "expose": [{"port": 8000}, {"port": 3000, "public": true}]}'
```

## Expose a port after create

The sandbox must be `running`.

```ts
const { url, token } = await sbx.expose(8000, { ttlSeconds: 3600 });
```

```python
res = sbx.expose(8000, ttl_seconds=3600)
print(res["url"])
```

```bash
pt sandbox expose $ID 8000
# open the preview URL in your browser:
pt sandbox open $ID 8000
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 8000, "ttl_seconds": 3600}'
```

The response carries the preview `url`. For private exposures, it also carries the `token`.

| Rule | Behavior |
|---|---|
| Default token TTL | 1 day |
| `public: true` | Drops the token; anyone with the URL can reach the port |
| Re-expose a port | Mints a fresh token with a new expiry |

## Serve a preview from the default template

`pt-base` has Python, so `http.server` is enough to try a preview. Start it as a [managed process](processes.md), because `exec` ends the processes it started when the call returns.

```ts
await sbx.process.start({ cmd: ["python3", "-m", "http.server", "8000"] });
const { url } = await sbx.expose(8000);
console.log(url);
```

```python
sbx.process.start(["python3", "-m", "http.server", "8000"])
res = sbx.expose(8000)
print(res["url"])
```

```bash
pt api POST /v1/sandboxes/$ID/processes -d '{"cmd":["python3","-m","http.server","8000"]}'
pt sandbox expose $ID 8000
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/processes" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["python3","-m","http.server","8000"]}'
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"port": 8000}'
```

A private exposure's `url` already includes its token, so open it directly.

Run any server behind a preview URL the same way: a managed process outlives the call, keeps its output to read later, and stops by handle.

## Use preview URLs

```
https://<port>-<sbxid-short>.sbx.platinum.dev/<path>?t=<hmac>
```

- `<sbxid-short>` is the lowercase ULID tail of `sbx_<ULID>`. Drop the `sbx_` prefix.
- Private exposures need the token, as `?t=` or the `x-pt-preview-token` header (the Daytona SDKs' `x-daytona-preview-token` works too). Public exposures need none.
- The proxy passes WebSocket upgrades end-to-end. A message from the client to your app may be up to 8 MiB, and one from your app to the client up to 128 MiB; past either the connection is closed. A sandbox takes up to 1024 open preview WebSockets, and one client address up to 256 across all previews; past either, the upgrade is answered `503` with `retry-after`.
- Your app has 100 seconds from the last byte of a request to start its response (the status line and headers). Past that the proxy answers `504` with `response-header-timeout`. Once a response has started, it may go 100 seconds without sending a byte before the proxy closes it. To keep a longer answer open, stream it: send headers first, then the body as it is ready, with a keepalive (an SSE comment, say) inside every 100 seconds.
- A request to a `stopped` or `archived` sandbox auto-resumes it, then forwards the request. The token is checked first, so a request without a valid token never starts a sandbox. A sandbox created with `auto_resume: false` is not started; see [Auto-resume](sandboxes.md#auto-resume).

## Expose a raw TCP port

Use `protocol: "tcp"` for a service that does not speak HTTP: a game server, a database, SSH. The response gives a `host` and a `public_port` to connect to.

```ts
const { host, public_port } = await sbx.expose(25565, { protocol: "tcp" });
// a Minecraft client joins host:public_port
```

```python
res = sbx.expose(25565, protocol="tcp")
print(f'{res["host"]}:{res["public_port"]}')
```

```bash
pt sandbox expose $ID 25565 --tcp
# 25565-01k0abc….eu-west.sbx.platinum.dev:20001
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 25565, "protocol": "tcp"}'
# {"port":25565,"protocol":"tcp","public":true,"host":"25565-01k0abc….eu-west.sbx.platinum.dev","public_port":20001,"url":"tcp://25565-01k0abc….eu-west.sbx.platinum.dev:20001",…}
```

`expose: [{ port: 25565, protocol: "tcp" }]` works at create too.

For a server that understands the HAProxy PROXY protocol (Paper with `proxies.proxy-protocol: true`, Velocity with `haproxy-protocol = true`), add `proxy_protocol: true` (`--proxy-protocol` in the CLI). Bans, logs and connection throttles then see each player's address. A server that does not expect the line rejects the connection, so leave it off for vanilla.

Warning: a TCP port is public. Anyone who knows the address can connect, so the service must do its own authentication. `public: false` with `protocol: "tcp"` is refused with `400`.

#### Direct to the host (`direct: true`)

The region address goes through the control plane: player → control plane → host → guest. For a latency-sensitive client such as a game, add `direct: true` (`--direct` in the CLI). The same `public_port` then also opens on the host that runs the sandbox, and the response carries `direct_host` and `direct_url`:

```bash
pt sandbox expose $ID 25565 --tcp --direct
# 25565-01k0abc….eu-west.sbx.platinum.dev:20001
# 203.0.113.10:20001  (direct, follows the host)
```

A direct connection is one hop: the host's edge accepts it and connects to the guest, with no control plane and no WebSocket in the byte path, so a player sees the round trip to the host only. It keeps every other rule below (auto-resume, `proxy_protocol`, the connection caps, activity and metering). It also keeps working through a control-plane outage, because the host serves the last bindings it received.

The direct address belongs to the host. If the sandbox moves to another host (a drain, a cold migration), the direct address changes and the old one stops answering; the region address does not change. Re-expose (or read the exposure again) after a move, and keep the region address as the fallback for clients that cannot follow.

| Rule | Behavior |
|---|---|
| Address | `<port>-<sbxid-short>.<region>.sbx.platinum.dev:<public_port>`. The name resolves to the region's control plane. |
| `public_port` | A random free port from the region's range. Re-exposing the same port keeps it. |
| Client address | The guest sees the host's address. Set `proxy_protocol: true` to receive a PROXY v1 line with the player's address first. |
| `direct: true` | Also open `public_port` on the sandbox's host (`direct_url`). One hop; changes if the sandbox moves to another host. |
| Limits | 8 tcp exposures per sandbox, 32 per organization per region. 256 open connections per port, 64 of them from one address. |
| Stopped sandbox | A new connection auto-resumes it, unless `auto_resume` is `false` |
| Unexpose | Closes the port and every open connection on it |
| UDP | Not supported. Bedrock Edition and other UDP games cannot be exposed. |
| Platform deploys | An open connection can drop; clients reconnect to the same address |

### Run a Minecraft server

Build a template once. Its entrypoint starts the server on every boot, so a player who wakes a stopped sandbox also starts the server again.

```bash
cat > minecraft.json <<'EOF'
{
  "name": "minecraft",
  "base_image": "docker.io/library/eclipse-temurin:25-jre-noble",
  "default_cpu": 2,
  "default_ram_mb": 4096,
  "default_disk_gb": 10,
  "size_mb": 2048,
  "steps": [{"op": "run", "cmd": "apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* && mkdir -p /srv/mc && cd /srv/mc && curl -fsSLo server.jar https://piston-data.mojang.com/v1/objects/33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c/server.jar && echo eula=true > eula.txt && printf 'motd=Minecraft on Platinum\\nonline-mode=true\\nwhite-list=false\\nenforce-whitelist=false\\nview-distance=10\\n' > server.properties"}],
  "entrypoint": "sh -c 'cd /srv/mc && exec /opt/java/openjdk/bin/java -Xmx3G -jar server.jar nogui'"
}
EOF
pt api POST /v1/templates/from-spec -d @minecraft.json
```

When the template is `ready`, start a server and publish it:

```bash
SBX=$(pt sandbox create -t minecraft -q)
pt sandbox expose $SBX 25565 --tcp
```

The server is ready about 12 s after boot. Add the printed `host:port` as a server in Minecraft: Java Edition. The jar above is 26.3, which needs Java 25. `online-mode=true` checks each player's Minecraft account; `white-list=false` lets any account join, so turn the whitelist on (`/whitelist on`) for a private server. Take another version's server jar from its entry in Mojang's version manifest.

## Revoke one token

Revoke a leaked token without removing the exposure.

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
  -d '{"token": "<the t= value>", "reason": "leaked"}'
```

## Unexpose a port

Warning: unexpose kills every token ever minted for the port. Tokens stay dead after a later re-expose.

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
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/expose/8000" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Block internet access

Set `allowInternetAccess` to `false` at create. The policy applies to the sandbox interface before the sandbox boots. A blocked sandbox never has a route out.

```ts
const sbx = await client.sandboxes.create(
  { allowInternetAccess: false },
  { waitForRunning: true },
);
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
  -d '{"template": "pt-base", "allow_internet_access": false}'
```

`allowInternetAccess: false` is the same policy as `denyOut: ["0.0.0.0/0"]`.

## Allow only some destinations

`allowOut` accepts IPv4 addresses, IPv4 CIDR blocks, hostnames and `*.` wildcards. `denyOut` accepts addresses only.

Explicit address allows take first precedence. Explicit address denies beat hostname rules. A hostname rule beats only the catch-all default deny.

Warning: a hostname allow-list needs `denyOut` to block everything else. The API rejects the combination without it.

Use the literal `0.0.0.0/0` as the default-deny marker. Combining narrower blocks does not enable hostname exceptions.

```ts
const sbx = await client.sandboxes.create({
  network: {
    allowOut: ["api.example.com", "*.github.com", "8.8.8.8"],
    denyOut: ({ allTraffic }) => [allTraffic],
  },
});
```

```python
sbx = client.sandboxes.create(network={
    "allow_out": ["api.example.com", "*.github.com", "8.8.8.8"],
    "deny_out": lambda ctx: [ctx.all_traffic],
})
```

```bash
pt sandbox network $ID --allow-out api.example.com,*.github.com,8.8.8.8 --deny-out all
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"allow_out": ["api.example.com", "*.github.com", "8.8.8.8"], "deny_out": ["0.0.0.0/0"]}'
```

`*.github.com` matches any subdomain of `github.com`. It does not match `github.com` itself.

A hostname rule admits only the names it matches. A redirect to another host is a new connection that needs its own rule. For example, `https://s3.amazonaws.com/` redirects to `aws.amazon.com`, and `https://raw.githubusercontent.com/` redirects to `github.com`. A client that follows redirects reports the blocked hop as a failure of the first URL.

Platinum reads the hostname from the TLS server name on port 443 and the `Host` header on port 80. A request made by IP address is filtered by address. Traffic on other ports is filtered by address only.

Platinum checks a TLS connection once, by the server name in its first message. Requests inside an admitted connection are not checked again, even for another hostname. A host with a header rule is the exception: each request must name that host. A client using Encrypted Client Hello is checked by the outer name it sends.

Platinum resolves an allowed hostname itself and connects to that result. A sandbox cannot reach a different address by claiming an allowed name.

Under a policy that is not default-deny, a hostname on ports 80 and 443 that an explicit deny refuses is still allowed when it resolves to an allowed address. Platinum then connects to that address. Under default-deny, Platinum never resolves a refused name: that lookup would be a DNS channel out of the sandbox.

### DNS under a default-deny policy

When `denyOut` holds `0.0.0.0/0`, every DNS query the sandbox sends on port 53, UDP or TCP, to any address, is answered by the host's resolver, not by the address the sandbox chose:

- A name that matches a hostname rule (exact, or `*.example.com` for the names under it) gets its IPv4 addresses. Only public addresses are returned, plus addresses inside an explicit address allow. A name that resolves to a private, loopback, link-local or CGNAT address gets no address (no DNS rebinding). The answer's TTL is 30 seconds, and Platinum dials the same cached result when the sandbox connects to that name.
- Other query types for an allowed name (`AAAA`, `TXT`, `MX`, ...) get an empty answer. IPv6 is refused under a restrictive policy.
- Every other name gets `REFUSED`, and is listed in [blocked connections](#see-blocked-connections) with `"protocol": "dns"`. A refused name is never sent to any resolver, so DNS cannot carry data out of the sandbox (no DNS tunnelling).
- A policy with address allows only (`allowOut: ["8.8.8.8"]`, no hostname) resolves no name. Connect to its addresses by IP; that works directly.

A policy without `0.0.0.0/0` in `denyOut` restricts no name, so its DNS goes to the sandbox's own resolvers as before.

### When a policy cannot be enforced

A restrictive policy is refused rather than installed in part. The start fails, or a live update answers `500 network_apply_failed`, when the host cannot enforce it: its source-address anti-spoof is not active for the sandbox's interface, nftables refuses the rules, or the egress proxy or the resolver cannot listen. The previous policy stays in force on a refused live update. See [SECURITY.md](../SECURITY.md) for the host-side details.

## Combine secrets with network access

Secret routing and network access are independent. A binding adds an exact credential route without replacing the user-owned network policy.

| Network access | Result after attaching a secret |
|---|---|
| Open | Every destination remains reachable. Only the secret's exact HTTPS hosts receive the credential. |
| Restricted | The secret's exact hosts become reachable. Every other destination remains blocked. |
| Custom | Existing rules remain active. Explicit address denies still block matching secret destinations. |

Removing the final binding removes only its managed routes. It restores the exact user-owned network policy.

Restricted access limits where authenticated data can move. It does not prevent the sandbox from using the credential against an approved service.

Warning: credential transforms support HTTP/1.1 over TCP port 443. They do not support QUIC, HTTP/3, HTTP/2, gRPC, ECH, mTLS, or certificate pinning.

Unrelated passthrough traffic can still use every protocol allowed by the network policy.

## Update the policy on a running sandbox

`updateNetwork` replaces the whole policy. It does not merge. An empty object clears every rule.

```ts
await sbx.updateNetwork({ denyOut: ["8.8.8.8"] });
await sbx.updateNetwork({});
```

```python
sbx.update_network({"deny_out": ["8.8.8.8"]})
sbx.update_network({})
```

```bash
pt sandbox network $ID --deny-out 8.8.8.8
pt sandbox network $ID --show
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/network" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"deny_out": ["8.8.8.8"]}'
```

The policy survives stop and start, and a clone or fork of the sandbox starts with it. Read it back with `GET /v1/sandboxes/$ID/network`.

## Change the policy of a stopped sandbox

`POST /v1/sandboxes/$ID/network` also works when the sandbox is not running. The request is validated the same way. The policy is stored, and the next start applies it to the sandbox's network interface before the guest sends its first packet. The response is the usual policy view with `"pending": true` and `"applied_at": null`. `GET /v1/sandboxes/$ID/network` reports the same until a start applies it. Then `pending` is `false` and `applied_at` is the time the host confirmed it.

```json
{ "ok": true, "allow_internet_access": false, "allow_out": [], "deny_out": ["0.0.0.0/0"], "applied_at": null, "pending": true, "...": "..." }
```

| State | `POST /v1/sandboxes/$ID/network` |
| --- | --- |
| `running` | Applied by the host, then stored. `200`, `pending: false`. |
| `stopped`, `archived`, `failed-start` | Stored. `200`, `pending: true`. The next start, resume, unarchive or restore applies it. |
| `provisioning`, `starting`, `resuming`, `restoring`, `migrating`, `stopping`, `archiving`, `unarchiving` | `409 sandbox_not_running` with `"retryable": true` and the current `state`. Nothing is stored. Repeat the request when the state settles. |
| deleted | `404 sandbox_not_found`. |

A start and a policy update for the same sandbox are ordered by the database. Either the update is stored first and the start applies it, or the start wins and the update answers `409` with `retryable: true`. An update is never stored without the next boot applying it. The CLI prints `pending: applies at next start` when the policy is stored.

## See blocked connections

`GET /v1/sandboxes/$ID/network/blocked` lists the outbound connections the sandbox's policy denied, newest first. It takes the same credentials as `GET /v1/sandboxes/$ID/network`.

```ts
const { live, entries } = await sbx.getBlockedConnections();
```

```python
r = sbx.get_blocked_connections()
```

```bash
pt sandbox network $ID --blocked          # a table
pt sandbox network $ID --blocked -o json  # the API answer
```

```json
{
  "sandbox_id": "sbx_…", "live": true, "state": "running", "capacity": 200, "evicted": 0, "firewall_recording": true,
  "entries": [
    { "destination": "blocked.example", "port": 443, "protocol": "tcp", "via": "proxy", "count": 3,
      "first_seen": "2026-11-30T10:00:00.000Z", "last_seen": "2026-11-30T10:02:11.000Z" },
    { "destination": "203.0.113.7", "port": 5432, "protocol": "tcp", "via": "firewall", "count": 12,
      "first_seen": "2026-11-30T10:00:03.000Z", "last_seen": "2026-11-30T10:01:40.000Z" }
  ]
}
```

What is recorded, per `via`:

- `proxy`: a request the egress proxy refused on port 80 or 443, by its TLS SNI or HTTP `Host` name.
- `firewall`: a packet the sandbox's firewall dropped, by destination IPv4 or IPv6 address, port and protocol (`tcp`, `udp`, `icmp`, `icmpv6`, `other`). At most 10 records per second per deny rule, with a burst of 20, so a flood cannot load the host. `count` counts the recorded drops, not every dropped packet. `"firewall_recording": false` means this host cannot record firewall drops; they are still enforced.
- `dns`: a name the host resolver refused because the policy does not allow it (`protocol: "dns"`, `port: 53`). Only a default-deny policy has its DNS answered by the host resolver.

Entries are aggregated per destination, port and protocol, with `count`, `first_seen` and `last_seen`. A sandbox keeps at most 200 entries. When it is full, the least recently seen entry is evicted and `evicted` counts it. Nothing else is recorded: never a URL path, a header, a body or a query string.

The list lives in the memory of the host-agent that runs the sandbox. It is cleared when the sandbox's network interface is created again (start, resume, restore, migrate) and when the host-agent restarts. A sandbox that is not running answers `"live": false, "reason": "sandbox_not_running"` with no entries. A host that predates this feature answers `"live": false, "reason": "host_unsupported"`. `504 blocked_read_timeout` means the host did not answer within 5 seconds.

## Exit through a residential IP

A residential proxy sends the sandbox's web traffic (ports 80 and 443) out through a home-network IP address instead of the datacenter address. Use it when a site blocks or challenges datacenter traffic. Each sandbox gets its own exit IP and keeps it while that home connection stays online. When the connection drops, the sandbox moves to another residential IP (in the same country, when you set one). A request made during the switch can fail; it never leaves through the datacenter address. If the residential provider itself goes down, the sandbox moves to another provider when one is available, which also gives it a new exit IP. A short blip does not move it, and it does not move back when the first provider recovers.

[Browsers](browsers.md#one-exit-ip-per-profile) started from one saved profile share one exit IP for each country. They keep it while the provider keeps it. The provider can replace it, on average after days. Two browsers from one profile running at once share the IP.

The residential proxy is available after your org has [bought credits](billing.md#add-credits). Trial and promotional credit do not count. Until then, a request that turns it on gets `402` with code `residential_proxy_requires_payment`. When the platform's residential traffic for the month reaches its limit, a request that turns it on gets `503` with code `residential_proxy_budget_exhausted`, and residential sandboxes fail their web connections closed until the limit is lifted. They never fall back to the datacenter address.

Warning: `updateNetwork`, `update_network`, and `pt sandbox network` replace the whole policy. Sending only the residential proxy removes your allow, deny, and header rules. An update without it turns the proxy off. Read the policy with `pt sandbox network $ID --show`, then send all of it in one call.

```ts
const sbx = await client.sandboxes.create({ network: { residentialProxy: true } });
await sbx.updateNetwork({ residentialProxy: { country: "us" } });
```

```python
sbx = client.sandboxes.create(network={"residential_proxy": True})
sbx.update_network({"residential_proxy": {"country": "us"}})
```

```bash
pt sandbox create --residential-proxy on
pt sandbox network $ID --residential-proxy us
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-base", "network": {"residential_proxy": {"country": "us"}}}'
```

| Option | Meaning |
|---|---|
| `true` | On. The exit can be in any country. |
| `country` | ISO 3166-1 alpha-2 code of the exit country, for example `us` or `de`. The United Kingdom is `gb`; `uk` is refused. |
| `bypass` | Hosts that connect directly, exact or `*.wildcard`. Common package registries, GitHub and `*.platinum.dev` always connect directly. |
| `false` | Off. |

While it is on, the sandbox's UDP traffic is dropped, except DNS. Browsers fall back from HTTP/3 to TCP, and WebRTC cannot reveal the datacenter address. Traffic on other TCP ports leaves from the datacenter address.

Traffic through the proxy is billed per GiB, in both directions, as **Residential proxy** on the [usage page](billing.md). If the org runs out of credits or has every purchase refunded, new web connections fail within 5 minutes. Connections that are already open keep working until they close or the sandbox [stops](billing.md#zero-balance). No connection falls back to the datacenter address.

## Add headers to outbound requests

A rule injects headers into requests to one host. Register rules under `network.rules`.

Warning: a rule grants no access. List the host in `allowOut` as well when you also block other traffic.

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

Platinum terminates TLS for a host that has a rule. Header injection into HTTPS is impossible otherwise. Platinum generates a certificate authority for that sandbox alone, trusts it inside the sandbox, and verifies the origin certificate on the outbound connection. Every host without a rule passes through untouched.

Headers that control message framing are rejected. That list covers `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `Keep-Alive`, `TE`, `Trailer`, `Expect` and the `Proxy-` headers.

A rule's header values are part of the sandbox's policy, and readable back with `GET /v1/sandboxes/$ID/network`. For a credential, use a [secret](secrets.md) instead: the value is encrypted, is never returned by any endpoint, and is written into the header by the proxy on port 443 only. A rule carrying a secret is refused on port 80 with `426 Upgrade Required` rather than sent in the clear. A rule of your own static values, like the `X-Tenant` above, applies on either port.

## Understand a blocked connection

A blocked TCP connection can still look open inside the sandbox. Platinum accepts the connection before it reads the destination hostname.

Check for an application-level response instead. A blocked HTTP request returns `403` with the header `X-Platinum-Egress: blocked`. A blocked HTTPS connection closes without a TLS handshake.

## Set an address policy (original API)

`setEgressPolicy` filters by CIDR only. It remains supported and maps onto the same enforcement.

Source-address spoofing does not evade the policy on an IPv4 address. The host's anti-spoof rules drop every frame whose source IPv4 or MAC address is not the one its interface was given (see [SECURITY.md](../SECURITY.md), "Cross-tenant traffic on the bridge"). Anti-spoof stays armed for every bound interface; only an unbound port (a VM the agent could not re-adopt) is exempt, and a restrictive policy is refused on an interface that is not covered. Anti-spoof is IPv4 only, and a sandbox with a restrictive policy has its IPv6 refused.

`169.254.0.0/16` (and its IPv6 equivalents) is handled host-wide on the forward path, before any per-sandbox policy is evaluated. Unlike the per-sandbox rules, that guard matches on destination only, so it cannot be evaded by spoofing the source address. Keeping `169.254.169.254/32` in your own policy is harmless and still recommended as defense in depth. Operators can extend the host-wide list with `PT_EGRESS_BLOCK_CIDRS` in `/etc/platinum/host.env` (comma-separated CIDRs): worth adding `168.63.129.16/32` on Azure and `100.100.100.200/32` on Alibaba, since those are ordinary routable addresses the link-local range does not cover.

```ts
await sbx.setEgressPolicy({ mode: "allow", cidrs: ["10.0.0.0/8", "169.254.169.254/32"] });
```

```python
sbx.set_egress_policy("allow", ["10.0.0.0/8", "169.254.169.254/32"])
```

```bash
pt sandbox egress $ID --mode allow --cidrs 10.0.0.0/8,169.254.169.254/32
# clear it (allow all outbound again):
pt sandbox egress-clear $ID
```

```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/egress-policy" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"mode": "allow", "cidrs": ["10.0.0.0/8", "169.254.169.254/32"]}'
```

The mode names the default verdict, not the list's role.

| `mode` | Listed CIDRs | Everything else |
|---|---|---|
| `allow` | dropped | accepted |
| `deny` | accepted | dropped |

Block all egress with `{"mode":"deny","cidrs":[]}` or `{"mode":"allow","cidrs":["0.0.0.0/0"]}`.

## Know what is reachable

From inside a sandbox:

| Destination | Reachable? |
|---|---|
| Internet | Yes, subject to the network policy |
| Own ports, via `127.0.0.1` | Yes |

## Use the dashboard

The [sandbox detail view](https://www.platinum.dev/dashboard#sandboxes) has a **Ports** tab. Expose, unexpose, and copy preview URLs there.\n\nThe same view has a **network** panel. Edit the reachable and blocked lists, add request headers, and read one sentence describing what the policy does. Changes apply immediately without a restart.

## See also

- **[Templates](templates.md)** — bake services into the rootfs that start on boot
- **[Snapshots](snapshots.md)** — exposed ports survive stop and resume
- **[AI agent security](/blog/ai-agent-security-sandbox)** — an egress allowlist with isolation and secrets, tested
- **[API reference](/docs/api)** — full request and response schemas

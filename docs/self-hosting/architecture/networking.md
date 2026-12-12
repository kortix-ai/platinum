---
icon: ShareNetwork
title: Networking
description: How sandboxes reach the internet, how they are kept apart, and how the control plane reaches a sandbox.
---

Each sandbox host has one private bridge. Every sandbox gets its own TAP device on it, with NAT to the internet. Exec and file calls never use that network: they travel over vsock.

## Know the host network

The installer creates the bridge and NAT. The `platinum-network` unit recreates them at every boot.

| Piece | Value |
|---|---|
| Bridge | `pt-br0` |
| Sandbox subnet | `10.42.0.0/16`. Keep it unused on your network. |
| Gateway | `10.42.0.1` on the bridge |
| NAT | nftables table `inet platinum_nat`, masquerade on the default-route interface |

Each sandbox gets one address in `10.42.0.0/16` and a TAP device on `pt-br0`. The in-VM agent sets up `eth0` from the kernel command line, with no DHCP.

## Keep sandboxes apart

The host agent installs nftables rules that keep sandboxes apart.

| Rule | What it stops |
|---|---|
| Cross-sandbox drop on the bridge | Traffic from one sandbox's TAP to another's. Always on. |
| Cross-sandbox drop at the gateway | Traffic a sandbox routes back through the gateway to another sandbox. Always on. |
| Anti-spoof sets per TAP | A sandbox that sends from an IP or MAC that is not its own. Enforced when `PT_L2_ISOLATION=enforce`, which the installer writes into `host.env`. |
| Guest input rules | A sandbox that reaches host services outside a short allowlist. |

To inspect them on a host, run `sudo nft list ruleset`.

## Guard the metadata endpoints

The `guard` chain in `inet platinum_filter` matches sandbox traffic to link-local and loopback ranges. These include `169.254.0.0/16`, `fe80::/10` and `127.0.0.0/8`. The installer sets it up, and the host agent applies it again every 60 seconds.

| `PT_EGRESS_GUARD_MODE` | Effect |
|---|---|
| `reject` (default) | Refuses at once, so a probe fails fast. Any value it does not know also means `reject`. |
| `drop` | Drops the traffic. |
| `counter` | Counts the traffic and lets it pass. |

`PT_EGRESS_GUARD=off` stops the host agent from applying the guard. The host's own traffic does not pass this chain. Set these in `/etc/platinum/host.env`, then restart `platinum-host-agent`.

## Refuse outbound mail

The same chain refuses a sandbox's TCP connections to port 25, over IPv4 and IPv6, with a TCP reset. This keeps the host's address off mail blocklists.

- Ports 465 and 587 stay open.
- The rule matches traffic that a sandbox starts. A mail server you expose from a sandbox still receives connections.
- `PT_GUEST_SMTP=allow` in a host's `host.env` turns the refusal off on that host.

## Control egress per sandbox

Set a policy when you create a sandbox, or later with `POST /v1/sandboxes/:id/network`. The host enforces it on the sandbox's TAP.

| Field | Meaning |
|---|---|
| `allow_internet_access` | `false` cuts the sandbox off from the internet. |
| `allow_out` | CIDRs or domains the sandbox may reach. |
| `deny_out` | CIDRs or domains the sandbox may not reach. |
| `rules` | Changes applied to outbound requests for one destination. |

- **CIDR rules** stay in nftables. No proxy is in the path.
- **Domain rules** send TCP `80` and `443` to the host's egress proxy on `10.42.0.1:18050`. The proxy reads the TLS server name or the `Host` header and does not decrypt the traffic.
- **Request rules** are the one case where the proxy ends TLS, and only for that destination. [Secrets](security.md#keep-secrets-out-of-the-sandbox) use this.

A sandbox with an egress policy gets no IPv6, because every policy rule is IPv4.

## Reach a sandbox for exec and files

The in-VM agent listens only on vsock port `18047`. The control plane reaches it through the host agent's control channel, `https://<host>:18048`.

| Layer | What it checks |
|---|---|
| nftables | Only the control plane's address may connect. The installer adds the rule. |
| TLS | The host's own certificate. The control plane trusts only certificates in its bundle, `PT_VSOCK_PROXY_CA` (default `/etc/platinum/vsock-ca.pem`). |
| Client certificate | Required only when `PT_VSOCK_RPC_CLIENT_CA` is set on the host. |
| Bearer token | `PT_VSOCK_RPC_TOKEN` on the host must equal `PT_VSOCK_PROXY_TOKEN` on the control plane. |

Each host sends its certificate to the control plane at install. The control plane adds it to the bundle with no restart.

## Serve preview URLs

The edge proxy on the sandbox's host serves each exposed port, at `<port>-<sandbox>.<PT_SBX_DOMAIN>`.

- **Token.** A private port needs a token signed with `EDGE_HMAC_SECRET`. Send it as `?t=`, or in the `x-pt-token` or `x-pt-preview-token` header.
- **Route hint.** The control plane sends a hint signed with `EDGE_HINT_SECRET`, so the edge can skip its database lookup.
- **Lookup timeout.** Without a hint, the edge reads the route from Postgres. A lookup slower than `EDGE_DB_LOOKUP_TIMEOUT_MS` (default 1500) answers `503`.
- **Revocation.** The edge reads revoked tokens from Postgres every 30 seconds.
- **Peer gate.** `EDGE_PEER_GATE=enforce` refuses peers outside `EDGE_TRUSTED_PEERS`. Unset, any peer may reach the edge port.

`EDGE_HMAC_SECRET` and `EDGE_HINT_SECRET` must match on the control plane and every edge proxy. The installer copies both.

## Open the ports

| Port | Where | Purpose | Reachable from |
|---|---|---|---|
| `80` | Each sandbox host | Edge proxy (`8080` on [one machine](../single-server.md)) | The control plane |
| `18048` | Each sandbox host | Control channel, TLS | The control plane only |
| `18050` | `10.42.0.1` on each host | Egress proxy | Sandboxes, by redirect |
| `18047` (vsock) | Inside each sandbox | In-VM agent | The host only |

## Know the guarantees

- Two sandboxes on one host cannot reach each other over the bridge, even in the same organization.
- No exec or file path exists over TCP.
- Domain filtering does not decrypt traffic. Only a destination with a request rule is decrypted.
- Sandboxes cannot reach metadata endpoints while the guard is in `reject` or `drop` mode.
- Sandboxes cannot open outbound port 25 unless you set `PT_GUEST_SMTP=allow`.

See also: [Security model](security.md) · [Components](components.md)

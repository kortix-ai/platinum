---
icon: Globe
title: Networking & ports
description: Expose ports with signed preview URLs, revoke access, and control egress per sandbox.
---

Expose guest ports through signed preview URLs and restrict outbound traffic with a per-sandbox egress policy.

## Expose a port

At create, pair `expose` with a blocking create — ports are exposed once the sandbox reaches `running`:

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

After create, expose a port on any `running` sandbox:

```ts
const { url, token } = await sbx.expose(8000, { ttlSeconds: 3600 });
```

```python
res = sbx.expose(8000, ttl_seconds=3600)
print(res["url"])
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"port": 8000, "ttl_seconds": 3600}'
```

Response:

```jsonc
{
  "url":        "https://8000-<sbxid>.sbx.platinum.dev/?t=<hmac>",
  "port":       8000,
  "sandbox_id": "sbx_…",
  "token":      "<hmac>",   // omitted when public: true
  "public":     false
}
```

`public: true` drops the token — anyone with the URL can reach the port. Re-exposing the same port mints a fresh token with a new expiry.

## Use preview URLs

```
https://<port>-<sbxid-short>.sbx.platinum.dev/<path>?t=<hmac>
```

- `<sbxid-short>` is the lowercase ULID tail of `sbx_<ULID>` — drop the `sbx_` prefix.
- Private exposures need the token — as `?t=` or the `x-pt-preview-token` (or `x-pt-token`) header. Public ones need none.
- WebSocket upgrades are proxied end-to-end.
- URLs stay valid if the sandbox migrates to another host.
- A request to a `stopped` or `archived` sandbox's URL auto-resumes it, then forwards the request.

## Revoke access

Kill one leaked token without tearing down the exposure:

```ts
await sbx.revokeExposeToken(token, "leaked in a screenshot");
```

```python
sbx.revoke_expose_token(token, reason="leaked in a screenshot")
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/expose/revoke" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"token": "<the t= value>", "reason": "leaked"}'
```

To stop exposing the port entirely:

```ts
await sbx.unexpose(8000);
```

```python
sbx.unexpose(8000)
```

```bash
curl -X DELETE "$PT_API_URL/v1/sandboxes/$ID/expose/8000" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Unexposing kills every token ever minted for that port — they stay dead even if you re-expose it later.

## Set an egress policy

Filter outbound traffic by CIDR — no port granularity — on a `running` sandbox:

```ts
await sbx.setEgressPolicy({ mode: "allow", cidrs: ["10.0.0.0/8", "169.254.169.254/32"] });
```

```python
sbx.set_egress_policy("allow", ["10.0.0.0/8", "169.254.169.254/32"])
```

```bash
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/egress-policy" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"mode": "allow", "cidrs": ["10.0.0.0/8", "169.254.169.254/32"]}'
```

The mode names describe the list's role, not the default verdict:

| `mode` | Listed CIDRs | Everything else |
|---|---|---|
| `allow` | dropped | accepted |
| `deny` | accepted | dropped |

Kill all egress: `{"mode":"deny","cidrs":[]}` or `{"mode":"allow","cidrs":["0.0.0.0/0"]}`.

`{"mode":"deny","cidrs":["0.0.0.0/0"]}` does NOT kill egress — in `deny` mode the listed CIDRs are *accepted*, and `0.0.0.0/0` matches every packet.

The applied policy persists at `metadata.egress`, readable via `GET /v1/sandboxes/:id`.

Egress policy is not a hard security boundary. A guest process can spoof its source IP to slip past its own rules — there is no anti-spoof rule yet — and it never restricts same-host sandbox-to-sandbox traffic (see below).

## Know what's reachable

Every sandbox has its own NAT'd IP. From inside:

| Destination | Reachable? |
|---|---|
| Internet | Yes — NAT'd, subject to your egress policy |
| Same-sandbox ports | Yes, via `127.0.0.1` |
| Other sandboxes on the same host | Yes, unless your host isolates bridge traffic (warning below) |
| In-VM agent over TCP | No — no TCP listener |
| Control plane Postgres | No |

Self-hosting: sandboxes sit on the host bridge `pt-br0` (`10.42.0.0/16`, nftables masquerade) — keep that range off your LAN.

The host firewall's sandbox→sandbox drop rule only takes effect when `br_netfilter` hooks bridged traffic — without it, same-host traffic stays on the bridge at L2 and egress policy does not restrict it. Treat co-located sandboxes as reachable via their `10.42.x.x` IPs unless you have verified isolation on your host.

## Use the dashboard

The [sandbox detail view](https://platinum.dev/dashboard#sandboxes) has a **Ports** tab: expose, unexpose, and copy preview URLs.

## Limits and codes

| Detail | Value |
|---|---|
| `expose` at create | Up to 8 entries, same round-trip |
| Blocking create (raw API) | `wait: true` or `?wait_for_state=running` |
| Expose on a non-`running` sandbox | `409` / `sandbox_not_running` |
| `ttl_seconds` | `1..31536000`, default `86400` (1 day); `0` is rejected `400`, not "no expiry" |
| Request to an unexposed port | `404` |
| Revoke `reason` | Optional, max 200 chars |
| Auto-resume wait | The edge proxy fires the resume and waits for `running` — bounded by `AUTO_RESUME_MS`, default 30 s |
| Revocation propagation to the edge | Instant Postgres `NOTIFY` push (best-effort) + a 30 s poll — usually immediate; a lost push (e.g. a transaction pooler) means worst case ~30 s |
| Egress apply | Synchronous, up to 5 s for the host's nftables rules; else `504 apply timed out` / `500 apply failed` |

## See also

- **[Templates](templates.md)** — bake services into the rootfs that start on boot
- **[Snapshots](snapshots.md)** — exposed ports survive stop/resume; auto-resume wakes a stopped sandbox
- **[API reference](/docs/api)** — full request/response schemas

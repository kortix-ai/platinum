---
icon: Certificate
title: Domains & TLS
description: Serve the API, preview URLs and the console over HTTPS with Caddy.
---

Caddy on the control plane serves the API, preview URLs and the console over HTTPS. It gets the certificates from Let's Encrypt. Preview URLs let anyone with the link reach a port inside a sandbox.

## Check what you need

| Need | Detail |
|---|---|
| A domain you control | Shared test domains such as `sslip.io` and `nip.io` share Let's Encrypt limits with every user, so issuance often fails there. |
| Ports 80 and 443 | Open to the internet, for the HTTP-01 challenge |

## Create the DNS records

Point every name at the control plane, never at a sandbox host.

| Record | Type | For |
|---|---|---|
| `api.example.com` | `A` | The API, SDKs, CLI and the host installer |
| `*.sbx.example.com` | `A` | Preview URLs, if you turn them on |
| `app.example.com` | `A` | The console, if you turn it on |

A preview hostname is `<port>-<sandbox>.sbx.example.com`. It is one label under the domain, so one wildcard record covers every sandbox on every host.

## Set the domains

Pass the names to `setup.sh`, then restart the stack:

```bash
# on the control plane, in /opt/platinum/infra/compose
./setup.sh --domain api.example.com --sbx-domain sbx.example.com
docker compose up -d
```

| Setting | Effect |
|---|---|
| `PT_DOMAIN` | Caddy gets a certificate for this name. The API URL is `https://<PT_DOMAIN>`. |
| `PT_SBX_DOMAIN` | Turns on the preview site. Unset, preview URLs use `<port>-<sandbox>.127.0.0.1.nip.io`, which resolves only on the control plane. |
| `PT_CONSOLE_DOMAIN` | Turns on the console site. See [Console](console.md). |

## Choose how preview certificates are issued

| | On demand (default) | Wildcard |
|---|---|---|
| Setup | None | A Caddy build with your DNS provider's module, and a DNS API token |
| Certificates | One per preview hostname, on its first request | One for `*.sbx.example.com` |
| First request | Waits a few seconds for the certificate | No wait |
| Let's Encrypt limit | 50 new certificates per registered domain per week | One certificate covers every preview |

Pick on demand to start. Pick a wildcard when you expect many previews a week. Before each on-demand certificate, Caddy asks the server, which says yes only for hostnames of existing sandboxes.

## Use a wildcard certificate

A wildcard needs the DNS-01 challenge. The stock Caddy image has no DNS modules, so build one with your provider's module:

```dockerfile
FROM caddy:2.8.4-builder AS b
RUN xcaddy build --with github.com/caddy-dns/<provider>
FROM caddy:2.8.4
COPY --from=b /usr/bin/caddy /usr/bin/caddy
```

Then set `DNS_API_TOKEN` in `.env`. In the `Caddyfile` preview block, replace `on_demand` with `dns <provider> {env.DNS_API_TOKEN}`.

## Serve previews without a domain

On a private network, preview URLs can use plain HTTP and `nip.io`. Preview tokens then travel in clear text.

```bash
# in /opt/platinum/infra/compose/.env
PT_SBX_DOMAIN=10.0.0.5.nip.io
PT_SBX_PUBLIC_PORT=80
```

Then uncomment the plain-HTTP preview block at the end of the `Caddyfile`, and run `docker compose up -d`.

## Keep the proxy settings

The `Caddyfile` sets these for the server. Keep them when you edit it.

| Setting | Why |
|---|---|
| `header_up Host {host}` | The server matches preview hostnames on it. |
| `header_up X-Real-IP {remote_host}` | The real client address, for rate limits and the admin allowlist |
| `versions 1.1` | Keeps WebSocket upgrades for terminals and previews simple |
| `response_header_timeout 90s` | Must be longer than the longest blocking call: a create with `wait_for_state` |
| `flush_interval -1` | Streams exec output, logs and server-sent events as they are written |

The server's `:3000` is not published. Caddy is the only way in.

## Check it

```bash
dig +short api.example.com              # the control plane's address
dig +short 8080-test.sbx.example.com    # the same address
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/health   # 200
docker compose logs -f caddy            # certificate issuance
```

Then expose a port on a running sandbox, and open the URL it returns. See [Networking](../networking.md).

## Turn off preview URLs

```bash
./setup.sh --sbx-domain ""
docker compose up -d
```

Caddy then stops serving the preview site. Delete the wildcard record if you no longer need it.

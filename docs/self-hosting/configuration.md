---
icon: Settings
title: Configuration
description: The control plane settings in .env, and the runtime settings you change through the admin API.
---

The control plane reads its settings from `infra/compose/.env`. `setup.sh` writes a short file, and `env.example` next to it documents every setting.

## Change a setting

Edit `.env`, or run `setup.sh` again with the flag. Then recreate the containers:

```bash
# on the control plane, in /opt/platinum/infra/compose
docker compose up -d
```

`setup.sh` keeps every value you do not pass, and it never changes a secret.

## Know the derived values

Compose derives these, so `.env` stays short. Set one only to override it.

| Setting | Derived as |
|---|---|
| `PT_PUBLIC_API_URL` | `https://<PT_DOMAIN>`. Clients, SDKs and hosts use it. Every install command contains it. |
| `PT_AUTH_BASE_URL` | The API URL. Used for sign-in callbacks and session cookies. |
| `PT_API_HOST` | `<PT_DOMAIN>` |
| `PT_PUBLIC_APP_ORIGIN` | `https://<PT_CONSOLE_DOMAIN>` when the console is on. Used in emails and redirects. |
| `PT_POSTGRES_BIND`, `PT_S3_BIND` | `PT_PRIVATE_IP`, else `127.0.0.1` |
| `PT_CP_ADVERTISE_IP` | `PT_PRIVATE_IP`. Hosts accept `:18048` from this address only. |
| `PT_EDGE_DATABASE_URL` | Postgres at `PT_PRIVATE_IP`. Each host's edge proxy gets it. |
| `PT_S3_ENDPOINT` | `http://<PT_PRIVATE_IP>:<PT_S3_PORT>`, the bundled store, when `PT_S3_BUCKET` is set |
| `PT_EDGE_PORT` | `80`: the port of each host's edge proxy. `8080` on [one machine](single-server.md). |

## Set endpoints and images

| Setting | Default | Meaning |
|---|---|---|
| `PT_DOMAIN` | none | The API hostname that Caddy serves, or an `http://` address on a private network |
| `PT_ACME_EMAIL` | your `--email` | The Let's Encrypt contact. Optional. |
| `PT_PRIVATE_IP` | detected | The address sandbox hosts reach this machine on |
| `PT_SBX_DOMAIN` | empty | Turns on preview URLs `<port>-<sandbox>.<PT_SBX_DOMAIN>` |
| `PT_SBX_PUBLIC_PORT` | `443` | The port in preview URLs |
| `PT_CONSOLE_DOMAIN` | empty | The hostname of the console |
| `PLATINUM_VERSION` | none | The tag both images run at |
| `PT_API_IMAGE`, `PT_WEB_IMAGE` | GHCR | Pull the same tags from a mirror |
| `COMPOSE_PROFILES` | `s3` | Optional services: `s3` for the bundled store, `console` |
| `PT_POSTGRES_PORT` | `5432` | The host port Postgres is published on |
| `PT_HTTP_PORT`, `PT_HTTPS_PORT` | `80`, `443` | The host ports Caddy publishes |
| `PT_DEFAULT_IMAGE` | `python:3.12-slim` | The image a create with no template builds, while no `pt-base` template exists |

## Keep the secrets

`setup.sh` makes each of these once. Back them up with `.env`: see [Backups](backups.md).

| Setting | Used for |
|---|---|
| `POSTGRES_PASSWORD` | The database. Hex only, because it goes into a URL. |
| `ADMIN_TOKEN` | The super-admin bearer token. It mints install commands and manages hosts and settings. |
| `EDGE_HMAC_SECRET` | Signs preview-URL tokens. The installer copies it to each host's edge proxy. |
| `EDGE_HINT_SECRET` | Signs the route hints the control plane sends to host edge proxies |
| `PT_BAUTH_SECRET` | Signs sessions |
| `PT_SIG_PRIVATE_KEY` | Signs snapshots. A new key makes every snapshot signed with the old one invalid. |
| `PT_CACHE_GRANT_PRIVATE_KEY`, `PT_CACHE_GRANT_ACTIVE_KID` | Signs volume file grants. Unset, `pt vol ls` and `pt vol cp` are refused. |
| `PT_SECRETS_KEY` | Encrypts stored credentials |
| `PT_SECRETS_ACTIVE_KID`, `PT_SECRETS_KEY_<KID>` | The keyring for organization secrets. Keep old kids when you rotate. |
| `PT_VSOCK_PROXY_TOKEN` | The bearer token for the control channel to each host's `:18048`. The installer copies it. |

## Control accounts and sign-in

| Setting | Default | Meaning |
|---|---|---|
| `PT_PRODUCTION` | `1` | Refuses to start with a placeholder secret. Keep it on. |
| `PT_ADMIN_EMAILS` | your `--email` | These addresses can always sign up. They become platform admins once verified. |
| `PT_SIGNUP_MODE` | `invite-only` | `open`, `invite-only` or `closed` |
| `PT_SIGNUP_DOMAIN_ALLOWLIST` | empty | In `open` mode, only these email domains may sign up |
| `PT_ADMIN_IP_ALLOWLIST` | empty | Refuses requests with admin rights from other addresses. See [Hardening](hardening.md#restrict-sign-ups-and-admin-access). |
| `PT_AUTH_TRUSTED_ORIGINS` | empty | More browser origins allowed to call `/api/auth/*` |
| `PT_DASHBOARD_ORIGINS` | empty | Origins treated as first-party dashboards |
| `PT_COOKIE_DOMAIN` | set by `setup.sh` | Shares the session cookie across subdomains, such as `.example.com` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | empty | Google sign-in |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | empty | GitHub sign-in |

## Send email

Without a provider, the server logs the subject and recipient of each message and sends nothing.

| Setting | Meaning |
|---|---|
| `RESEND_API_KEY` | Send through Resend |
| `MAILTRAP_API_TOKEN` | Send through Mailtrap |
| `EMAIL_FROM_EMAIL`, `EMAIL_FROM_NAME` | The sender. Set them to an address your provider accepts. |

## Connect object storage

| Setting | Default | Meaning |
|---|---|---|
| `PT_S3_ENDPOINT` | the bundled store | `host[:port]` for HTTPS, or a full `http(s)://host[:port]` URL |
| `PT_S3_PUBLIC_ENDPOINT` | `PT_S3_ENDPOINT` | The endpoint clients upload build contexts to. See [Object storage](object-storage.md#let-clients-upload-build-contexts). |
| `PT_S3_PUBLIC_DOMAIN` | empty | The public name Caddy serves the bundled store on, with the optional `Caddyfile` block |
| `PT_S3_REGION` | `us-east-1` | The bucket's region |
| `PT_S3_BUCKET` | `platinum` | The bucket |
| `PT_S3_PREFIX` | empty | A key prefix inside the bucket |
| `PT_S3_ACCESS_KEY`, `PT_S3_SECRET_KEY` | generated for the bundled store | The store's keys |
| `PT_S3_PORT` | `9000` | The port the bundled store is published on |
| `PT_CAS_GC_IN_PROCESS` | `1` | Runs the nightly storage garbage collection inside the server |

The installer copies the `PT_S3_*` values to each host. Volumes are on whenever these are set.

## Change runtime settings

Some settings live in the database and change with no restart. Set one with the admin token:

```bash
curl -s -X PUT https://api.example.com/internal/admin/config/overcommit.ram_alloc_ratio \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"value":0.9}'
```

`DELETE` on the same path puts a key back to its default.

| Key | Default | Meaning |
|---|---|---|
| `placement.regions` | `eu-west`, `us-east` | The map from each public region to the datacenter names hosts register with |
| `overcommit.ram_alloc_ratio` | `0.8` | The share of a host's RAM that sandboxes may be allocated |
| `overcommit.host_cpu_refuse_pct` | `85` | No new sandboxes on a host above this measured CPU use |
| `overcommit.host_ram_refuse_pct` | `90` | No new sandboxes on a host above this measured memory use |

`placement.regions` replaces the whole map. Include every region you keep:

```bash
curl -s -X PUT https://api.example.com/internal/admin/config/placement.regions \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"value":{"eu-west":{"label":"EU West","datacenters":["eu-west"]},
                 "lab":{"label":"Lab","datacenters":["lab"]}}}'
```

A host registers with the region from its install command. That region must be a datacenter in this map.

A fresh install with no `STRIPE_SECRET_KEY` starts with billing off.

---
icon: Settings
title: Configuration
description: The control plane settings in .env, and the runtime settings you change through the admin API.
---

The control plane reads its settings from `infra/compose/.env`. `setup.sh` writes a short file, and `env.example` next to it documents every setting.

## Change a setting

Edit `.env`, or run `setup.sh` again with the flag. Then recreate the containers:

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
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
| `PT_TCP_PORT_RANGE` | `20000-20049` | The public ports for [raw TCP exposures](../networking.md), one per exposure. Open them in the control plane's firewall. Without `PT_SBX_DOMAIN`, connect to the control plane's own address with the returned port: the returned hostname resolves only on the control plane. |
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
| `PT_SHAREDFS_FILES_TOKEN` | generated with object storage | Turns [Drives](object-storage.md#run-drives) on, and signs each host's access to them |
| `PT_SHAREDFS_CACHE_MAX` | `20G` | The Drive service's local cache on the control plane's disk |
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
| `flags.browser_proxy_saver` | `false` | Browsers on the managed proxy start with Chromium's own background fetches (component updater, push channel) pointed at a closed port in the guest, so they never cross the residential exit. Pages see the same browser. Applies to browsers created after the change |
| `flags.browser_proxy_saver_ads` | `false` | With the saver, a browser also never requests a built-in list of ad, ad-measurement and analytics-beacon hosts: they resolve inside the guest, so nothing reaches the residential exit. Pages can tell those requests failed, as with any ad blocker. No effect without `flags.browser_proxy_saver` |

Turn `flags.browser_proxy_saver` on for one organization only with its override (`proxySaverAds` adds the ad and tracker list; leave it out for the saver alone):

```bash
curl -s -X PATCH https://api.example.com/internal/admin/org-overrides/$ORG_ID \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"set":{"proxySaver":true,"proxySaverAds":true}}'
```

`placement.regions` replaces the whole map. Include every region you keep:

```bash
curl -s -X PUT https://api.example.com/internal/admin/config/placement.regions \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"value":{"eu-west":{"label":"EU West","datacenters":["eu-west"]},
                 "lab":{"label":"Lab","datacenters":["lab"],"egress_country":"DE"}}}'
```

A [browser](../browsers-identity.md#match-the-place-to-the-address) with no proxy takes the main timezone of the country its region's hosts are in. Each ready host of the general pool is placed by its zone, else by its datacenter tag: `fr-par` is `FR`, `nl-ams` is `NL`, `pl-waw` is `PL` and `us-east` is `US`, zones such as `nl-ams-2` included. Hosts in more than one country, or a host neither places, leave the browser a US desktop.

`egress_country` is optional. It names the region's country yourself, for hosts whose zone is a name of your own. It must be a country the browser fingerprint supports (ISO 3166-1 alpha-2); a write naming another, such as `UK`, is refused.

A host registers with the region from its install command. That region must be a datacenter in this map.

## Start browsers from live images

A live image is a browser image whose memory holds a Chromium that is already running. A create resumes it instead of starting Chromium. In a Dev prototype (managed US proxy, headless), first CDP went from 2.99 s to 1.51 s.

Live images are off by default. Turn them on for every organization, or for one:

```bash
curl -s -X PUT https://api.example.com/internal/admin/config/browsers.live_image \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"value":true}'

curl -s -X PATCH https://api.example.com/internal/admin/org-overrides/org_123 \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"set":{"browserLiveImage":true}}'
```

On hosts that are not Intel, such as AMD EPYC or Ryzen, also grant the organization any CPU:

```bash
curl -s -X PATCH https://api.example.com/internal/admin/org-overrides/org_123 \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"set":{"browserLiveImage":true,"browserLiveImageAnyCpu":true}}'
```

| Key | Default | Meaning |
|---|---|---|
| `browsers.live_image` | `false` | Start in-class browsers from live images |
| `browsers.live_image_max_age_hours` | `24` | The oldest a live image may be and still serve a create |
| `limits.org_overrides[org].browserLiveImage` | none | `true` or `false` for one organization, whatever the flag |
| `browsers.live_image_any_cpu` | `false` | Let live images serve on any CPU, each copy reseeding its random state |
| `limits.org_overrides[org].browserLiveImageAnyCpu` | none | `true` or `false` for one organization, whatever the flag |

Live images only take effect when every condition here holds:

- **Every ready host is Intel with RDRAND, or the organization is granted any CPU.** Chromium's crypto library (BoringSSL) keeps a random generator per thread and mixes the CPU's RDRAND into every draw only on Intel. Elsewhere, every copy of the image would draw the same bytes from the browser process: three copies of one Chromium on AMD (CRIU restores of one process) made the same 17 of 17 browser-process ids. So without the grant any other CPU, AMD included, is refused, and the browser's own guest checks its CPU again. With `browserLiveImageAnyCpu`, each restore sets BoringSSL's fork-detection flag to 0 in every Chromium process it keeps, as a fork would. Each thread's generator then reseeds from the copy's own kernel pool before its next draw (the same three copies: 0 of 17 alike; measured with CRIU process restores on one machine). A guest that finds no flag in the browser process, or cannot read or write another kept process's memory, starts a fresh Chromium. The renderers and the network service, which the restore replaces a moment later, are reseeded as far as they can be. Values the image's processes drew between the restore and the reseed (the host's restore steps, the wait for the browser's settings, and the reseed itself, about 60-65 ms on an EPYC 7452), before any client connects, stay the same in every copy.
- **The create is in a class.** It is headless, with the default fingerprint's user agent and languages (Linux, US English), and either the managed proxy or no proxy. It has no saved profile, restricted CDP, Web Bot Auth, console events or extensions. Every other create starts from the regular image, as before.
- **A host holds a young enough image.** The image is no older than `browsers.live_image_max_age_hours`, and a host has captured it. The home region bakes a new image an hour before the current one ages out, and deletes old ones once no browser uses them.

At each restore, Chromium's renderers and network service start again, so pages and TLS draw their own random values. The browser's timezone, screen, window and first tab are set before a client connects. Every new window gets the fingerprint's size.

`POST /v1/sandboxes` refuses a live image with `403 template_reserved`: only the browser service creates from one. To bake a class's image now, send `POST /v1/browsers/template` with `{"live": "us-en-bare"}` or `{"live": "us-en-managed"}`.

Know what copies of one image share:

- **Memory layout.** The processes the restore does not restart keep the image's address-space layout in every copy. These are the browser process, the zygote, the GPU and storage processes, and the CDP proxy. A tenant who reads its own browser's memory map learns that layout for other browsers made from the same image.
- **What Google sees.** Browser sign-in is off, so a live-image browser sends no `X-Chrome-ID-Consistency-Request` header to accounts.google.com. Chromium's startup requests, such as the spelling dictionary and `www.google.com/async/folae`, came from the image's builder, not from each browser's own exit IP.

Before capture, the builder clears its cookies and HTTP cache and restarts its network service. An image that still holds a cookie, a cache entry, or a NEL or Reporting row is never used live.

The giga check `browsers.live_image_randomness` compares 64 browser-process ids, page values and TLS hellos across three copies of one image. It fails on any value they share. Where the API has the any-CPU grant, it runs with the grant on, so it compares copies on AMD hosts too, and each copy must report that it reseeded.

A fresh install with no `STRIPE_SECRET_KEY` starts with billing off.

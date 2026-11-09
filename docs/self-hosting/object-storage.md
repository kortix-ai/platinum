---
icon: Database
title: Object storage
description: Connect an S3-compatible bucket for templates across hosts, volumes, snapshots and backups.
---

Object storage lets every sandbox host share templates and keep sandbox data off any one machine. Any S3-compatible store works, and the control plane can run one for you.

## Know what needs it

| Feature | Without object storage |
|---|---|
| More than one sandbox host | A template exists only on the host that built it, so its sandboxes all land there. |
| Volumes | Unavailable. They are also off by default: see [Turn on volumes](#turn-on-volumes). |
| Snapshot and template offload | Stays on the host's local disk. |
| Backups and cross-host restore | Unavailable. |

## Use the bundled store

`setup.sh` runs a SeaweedFS store by default (the `s3` profile) and generates its keys. It is published on `PT_PRIVATE_IP:9000`, where the control plane and every host reach it.

Create the bucket once, after the first start:

```bash
# on the control plane, in platinum/infra/compose
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

The bundled store speaks plain HTTP. Keep `PT_PRIVATE_IP` on a private network, or allow only your hosts to reach `:9000`.

## Bring your own store

Run `setup.sh` with `--no-s3`, then set the store in `.env`.

```bash
# in platinum/infra/compose/.env
PT_S3_ENDPOINT=https://s3.example.com
PT_S3_REGION=us-east-1
PT_S3_BUCKET=platinum
PT_S3_ACCESS_KEY=…
PT_S3_SECRET_KEY=…
PT_S3_PREFIX=                 # optional key prefix
```

`PT_S3_ENDPOINT` takes `host[:port]`, which means HTTPS, or a full `http(s)://host[:port]` URL. Apply it with `docker compose up -d`. The endpoint must be reachable from the control plane and from every host.

## Let clients upload build contexts

Dockerfile builds upload the build context from the client straight to the bucket, through a presigned URL from `POST /v1/templates/from-build/presign`. By default that URL is signed for `PT_S3_ENDPOINT`. With the bundled store that is a private address, so a client on another network cannot use it.

Set `PT_S3_PUBLIC_ENDPOINT` to an address clients can reach. Upload URLs are then signed for it, while the control plane and hosts keep using `PT_S3_ENDPOINT`. It takes the same forms as `PT_S3_ENDPOINT`. Unset, nothing changes.

To serve the bundled store on a public name through Caddy, point a DNS name such as `s3.example.com` at this box and set it in `.env`:

```bash
PT_S3_PUBLIC_DOMAIN=s3.example.com
PT_S3_PUBLIC_ENDPOINT=https://s3.example.com
```

Uncomment the public endpoint block at the end of `infra/compose/Caddyfile`, then run `docker compose --profile s3 up -d --force-recreate server caddy`.

## Give each host the same values

The installer copies the `PT_S3_*` values into each host's `/etc/platinum/host.env` when it runs. A host enrolled before you set up storage needs them added by hand:

```bash
# on the sandbox host, append the same PT_S3_* lines to /etc/platinum/host.env, then
sudo systemctl restart platinum-host-agent
```

With the bundled store, the endpoint for hosts is `http://<PT_PRIVATE_IP>:9000`.

## Check a host

```bash
sudo journalctl -u platinum-host-agent -b | grep 'host-agent\] s3:'
```

| Line | Meaning |
|---|---|
| `s3: enabled bucket=…` | Working |
| `s3: DEGRADED … CANNOT READ: <error>` | Keys are set, but the store refused them or is unreachable |
| `s3: disabled` | `PT_S3_ENDPOINT`, `PT_S3_BUCKET` or `PT_S3_ACCESS_KEY` is missing from `host.env` |

## Turn on volumes

Volumes are off by default. With object storage working, turn them on with the admin token:

```bash
for k in flags.volumes_enabled flags.vol_v1_enabled; do
  curl -s -X PUT "https://api.example.com/internal/admin/config/$k" \
    -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"value":true}'
done
```

The change is live with no restart. See [Volumes](../volumes.md) for using them.

## Keep the bucket safe

- The control plane removes unreferenced chunks itself, nightly (`PT_CAS_GC_IN_PROCESS=1`).
- Never change `PT_S3_BUCKET` or `PT_S3_PREFIX` on a running install. Keep them identical on the control plane and every host.
- Use a key limited to this one bucket.
- Back the bucket up with your store's own tools, or any S3 sync tool. See [Backups](backups.md).

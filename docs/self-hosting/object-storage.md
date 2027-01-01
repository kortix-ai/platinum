---
icon: Cloud
title: Object storage
description: Connect an S3-compatible bucket for templates across hosts, volumes, snapshots and backups.
---

Object storage lets every sandbox host share templates, and keeps sandbox data off any one machine. Any S3-compatible store works, and the control plane can run one for you.

## Know what needs it

| Feature | Without object storage |
|---|---|
| More than one sandbox host | A template exists only on the host that built it, so all its sandboxes land there. |
| [Volumes](../volumes.md), both Drives and Disks | Every volume route answers `503` with `code: "unavailable"`. |
| Dockerfile template builds | `POST /v1/templates/from-build/presign` answers `503` with `code: "unavailable"`. |
| Archives, backups and restore on another host | Not available |

## Use the bundled store

`setup.sh` runs a SeaweedFS store by default, as the `s3` profile, and generates its keys. It is published on `PT_PRIVATE_IP:9000`, where the control plane and every host reach it. The one-command install creates the bucket. After a by-hand install, create it once:

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
```

The bundled store speaks plain HTTP, and it keeps its data on the control plane's disk. Keep `PT_PRIVATE_IP` on a private network, or [allow only your hosts](installation.md#firewall-the-shared-ports) to reach `:9000`.

## Bring your own store

Run `setup.sh` with `--no-s3`, then set the store in `.env`:

```bash
# in /opt/platinum-control-plane/infra/compose/.env
PT_S3_ENDPOINT=https://s3.example.com
PT_S3_REGION=us-east-1
PT_S3_BUCKET=platinum
PT_S3_ACCESS_KEY=…
PT_S3_SECRET_KEY=…
PT_S3_PREFIX=                 # optional key prefix
```

`PT_S3_ENDPOINT` takes `host[:port]`, which means HTTPS, or a full `http(s)://host[:port]` URL. The control plane and every host must reach it. Apply it with `docker compose up -d`. Use a key that can reach this one bucket only.

## Run Drives

A [Drive](../volumes.md) is a volume that many sandboxes read and write at once. `setup.sh` turns Drives on when object storage is set. It adds the `drives` profile, which runs one more service, `metad`. File contents go to the bucket, and file names go to the control plane's Postgres.

Each host connects to `metad` on `PT_PRIVATE_IP`, ports `7600` and `7601`. Open both to your hosts only.

A host serves Drives when its installer found them on. To add Drives to an older installation:

1. Run `setup.sh --version X.Y.Z` again, then `docker compose up -d`.
2. [Reinstall each host](upgrades.md) with a fresh install command.

Until a host serves Drives, a volume created without a `type` is a Disk. A create with `type: "sharedfs"` answers `503 sharedfs_unavailable`.

## Give each host the same values

The installer copies the `PT_S3_*` values into each host's `/etc/platinum/host.env`. A host enrolled before you set up storage needs them added by hand:

```bash
# on the sandbox host: add the same PT_S3_* lines to /etc/platinum/host.env, then
sudo systemctl restart platinum-host-agent
```

With the bundled store, the endpoint for hosts is `http://<PT_PRIVATE_IP>:9000`.

## Let clients upload build contexts

A Dockerfile build uploads its build context from the client straight to the bucket, through a presigned URL. That URL is signed for `PT_S3_ENDPOINT` by default. With the bundled store, that is a private address, which a client on another network cannot reach.

Set `PT_S3_PUBLIC_ENDPOINT` to an address clients can reach. Upload URLs are then signed for it, while the control plane and hosts keep `PT_S3_ENDPOINT`. To serve the bundled store through Caddy, point a name such as `s3.example.com` at this machine. Then set both values in `.env`:

```bash
PT_S3_PUBLIC_DOMAIN=s3.example.com
PT_S3_PUBLIC_ENDPOINT=https://s3.example.com
```

Uncomment the public endpoint block at the end of `infra/compose/Caddyfile`. Then recreate the two services that read these values:

```bash
docker compose up -d --force-recreate server caddy
```

## Check a host

```bash
sudo journalctl -u platinum-host-agent -b | grep 'host-agent\] s3:'
```

| Line | Meaning |
|---|---|
| `s3: enabled bucket=…` | The host reads the bucket. |
| `s3: DEGRADED … CANNOT READ: <error>` | The keys are set, but the store refused them or did not answer. |
| `s3: disabled` | `PT_S3_ENDPOINT`, `PT_S3_BUCKET` or `PT_S3_ACCESS_KEY` is missing from `host.env`. |

## Keep the bucket safe

- The control plane deletes unused chunks itself, every night (`PT_CAS_GC_IN_PROCESS=1`). Do not add lifecycle rules that delete objects.
- Never change `PT_S3_BUCKET` or `PT_S3_PREFIX` on a running install. Keep them the same on the control plane and every host.
- Back the bucket up with your store's own tools, or with an S3 sync tool. See [Backups](backups.md).

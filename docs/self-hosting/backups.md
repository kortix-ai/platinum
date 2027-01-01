---
icon: Archive
title: Backups
description: What to back up on the control plane and the hosts, and how to restore the database.
---

Back up the database and `.env` together. Back up the object storage bucket with your store's own tools. Host disks are not a backup target.

## Know what to back up

| What | Where | When it is lost |
|---|---|---|
| The database | Docker volume `pgdata` | Everything: accounts, sandboxes, templates and keys |
| Settings and secrets | `infra/compose/.env` | Stored secrets cannot be read, and signed snapshots are invalid. |
| Your account and install key | `infra/compose/admin.env` | Sign in with another admin and make a new key. |
| Object storage | Docker volume `s3data` for the bundled store, or your bucket | Every stored template, snapshot and volume |
| Pinned host certificates | Docker volume `cpstate` | Every host is unschedulable until it registers again. |
| TLS certificates | Docker volume `caddy_data` | Caddy issues them again, within Let's Encrypt limits. |
| Host settings | `/etc/platinum/host.env` on each host | Enroll the host again. |

With the bundled store, all stored sandbox data lives on the control plane machine. Copy `s3data` off the machine, or use an external bucket.

## Dump the database

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
docker compose exec -T postgres pg_dump -U platinum -Fc platinum > platinum-$(date +%F).dump
cp .env env-$(date +%F).backup
```

Run it on a schedule, for example from cron. Copy each dump and `.env` off the machine, and keep them private: `.env` holds every secret.

## Check a dump

```bash
docker compose exec -T postgres pg_restore --list < platinum-DATE.dump | head
```

## Restore the database

Restore into the stack before the server starts:

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
docker compose stop server caddy
docker compose up -d postgres
docker compose exec -T postgres pg_restore -U platinum -d platinum --clean --if-exists < platinum-DATE.dump
docker compose up -d
```

`docker compose up -d` runs `migrate`, which brings an older dump up to the schema of the running version.

The restored database describes the install at dump time. Sandboxes created or deleted since then do not match what the hosts hold.

## Back up the bucket

Use your store's replication or versioning, or an S3 sync tool. Do not add lifecycle rules that delete objects: see [Keep the bucket safe](object-storage.md#keep-the-bucket-safe).

## Protect sandbox data

With object storage connected, snapshots, archives and volumes keep sandbox data off the host. See [Snapshots](../snapshots.md) and [Volumes](../volumes.md).

---
icon: ArrowCircleUp
title: Upgrades
description: Move the control plane and sandbox hosts to a new version, and roll back with a backup.
---

An upgrade pulls new images for the control plane and runs the new migrations. Then you reinstall each sandbox host from the upgraded control plane. Every secret in `.env` is kept.

## Back up first

Take a database dump before every upgrade. A migration cannot be undone, so the dump is the only way back.

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
docker compose exec -T postgres pg_dump -U platinum -Fc platinum > platinum-$(date +%F).dump
cp .env env-$(date +%F).backup
```

See [Backups](backups.md). See [Choose a version](installation.md#choose-a-version) for the tags.

## Upgrade the control plane

After the one-command install, run the installer again with the new version:

```bash
curl -fsSL https://raw.githubusercontent.com/kortix-ai/platinum/main/infra/compose/install.sh \
  | bash -s -- --version X.Y.Z
```

It finds the control plane in `/opt/platinum-control-plane` or `/opt/platinum`, checks out that version there, keeps every secret, pulls the images and restarts the stack. It also prints a new host install command.

After a by-hand install, check out the release, then pull and restart:

```bash
cd platinum
git fetch --tags && git checkout vX.Y.Z
cd infra/compose
./setup.sh --version X.Y.Z
docker compose pull
docker compose up -d              # migrate runs first; the server waits for it
```

With `PT_API_IMAGE` or `PT_WEB_IMAGE` set, Compose pulls the same tag from your mirror.

## Check the migrations

Each `docker compose up -d` runs the `migrate` service before the server starts. It applies the versioned migrations, then the idempotent SQL files. Both steps do nothing when nothing is new.

```bash
docker compose logs migrate        # ends with "[migrate] done"
curl https://api.example.com/health
```

When a migration fails, the server does not start. `docker compose logs migrate` shows the failing step.

## Roll each sandbox host

A host's agents must match the server. The host installer accepts only the bundle built with the server that serves it. Upgrade each host, one at a time:

1. Drain the host. Check first with `"dry_run": true`:

   ```bash
   curl -s -X POST https://api.example.com/v1/admin/hosts/<host-id>/drain \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"dry_run":true}'
   ```

   A drain moves stopped sandboxes to another compatible `ready` host. Add `"mode":"now"` to stop the running sandboxes too, so they move as well. With no other host, stop the sandboxes yourself.

2. [Mint an install command](sandbox-hosts.md#mint-an-install-command) with the host's region, and run it on the host. The host reboots.
3. Check the host's `state` in `GET /v1/admin/hosts`. If it is still `draining`, return it to service:

   ```bash
   curl -s -X POST https://api.example.com/v1/admin/hosts/<host-id>/state \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"state":"ready"}'
   ```

## Roll back

An older image does not undo a migration. To roll back, restore the dump you took before the upgrade, then run the older version:

1. [Restore the database](backups.md#restore-the-database) from the dump.
2. Run the installer with `--version <previous X.Y.Z>`, or `./setup.sh --version <previous X.Y.Z>` then `docker compose pull && docker compose up -d`.
3. Reinstall each host from the older control plane, as above.

The restored database describes the install at dump time. Sandboxes created or deleted since then do not match what the hosts hold.

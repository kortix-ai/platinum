# Volumes release (#3585): production rollout

This release brings two volume engines: block (ext4) and shared (sharedfs).
It deletes node-shared block mounts, adds bucket sources, adds the format 2
recipe-write record and puts one sync mode for block volumes behind a
switch that is **off** by default (section 4). Shared volumes stay **off** in
production at first. This page lists every step that
keeps the deploy free of downtime, and how to undo each one.

## 1. Before the deploy: migrations

The deploy (`infra/deploy-bundle.sh`) runs both migration lanes before the
blue-green swap. Run them by hand first anyway, so that a lock wait or a
failure surfaces while the old control plane is still the only one serving.
Run them in every region (EU home and each subscriber region), against the
**direct** (not pooled) endpoint, with an owner role.

```sh
cd /opt/platinum/apps/api            # at the release commit
# 1. drizzle lane: 0196_vol_sources, 0197_volume_recipe_writes, 0198_sharedfs_volumes
sudo env DATABASE_URL="$DIRECT_URL" /root/.bun/bin/bun src/db/migrate.ts
# 2. hand lane (idempotent; this release adds no file, but apply any not yet applied)
sudo env DATABASE_URL="$DIRECT_URL" bash ../../infra/scripts/apply-hand-migrations.sh
```

What the migrator should print: `applied 3: 0196_vol_sources,
0197_volume_recipe_writes, 0198_sharedfs_volumes`. On a database that is already
at main (through `0195_runner_spawn_failure_job`), these three are the only pending entries.
A `WAS SILENTLY SKIPPED` line means the journal is wrong. Stop: never set
`PT_MIGRATE_ALLOW_SKIPPED`.

All three migrations only add things:

| Migration | What it does | Lock and cost on a live database |
|---|---|---|
| 0195 | `volumes.fs_type text NOT NULL DEFAULT 'block'`; CHECK `volumes_fs_type_ck` added `NOT VALID` then validated; schema `sharedfs` (kv, kvd, sfs_heads, 65 sequences) | The column add only changes metadata (constant default), but it takes ACCESS EXCLUSIVE on `volumes` until the batch commits. VALIDATE scans `volumes` (about 18k rows, well under a second). `lock_timeout=10s` bounds the wait. Volume reads queue behind it for at most that long, so run it outside a create burst. |
| 0196 | New tables `volume_sources`, `volume_source_runs` and `volume_source_objects`, with their indexes; FK `volume_sources.volume_id -> volumes` | Indexes on new tables are allowed in this lane. The FK takes SHARE ROW EXCLUSIVE on `volumes` for a moment. |
| 0197 | New table `volume_recipe_writes` with an index on `created_at` | New table only. |

Columns and tables the new control plane reads, and the migration that adds
each one:

- `volumes.fs_type` (mount placement, `serializeVolume`, the affinity SQL): 0195
- `volume_sources`, `volume_source_runs`, `volume_source_objects` (bucket sources): 0196
- `volume_recipe_writes` (format 2 incremental sweep): 0197
- `sharedfs.*`: read only by metad, which does not run in prod yet: 0195
- `hosts.metadata.sharedfsV` / `sharedfsHealth`: JSON keys, no migration. A
  host that does not send them reads as "does not serve shared volumes".

`db:gen` reports no changes after 0197, so `schema.ts` declares nothing that
these migrations do not create.

## 2. Deploy order

1. **Migrations** (section 1), in every region.
2. **Control plane**, blue-green. For a while the old and new control planes
   serve together:
   - The old one reads `volumes` without `fs_type` (explicit column lists).
     Rows it inserts get the default `block`.
   - The new one writes `share_fallback_reason = 'block_private'` on block
     mounts that ask for share "node". The old one treats that like any
     fallback reason: one replica lookup, which finds no replica, and the
     mount runs private.
   - Retired config keys (`flags.vol_node_share_*`, `vol.node_share_*`) and
     org override fields (`volNodeShare`, `volNodeShareXnode`, `volSeqStream`)
     stay in `app_config`. The new control plane skips them on load. Leave the
     rows alone, so a rollback still reads them.
3. **Hosts**, one at a time (`infra/deploy-hosts.sh`). The new control plane
   with old host-agents:
   - Block mount payloads are byte for byte the same shape.
   - Shared-volume commands and boot entries go only to hosts that report
     `sharedfsV >= 1`, and no prod host does.
   - `volume.discard` is sent only by the operator route
     `POST /internal/admin/vol/mounts/:id/discard`. An old host fails it as
     "unknown op", and the mount row stays as it was.
   - The heartbeat schema is not strict, so the old control plane strips the
     new host's `sharedfsV: 0` key.
   - A host roll now also stages `pt-sharedfs`. If that binary does not run on
     the host, the roll stops with `GATE FAIL ... exit 38` before the agent is
     replaced, and that host stays on the old agent.
4. **Guests** need nothing new. Block mounts still need only the `vol1`
   guest capability.

## 3. Shared volumes stay off

This is the switch: **no host has `PT_SHAREDFS_METAD` in
`/etc/platinum/host.env`, and no metad runs.** With it off:

- Hosts heartbeat `sharedfsV: 0`, so `sharedfsServed()` is false.
- `POST /v1/volumes` with no `type` makes a **block** volume, as before this
  release.
- `POST /v1/volumes` with `type: "sharedfs"` answers
  `503 sharedfs_unavailable`.
- `PUT /v1/volumes/:name` (what CompanyOS uses) always makes a block volume,
  whatever the fleet.
- The shared-volume alert cron finds no hosts to check. Its metad check runs
  only when metad stats URLs are configured.

Turning it on is a separate rollout (`docs/internal/sharedfs-deploy.md`).
Once one host reports `sharedfsV >= 1`, untyped creates make shared volumes
in that region.

## 4. One sync mode stays off until turned on per org

> **Superseded.** The switch is gone: every new block volume and data-volume
> fork is drive for every org, `sync_mode` is accepted and ignored, and
> `scripts/vol-convert-sync-mode.ts` converts any org's git volumes without
> `--force`. The text below is the history of the rollout.

The switch is `flags.vol_one_sync_mode` (global default, `false`) and the
per-org override `limits.org_overrides[org].volOneSyncMode` (`true`/`false`),
read by one function, `oneSyncMode(orgId)` in `apps/api/src/config.ts`. No
migration and no new `app_config` row: the default lives in code, so the
deploy changes nothing for any org.

**Off (every org after the deploy)**, block volumes behave as before this release:

- `POST` and `PUT /v1/volumes` make the volume in the `sync_mode` asked
  (absent: `drive`, as before); a bad value is a 400.
- `PUT /v1/volumes/:name {sync_mode}` on an existing volume of the other
  mode answers `409 sync_mode_mismatch`.
- `PATCH /v1/volumes/:v {"sync_mode": ...}` changes the mode (and schedules
  a drive sync when it becomes `drive`).
- A fork keeps its source's mode.
- A mount pinned to a ref (`ref`) of a drive volume is refused (409), as before.
- `scripts/vol-convert-sync-mode.ts` will not move the org's volumes to drive:
  `--org` with `--execute` stops; otherwise they report `one_sync_mode_off`.

Two pieces of the change stay on for everyone because they are no-ops
without it: volume.sync and the drive log pass over pinned mounts, and a
pinned mount is never sent a view. Before this release a pinned mount could
only exist on a git volume, which neither path touches. They matter after a
switch is turned off again: pinned mounts opened while it was on keep showing
their commit (a restart re-reads the row, it does not re-check the switch).

**On (per org)**: every new block volume and data-volume fork is `drive`
whatever is asked, `PUT` never answers `sync_mode_mismatch`, `PATCH`
`sync_mode` is accepted and changes nothing, pinned mounts work on drive
volumes, and the converter may move the org's git volumes.

Turn it on for one org (writes the global `app_config`; every control plane
picks it up on its next config refresh):

```sh
curl -sS -X PATCH "$CP/internal/admin/org-overrides/$ORG" -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"set":{"volOneSyncMode":true}}'
# then, where the control plane's DATABASE_URL is: report, then convert the quiet git volumes
bun scripts/vol-convert-sync-mode.ts --org "$ORG"
bun scripts/vol-convert-sync-mode.ts --org "$ORG" --execute --max 500
```

Check: a `PUT /v1/volumes/<new name> {"sync_mode":"git"}` for that org answers
201 with `sync_mode: "drive"`; the same call for another org still answers
`git`. Turning it on for everyone is `flags.vol_one_sync_mode = true`, with
`volOneSyncMode: false` on any org to keep out.

Roll back one org:

1. `PATCH /internal/admin/org-overrides/$ORG` with `{"unset":["volOneSyncMode"]}`
   (or `{"set":{"volOneSyncMode":false}}` while the global flag is on). New
   volumes again get the mode asked, at once.
2. Volumes made or converted while it was on stay `drive`. A client that
   opens them with `sync_mode: "git"` (the CompanyOS workspace call) now gets
   `409 sync_mode_mismatch`. Move them back while quiet:
   `bun scripts/vol-convert-sync-mode.ts --rollback --only vol_a,vol_b --execute`
   (rollback is not gated by the switch), or `PATCH /v1/volumes/:v
   {"sync_mode":"git"}` now that PATCH changes the mode again. To find them:

   ```sql
   SELECT id, name FROM volumes
    WHERE org_id = '<org>' AND fs_type = 'block' AND sync_mode = 'drive' AND deleted_at IS NULL
      AND updated_at > '<switch-on time>';
   ```

   Conflict copies a drive merge made in the meantime stay as ordinary files.

## 5. What to watch

During and for one hour after each step:

- **Migrate:** the `[migrate] applied 3: ...` line. Watch for any `ABORTED`
  (55P03, a lock wait) or `SILENTLY SKIPPED` line.
- **Control plane logs:**
  - `column "fs_type" does not exist`, or `relation "volume_sources" /
    "volume_recipe_writes" does not exist`. Either means the migration did
    not land in that region's database: stop the swap.
  - 5xx rate on `/v1/volumes*` and `/v1/sandboxes` creates with volumes.
  - Any `sharedfs_unavailable` on a create that sent no `type`. There should
    be none.
  - `410 gone` on `POST /v1/sandboxes/:id/move`, which means a caller still
    uses the retired route.
- **Host roll:**
  - `GATE FAIL` lines from `deploy-hosts.sh`.
  - `unknown op` command failures in `host_commands`. Expected only for
    `volume.discard` sent to an old host, or `volume.replica.*` sent by an old
    control plane to a new host.
  - Agent boot line `s3: enabled`.
- **Alerts:** the existing volume and create-latency alerts. The
  `sharedfs_*` alerts should stay silent while shared volumes are off.
- **CompanyOS (Kortix orgs):** `PUT /v1/volumes/:name` answers 200/201,
  never 409, and mounts in creates succeed.

## 6. Rollback

| Piece | How to roll back | Notes |
|---|---|---|
| Migrations | Nothing to do: leave them | Expand-only, so the old control plane ignores the new column and tables. Never drop them during a rollback. |
| Control plane | Blue-green swap back to the previous color | Block volumes made by the new control plane are ordinary block rows (`fs_type = 'block'`). With one sync mode off (the default) they are in the mode asked, as before; see the caveat below for orgs that had it on. |
| Hosts | Roll the previous host-agent with `deploy-hosts.sh` | The old agent ignores `pt-sharedfs`. A new agent under an old control plane fails `volume.replica.*` as "unknown op", which is harmless while node share stays off (`flags.vol_node_share_enabled` false). |
| Shared volumes | Remove `PT_SHAREDFS_METAD` from `host.env` and restart the agent | Only needed once shared volumes have been turned on. Existing shared volumes then refuse to mount (503) until it is back. |

**One-mode caveat (control plane rollback).** Only for orgs that had one sync
mode turned on (section 4): their new block volumes are `drive` whatever was
asked. After a rollback, the old control plane answers
`409 sync_mode_mismatch` to `PUT /v1/volumes/:name {sync_mode: "git"}` for
those volumes. That is the call CompanyOS makes. Set them back to git with
`PATCH /v1/volumes/:v {"sync_mode":"git"}` through the old control plane, or
by SQL:

```sql
UPDATE volumes SET sync_mode = 'git'
 WHERE created_at > '<switch-on time>' AND fs_type = 'block' AND sync_mode = 'drive'
   AND org_id IN (<orgs that had volOneSyncMode and open with sync_mode git>);
```

With the switch off everywhere, a rollback needs nothing for sync modes, and
both colors answer the same while they serve together.

## 7. Leftover node-share state

Prod never ran node share: every node request ran private (`flag_off`), and
there are no replicas. The code still tolerates what that path could leave
behind:

- `volume_mounts` with `share_effective = 'node'` on a block volume become
  private at the sandbox's next boot (`vol/mounts.ts`).
- `vol-shares.json` entries without `kind: "sharedfs"` are dropped at agent
  start, and logged, never fatal.
- `volume_node_replicas` rows: nothing reads them any more. Leave them.
- `POST /v1/sandboxes/:id/move` answers `410 gone`. The admin
  `/internal/admin/vol/node-share/{drain,rebalance}` routes answer the
  standard JSON 404.

# giga load lane (2026-10-16)

An isolated Platinum lane for multi-host load: its own CP and 2 Elastic Metal hosts in the
Scaleway bench project (`7ac92d5e-…`, fr-par-1). It never shares capacity with the twin or its
rating queue. Target `lane` is in `/opt/giga/targets.json` and in `verify/giga/deploy/targets.json`.

## Resources

| role | name | Scaleway id | type | IP |
|---|---|---|---|---|
| CP | pt-load-cp | `68a4fd90-a79c-46ec-a1fb-d12d916f3442` | DEV1-L instance | 78.232.61.154 |
| host 1 | pt-load-h1 | `1d03af24-23ec-4d5c-a5ff-17ae4833c793` | EM-I120E-NVME | 195.154.103.233 |
| host 2 | pt-load-h2 | `c893cf30-6bc2-409b-8c7a-70438bbb6c4d` | EM-I120E-NVME | 195.154.103.228 |

## Code and setup

- **CP:** runs prod's code (`GET /` → `git:e4ebc8cd8386`). Unit `platinum-lane-cp`, env
  `/etc/platinum/control-plane.env`.
  - `PT_SBX_DOMAIN=78.232.61.154.sslip.io`, with Caddy terminating preview TLS.
  - `PT_SPAWN_BURST` and `PT_SPAWN_RATE_PER_S` copied from the bench CP, so the eval
    runner's single IP is not throttled.
- **Hosts:** at prod parity (`host-parity.sh`):
  - kernel 6.8.0-88;
  - CH `f3bd0ce07581`, the prod build;
  - `PT_GUEST_KVER=6.8.0-88-generic`, `PT_GUEST_KMOD=1`, `PT_CAS_COMPRESS=zstd`.
- **Access from the bench CP:**
  - hosts: `/root/.ssh/lane_hosts_ed25519` as ubuntu;
  - CP: `/root/.ssh/lane_cp_ed25519` as root.
- **Identities:** 12 orgs with the enterprise override (`limits.org_overrides`). Key files on
  the bench CP:
  - `/etc/giga/lane-user.key`, `lane-orgb.key`, `lane-org-01..10.key`;
  - `/etc/giga/lane-admin.token` (operator);
  - all mode 600.
- **Lock:** `/usr/local/bin/lane-run <label> [--wait S] -- cmd` (`/run/giga-lane.lock`, owner in
  `/run/giga-lane.owner`).
- **Plans using it:**
  - `giga-time-plan` (L3/L16/L17/L18);
  - `giga-more-plan` (L22–L30).

## Fixes applied while finishing it (2026-10-16 ~21:05–21:28 UTC)

- **h2's first install** died at stage 4/10 on a transient 404 downloading a CH asset. Re-ran
  `host-bringup.sh … register`, then applied `host-parity.sh`. h2 had come up with a non-prod
  CH (`db30264c5f07`) and no guest-kernel pin.
- **Spawn limits:** added `PT_SPAWN_*` to the CP env. The eval's create bursts hit "per-IP
  spawn rate limit exceeded" without them.
- **Load scale:** `meta.load_scale = "large"` on the `lane` target, so scenarios use their
  lane sizes.

**Lane proof:** `giga.py run --target lane --cost light` gave 125 pass / 9 fail.
- Lane gaps:
  - 4 volume checks fail: no `pt-volfs` on the lane hosts (build and install it like the
    twin's);
  - E2B is unconfigured on purpose.
- The terminal race reproduces on prod code (see giga-findings.md).
- 2 failures (`state None`) came from an out-of-lock `giga.py sweep` deleting the run's boxes
  (see "Parity fixes, second pass"). 1 (`stop_start_wait_params`) is unexplained and passes 4/4
  alone.

## Cost and teardown

- **Cost:** 1× DEV1-L plus 2× EM-I120E-NVME, hourly, in the bench project. Check the current
  price list before keeping it past the load campaign.
- **Teardown:**
  1. Stop `giga-time-plan` and `giga-more-plan`.
  2. Remove `lane` from both targets.json files.
  3. `bench-scw.sh instance server delete 68a4fd90-… with-volumes=all`.
  4. Delete the two Elastic Metal servers (`bench-scw.sh baremetal server delete <id>`).

## Parity fixes, second pass (2026-10-16 21:10–21:40 UTC)

- **Schema drift:** a fresh CP's migrator applies only the drizzle migrations, not the dated
  `apps/api/migrations/2026-*.sql` files prod got by hand. The lane lacked 10 prod indexes
  (`host_commands_live_build_tpl_idx`, `host_commands_cas_gc_live_host_uq`, `sandboxes_parent_idx`,
  `sbx_cell_peers_idx`, `templates_dynamic_pool_idx`, `bauth_organization_system_admin_uniq`,
  4 × credit_ledger), so load would have seq-scanned where prod uses an index. It also kept
  `webhooks.secret NOT NULL`, so every webhook create returned 500.
  - **Fix:** applied all 31 `2026-*.sql` files in order. Result: 0 errors, 10/10 indexes present,
    0 invalid indexes, and `webhooks.secret` nullable.
  - `bauth_cutover.sql` was deliberately **not** run: it TRUNCATEs the identity tables.
- **Prod capacity and limit config:** the lane ran on code defaults. These 15 keys were copied
  from prod (read-only there) through `PUT /internal/admin/config/<key>` on the CP loopback:
  - `overcommit.ram_alloc_ratio=1.3`;
  - `limits.*`, including the `tiers` table, `org_max_heavy_inflight=40` and
    `disk_autogrow_max_gb=0`;
  - `placement.prefer_polling_hosts`, `unarchive_home_spill_max` and
    `unreported_guest_kernel=6.8.0-88-generic`.
  - `placement.regions` was skipped: it carries prod's API origin.
- **Flags:** set to bench's set (compat_daytona, compat_e2b, volumes_enabled, vol_v1) plus
  prod's archive/reaper behaviour (archive_skip_tarball_when_refs, archive_tarball_reap,
  archived_backup_reap, cas_trash_purge). inference, juicefs, shared volumes and storage nodes
  stay off, because the lane has none of that infrastructure.
- **Org overrides:** the owner org (`admin`, the `lane-user` key) and `giga-iso-b` were on the
  default tier, so every 4-vCPU kortix-twin create returned 400. Both now have the bench-equal
  enterprise override, set with `PATCH /internal/admin/org-overrides/:org {"set":{…}}` on
  loopback.
- **Volumes:** `pt-volfs` is installed on both hosts (the twin's prod-source build). Both hosts
  report `vol_v=6`, ready.
- **Proof interference:** the 2 `state None` failures in the 21:15 proof came from a
  `giga.py sweep --target lane` run outside the lock while the proof ran. Never sweep a target
  without holding its lock.

## Cost (measured)

2 × EM-I120E-NVME at €0.37/h plus DEV1-L at €0.043/h comes to **€0.78/h, about €572/month**
while the lane exists. That is on top of the bench lane's ~€300/month, the budget the owner set
earlier. Keep the lane only for load campaigns, and tear it down between them (rebuild about 1 h).

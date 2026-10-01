# Good-volumes rig

Local test rig for the `feat/good-volumes` branch: a control plane and dashboard on this Mac, a fresh database, the disposable bucket, and the dev fleet over Tailscale. No secret is written in this file. Secrets live in `.rig.env` (mode 600, ignored by git, and listed in the main repo's `.git/info/exclude`).

## Where things are

| Piece | Where |
|---|---|
| Dashboard | http://localhost:3093 |
| Control plane | http://localhost:3092 (the fleet reaches it at http://100.90.243.126:3092) |
| Database | `pt_good_volumes` on local Postgres 16 (127.0.0.1:5432) |
| Object storage | `platinum-storage-bench-disposable`, prefix `gv/` (volume keys at `gv/vol/...`) |
| Logs | `.state/cp.log`, `.state/web.log` |
| Bun | `~/.cache/platinum-rig/bin/bun` (1.4.2; the CP refuses anything older) |

Login: `gv-dev@kortix.ai`. The password is `GV_USER_PASSWORD` in `.rig.env`. The org API key is `GV_API_KEY`, and the super-admin bearer is `ADMIN_TOKEN`. The user is in `PT_ADMIN_EMAILS`, so the admin panel at `/_admin` works too.

## Scripts

| Script | What it does |
|---|---|
| `mkenv.sh` | Writes `.rig.env` once: fresh per-rig secrets, plus the fleet S3 key and vsock-rpc bearer read from allen-metal's `host.env`. The S3 key is checked by fingerprint (`d64bbda4c284`), because the Mac's `apps/api/.env` holds a stale key that gets AccessDenied and looks like a bucket-policy problem |
| `db-reset.sh [--drop]` | Creates the database if needed and applies BOTH migration lanes: the drizzle migrator, then every `apps/api/migrations/*.sql` except `bauth_cutover.sql`. Re-running it is also how a new migration from another lane reaches the rig |
| `up.sh [cp\|web]` | Starts the CP and the dashboard, adopting a healthy process that is already running (the CP uses SO_REUSEPORT, so a blind second start would silently split traffic), then runs `seed.sh` |
| `seed.sh` | Signs up the dev user (a personal org comes with it), mints the API key, sets the volume flags, and upserts the `gv-base` template row. Once hosts are registered it also writes one host-pinned template per host (`gv-base-h1`, `gv-base-h2`) and `.state/hosts.json`. Idempotent: re-run it after the fleet joins |
| `check.sh [--hosts]` | One PASS/FAIL/SKIP line per moving part. `--hosts` adds read-only ssh probes of the fleet and midday |
| `down.sh [cp\|web]` | Stops only this rig's processes. It resolves each PID by port and checks that its cwd is this worktree, and it never pattern-kills |

Teardown: `./down.sh && dropdb pt_good_volumes`. Objects under `gv/` in the disposable bucket can be deleted freely.

## State on 2026-09-24

- The CP and dashboard are up, the user, org and key are seeded, and sign-in through the dashboard works. The bucket is listable from the Mac with the fleet key.
- The drizzle lane holds 102 of 103 files. `0111_vol_v1.sql` from the CP lane is still being written, so it was deliberately not applied: an applied migration that later changes is skipped by hash and leaves a stale schema. Once the CP lane lands, run `./db-reset.sh --drop`, restart with `./down.sh cp && ./up.sh`, and the flags `flags.volumes_enabled` and `flags.vol_v1_enabled` get set by `seed.sh` (this CP build does not know those keys yet).
- The hosts still poll the old unified-volumes rig on `:3082`. They have not been re-homed; see below.
- midday runs the retired `platinum-storage-agent`. Nothing has been changed there.

## Re-homing the fleet (not automated yet)

`deploy-hosts.sh` was not written. The tool-permission layer refused a script that rewrites credentials in the hosts' `/etc/platinum/host.env`, so this is still an operator step. For each of allen-metal (100.85.91.114) and em-trusting-jang (100.84.113.65), these things have to change:

1. **Binaries.** Build the branch for linux/amd64 (`GOOS=linux GOARCH=amd64 CGO_ENABLED=0`, `-X main.agentVersion=git:<sha>`), plus `pt-volfs` (C, libext2fs + libseccomp, built in an `ubuntu:24.04` amd64 container). Install `host-agent` to `/usr/local/bin/host-agent`, which is the path the unit runs; `/opt/platinum/bin/host-agent` is a stale leftover. Install `invm-agent` to `/var/platinum/data/builds/invm-agent`, and `pt-volfs` to `/usr/local/bin/pt-volfs`. Load `ublk_drv` now and at boot.
2. **Template.** Reflink-copy `/var/platinum/data/templates/beapgmlbat7ityy9tgbzywhujqyudop7__seqtest-ubuntu/rootfs.ext4` to `/var/platinum/data/templates/gv__gv-base/rootfs.ext4`, then write the new `invm-agent` into `/usr/local/bin/invm-agent` inside it with `debugfs -w`, and verify it with `e2fsck -fn`. The old `rig-base` rootfs has been evicted on both hosts, so only its manifest file is left.
3. **host.env** (back it up first):
   - `CONTROL_PLANE_URL=http://100.90.243.126:3092`.
   - `ADMIN_TOKEN` = a fresh `htok_` bootstrap token from `POST /v1/admin/hosts/bootstrap-tokens` on this CP, with region `eu-west` and the host's zone. The agent sets aside a host key that another CP minted (`host-api-key.control-plane`) and registers again.
   - `PT_S3_BUCKET=platinum-storage-bench-disposable` and `PT_S3_PREFIX=gv`. The endpoint, region and key stay as they are. The contract derives volume keys and the vol config fingerprint (`endpoint|region|bucket|P/vol/`) from the host's `PT_S3_*`, and the CP has to match that exactly. `gv-base` is local-only, so template CAS never reads the old bucket.
   - `PT_VOL_BACKEND=ublk`.
4. **Restart** `platinum-host-agent`, with the usual gates: the unit is active, the live cloud-hypervisor count did not drop, and the host shows `ready` in `GET /v1/admin/hosts` with `volV=1`. Then re-run `./seed.sh` for the pinned templates and `./check.sh --hosts`.

jang had 2 live VMs from the old rig on 2026-09-24. allen-metal had none.

## midday (L2 block cache)

midday-hot-storage (100.110.106.21) has 16 cores, 60 GiB of RAM and 878 GiB free on `/` (md1, RAID1 NVMe), and it runs the retired storage agent. It is held until vold exists. The contract names the flag (`flags.vol_l2_enabled` becomes `policy.l2`) but not the L2 server's binary, port or protocol. The spike ran `l2d` on `:18470`, plain HTTP GET/PUT over the tailnet, filled by compute hosts with no bucket credentials on midday. Preparing midday means: stop and disable `platinum-storage-agent`, give the L2 a data directory on `/`, and install whatever binary lane B ships.

## Host firewall: the control plane's tailnet address is not persisted

Each host's `/etc/nftables.conf` lets `:18048` in only from the addresses in `chain vsock_rpc`, and there the rig's CP (`100.90.243.126`, the Mac on the tailnet) is missing: allen-metal carries it only as a runtime rule. After em-trusting-jang was hard-reset on 2026-09-24 it came back without it, so the CP cannot reach its RPC or gateway (`proxy_reachable=false`) and places nothing there. The fix is an operator step on each host: add `ip saddr 100.90.243.126 accept` to `chain vsock_rpc` in `/etc/nftables.conf` and to the live chain (`nft insert rule inet platinum_filter vsock_rpc ip saddr 100.90.243.126 accept`). Until then, do not reboot allen-metal: it would lose the rule too.

## Hazards

- **SO_REUSEPORT:** `check.sh` asserts exactly one listener on :3092. Two CPs on one database also fight over the leader lease.
- **Do not touch** the suna processes on :3000, other rigs' CPs (:3082 and others), or `apps/api/.env` on the Mac (stale S3 key).
- **Parallel lanes share this worktree's git index.** Nothing here runs git mutations. The `node_modules` symlink here (ignored by git) only lets `tsc` see `bun-types`.

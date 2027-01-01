# sharedfs on FoundationDB: runbook

Shared-volume metadata (`pt-sharedfs metad`) moves from Postgres to a FoundationDB cluster of its own,
EU first. This is how to build, run, back up, restore and cut over to it. The scripts are in
`infra/fdb/`, the units in `infra/systemd/`; each script's header has its full usage.

Everything marked **not verified** has not run on a real box yet. The scripts are tested with faked
FoundationDB tools (`infra/test/fdb-scripts.test.sh`, `infra/test/fdb-watch.test.sh`); the first real
run is the lab rehearsal below.

## Layout

| | |
|---|---|
| Boxes | 3 × Scaleway EM-I220E-NVMe (AMD EPYC 8124P 16 cores / 32 threads, one NUMA node, 119 GB, 2 × 960 GB datacenter NVMe), Ubuntu 24.04, one private network |
| FoundationDB | 7.3.81 (`infra/fdb/versions.sh`; the lab bench ran 7.3.79), `double` redundancy, Redwood engine, 3 logs, 2 commit proxies, 1 GRV proxy, 1 resolver (what 6 stateless processes recruit; the lab asked for 3 and 2 and got these), 3 coordinators (one per box) |
| Processes per box | `:4500`, `:4501` stateless (`:4500` also the coordinator), `:4502` transaction (log), `:4503`-`:4508` storage, one `backup_agent`: 27 processes, 18 storage servers |
| CPUs | fdbserver (all of `foundationdb.service`) on cores 0-11 and their SMT siblings 16-27; metad on cores 12-15 and 28-31 (systemd `CPUAffinity` drop-ins) |
| metad | on boxes A and B (`platinum-sharedfs-metad-fdb`), ports 7600 ops, 7601 chunks, 7602 file API |
| Disks | root: the stock RAID1 over both NVMe, ~100 GiB, the OS only. Log disk `/var/platinum/fdblog` (label `pt-fdblog`, the first NVMe): the transaction log. Data disk `/var/platinum/data` (label `pt-fdbdata`, the second NVMe): the storage servers in `foundationdb/`, metad's chunk cache in `sharedfs/`. ext4, no RAID |
| Memory | 9 fdbserver × 8 GiB (the default) = 72 GB of 119; swap off (`install-fdb-box.sh` runs `swapoff -a` and comments the swap lines out of `/etc/fstab`): a paged-out fdbserver stalls every commit it serves, while one the OOM killer takes is restarted by fdbmonitor |
| Chunks | in S3 (`-durability s3`, as today); the local chunk dir is a bounded cache (`-cache-max`, 200G by default) |
| Firewall | nft table `inet platinum_base` (input policy drop; SSH from `--ssh-from`, required) and `inet platinum_fdb` (4500-4509 and 7600-7602 from the private CIDRs only), each loaded by its own unit; foundationdb and metad `Require=` both, so neither listens when a ruleset fails to load. Apply a change with `systemctl reload`, never restart (that restarts fdbserver and metad) |
| Backups | continuous `fdbbackup` to a bucket of its own on Scaleway Object Storage nl-ams |

This is the layout the lab bench ran on three EM-I220E-NVMe boxes (2026-11-29, FDB 7.3.79, same roles
and process counts, same pinning). What it measured (two load boxes, 50-100 client hosts):

- 5,000 writers at 0.1 creates/s each (500/s): create+write+fsync p50 3.8 ms, p99 26.2 ms, 0 errors.
  10,000 writers at 0.1/s (1,000/s): p99 45.6 ms.
- 5,000 writers at 1/s (5,000/s): p99 37.5 ms with the load boxes' client cache on tmpfs; 565 ms with
  it on a network block volume (see Hosts: the client cache).
- Disk fsync (fio, 4 KiB, qd1) p99 0.10-0.15 ms on these drives. During 500 creates/s the log NVMe ran
  454 writes/s at 0.8% util, the storage NVMe 0.4%; the box was 94% idle, metad used 0.8 of its 4 cores.
- One FDB box killed (all its processes) under load: writes stalled ~10.8 s while the cluster
  recovered, then resumed; 0 errors, 0 acknowledged files lost. One metad killed: no second without
  acknowledgements, clients moved to the other.
- Every acknowledged file of every run read back (5.2 M files, 0 missing, 0 wrong).

Not measured on this layout: 7.3.81 itself, a dead NVMe (as opposed to a whole box), the chunk cache
writing to the data disk under load, and a run longer than 5 minutes.

Why no RAID under FDB data, and the log on its own disk: the log's fsyncs are the commit path, and on
their own NVMe they never queue behind storage writes. FDB already keeps two copies on two boxes. A
dead NVMe takes that box's log or storage servers out of the cluster, which re-replicates onto the two
other boxes and loses nothing; until the disk is replaced the cluster has no margin for a second
failure (as with a box down). A mirror would protect the box, not the data, at half the capacity, and
make the log share every storage fsync. `install-fdb-box.sh` documents how it finds the two disks.

`-peer` is off unless `install-metad.sh --peer` is given (section "Pair the metads"). It is not
needed for durability: `-durability s3` acknowledges a chunk only once S3 holds it
(`docs/internal/sharedfs-deploy.md`, "Chunks on more than one disk"), so neither metad's cache holds
the only copy of anything. Pairing is for speed (a streamed peer copy, one S3 upload per chunk per
pair), and it costs availability: see that section.

Capacity: storage is the data disk only, ~850 GB a box (960 GB less the root partition), shared with
metad's chunk cache (`-cache-max`). `double` keeps two copies across three boxes, so the cluster holds
about 1.2 TB of logical data, less the cache and the free space FDB needs to move data (`fdb-watch`
warns at 20% free). Growing means adding boxes (Add a box), not bigger disks.

## Hosts: the client cache

Each shared-volume mount is a `pt-sharedfs` client with a cache directory of its own:
`$DATA_ROOT/sharedfs/<volume>/cache` (`hosts/host-agent/cmd/host-agent/sharedfs.go:119`, `:396`,
`:416`; `DATA_ROOT` defaults to `/var/platinum/data`, `main.go:126`). It holds the client's lease
journals: one file per lease, written under the lease's lock before a create is acknowledged and
fsynced once a second for every dirty lease (`JournalSync`, `hosts/sharedfs/internal/client2/client.go:120-121`).

**Put it on local NVMe, never on network block storage.** In the lab, 2,500 leases per client box made
~2,000 small fsyncs a second; on a 40 GB network block volume that filled ext4's journal, and creates
waited in `jbd2_log_wait_for_space` for hundreds of milliseconds: p99 413-565 ms against 37.5 ms with
the same load and the cache on tmpfs, the servers ~87% idle in both. Before a host mounts shared
volumes, check `findmnt -T /var/platinum/data/sharedfs` names a local NVMe device (which disk each
production host's `DATA_ROOT` is on is **not verified** here); one on a network volume must move it. The same rule holds for load generators: a bench whose
client cache is on a network disk measures that disk.


## Build

`pt-sharedfs` with the FoundationDB store is CGO and links `libfdb_c.so`; hosts keep the static build.

```
infra/fdb/build-sharedfs-fdb.sh                    # docker, the host build's Go image -> dist/pt-sharedfs-fdb
infra/fdb/build-sharedfs-fdb.sh --native           # linux/amd64 with Go and gcc (CI's sharedfs Go lane)
PT_BUILD_SHAREDFS_FDB=1 infra/build-host-binaries.sh   # host binaries and pt-sharedfs-fdb
```

The headers and `libfdb_c.so` come from the pinned `foundationdb-clients` package (sha256 in
`versions.sh`), the one the boxes install. The build fails if the binary does not link `libfdb_c.so`
or needs a glibc newer than Ubuntu 24.04's 2.39. `pt-sharedfs version` prints `git:<sha>+fdb7.3.81`.
Every host roll (`deploy-hosts.yml`) also builds it and keeps it as the run's artifact
`pt-sharedfs-fdb-<sha>` for 30 days; nothing installs it automatically.

## Bring-up

Before: three boxes rented in the same private network (tell Allen what, where and the monthly cost
first), and a repo checkout copied to each (`/root/platinum`). Install each with Scaleway's custom
partitioning: root (~100 GiB) as the RAID1 over both NVMe, and the rest of each NVMe as one partition
with no filesystem (`install-fdb-box.sh` formats them). Before anything runs on them, run the lab
bench on the pinned version (the bench ran 7.3.79, the pin is 7.3.81). Every command runs as root on the box
unless it says otherwise.

1. Cluster file, once, anywhere:
   `infra/fdb/make-cluster-file.sh 10.x.x.A 10.x.x.B 10.x.x.C > fdb.cluster`. Copy it to every box.
   Keep it with the inventory: it names the cluster.
2. On each box:
   ```
   infra/fdb/install-fdb-box.sh --private-ip <this box> --allow-cidr <private CIDR> \
     --cluster-file /root/fdb.cluster --sentry-dsn-from <a host.env with PT_SENTRY_DSN> [--yes]
   ```
   `--yes` only when it reports the two partitions it would format (they are wiped): the first, by
   name, becomes the log disk. `--log-dev`/`--data-dev` name them instead. A second run finds the
   `pt-fdblog`/`pt-fdbdata` labels and formats nothing. `--fdb-cpus` changes the fdbserver pin
   (default `0-11 16-27`, the EM-I220E); the script warns on a box without 32 CPUs.
   `--render /tmp/x` shows every file it would write without touching anything.
3. On box A, once all three are installed:
   `infra/fdb/install-fdb-box.sh ... --configure-new` runs
   `configure new double ssd-redwood-1 logs=3 commit_proxies=2 grv_proxies=1 resolvers=1`
   (`FDB_CONFIGURE_NEW` in `infra/fdb/lib.sh`). `fdbcli --exec 'status details'` must show 27
   processes, `double`, `Healthy`. `taskset -cp <pid>` on any fdbserver reads `0-11,16-27`; `swapon --show` prints nothing.
   A cluster configured with the earlier request of 3 commit and 2 GRV proxies:
   `fdbcli --exec 'configure commit_proxies=2 grv_proxies=1'` makes its configuration say what runs.
   A cluster configured now is for burn-in and the lab bench only: the cutover wipes it (Cutover, why).
4. metad on boxes A and B (installed, not started):
   ```
   infra/fdb/install-metad.sh --binary ./pt-sharedfs-fdb --private-ip <this box> \
     --from-env /root/sharedfs-metad.env [--cpus "12-15 28-31"]
   ```
   `--from-env` is a copy of the current metad's `/etc/platinum/sharedfs-metad.env`. The new
   `/etc/platinum/sharedfs-metad-fdb.env` keeps its token, S3 keys and flags and replaces the store,
   addresses and chunk dirs. It refuses a binary that is not an fdb build or does not resolve
   `libfdb_c.so`. `--cpus` (default `12-15 28-31`) pins metad off fdbserver's cores.
5. Backups (below) and the watch: `systemctl list-timers platinum-fdb-watch.timer` on every box,
   `jq . /run/platinum-fdb/status.json`. Until the backup runs, set
   `PT_FDB_WATCH_BACKUP_REQUIRED=0` in `/etc/platinum/fdb-watch.env` or it pages.

Not verified: the server package's first start with our cluster file already in place (the script
writes the cluster file first so the package does not create a one-node database), fdbmonitor picking
up the rewritten `foundationdb.conf`, `getrangekeys`/`getversion` output formats the reset and restore
parse.

## Monitoring

`fdb-watch.sh` runs every minute on each box (`platinum-fdb-watch.timer`), reads `status json`, writes
the essentials to `/run/platinum-fdb/status.json`, and alerts through
`infra/scripts/onfailure-alert.sh` (Better Stack via `PT_SENTRY_DSN`, and `PT_ONFAILURE_URL`), the path
every other box alert uses. The destinations are the hosts': `PT_SENTRY_DSN`, `PT_SENTRY_ENV` and
`PT_ONFAILURE_URL` as `infra/scripts/host-install.sh` writes them into a host's
`/etc/platinum/host.env`. `install-fdb-box.sh --sentry-dsn-from <a copy of that file>` copies those
three keys (nothing else) into `/etc/platinum/fdb-box.env`, which the watch unit loads, and warns when
neither destination is set. An alert repeats every 30 minutes while it holds. Cluster-wide checks run
only on the box holding the cluster controller, so one condition is one alert. Thresholds are in
`/etc/platinum/fdb-watch.env` (`PT_FDB_WATCH_*`, see the script); they are starting values, not
measured limits.

| Key (`platinum-fdb-<key>`) | From | Warn | Page |
|---|---|---|---|
| `unreadable`, `unavailable` | every box | | status json fails, or the database is unavailable |
| `fdbserver_down`, `metad_down` | every box | | the unit is down (metad: only once enabled) |
| `disk_low_local` | every box | < 20% free | < 10% free |
| `redundancy_degraded` | leader | data distribution unhealthy | fewer than 2 replicas, or no zone may fail without data loss |
| `redundancy_mode`, `unconfigured` | leader | | not `double`, or no database |
| `coordinators` | leader | one unreachable | half or more |
| `processes_missing` | leader | fewer than 27 | |
| `commit_latency` | leader | probe > 100 ms | > 500 ms |
| `read_latency` | leader | read or start probe > 100 ms | |
| `queues` | leader | storage queue > 0.9 GB or log queue > 1.5 GB | |
| `storage_lag` | leader | data lag > 10 s or durability lag > 60 s | |
| `disk_low_cluster` | leader | a process < 20% free | < 10% |
| `backup` | leader | not restorable yet, or > 15 min behind | no agents, not running, paused, > 1 h behind |

metad's own health is the existing alert-cron check: after the cutover, add both metads to the
control plane's `PT_ALERT_SHAREDFS_METAD_STATS` (`http://<A>:7601/stats,http://<B>:7601/stats`) for
`sharedfs_metad_down`, chunk disk, S3 pending and error rate (`apps/api/src/sharedfsHealth.ts`). Not
before: a metad that is not running yet pages there.

A dead-man check for the whole cluster: if all three boxes die, no watch runs; alert-cron's
`sharedfs_metad_down` and the hosts' `sharedfs_metad_unreachable` page.

## Backup and restore

Continuous backup: snapshots spread over `FDB_BACKUP_SNAPSHOT_SECONDS` (a day) plus the mutation log
streamed all the time, so the restorable point trails by seconds to minutes (`backup_lag_s` in
`status.json`). Expired daily: older than 14 days, never below 7 restorable
(`platinum-fdb-backup-expire.timer`).

Set up (the bucket is a new billed resource: tell Allen first):

1. A bucket of its own in nl-ams and an IAM key limited to it. Not the chunk bucket, and not a prefix
   of another bucket: a backup URL names a bucket and a backup name but no key prefix, and FDB writes
   `data/<name>/...` and `backups/<name>...` at the bucket's root.
2. On every box, `/etc/platinum/fdb-backup.env`, root, mode 0600 (`fdb-backup.sh` refuses anything
   else): `FDB_BACKUP_ACCESS_KEY`, `FDB_BACKUP_SECRET_KEY`, `FDB_BACKUP_BUCKET` (the header of
   `fdb-backup.sh` lists the optional ones). Never in the repo.
3. On every box: `infra/fdb/fdb-backup.sh setup` writes the agents' credentials
   (`/etc/foundationdb/blob-credentials.json`, 0400, user foundationdb: the agents run as it) and adds
   it to `[backup_agent]`.
4. Once, on any box: `infra/fdb/fdb-backup.sh start`. A backup is restorable only after its first
   full snapshot, which fdbbackup spreads over the snapshot interval, so `start` takes the first one over
   `FDB_BACKUP_FIRST_SNAPSHOT_SECONDS` (an hour), waits up to twice that for "restorable but
   continuing", then widens the snapshots to daily (`fdb-backup.sh daily`: `fdbbackup modify -s` and
   `--active-snapshot-interval`). If the wait runs out, run `daily` once `status` reads restorable;
   the daily expire timer runs it as well. Enable expiry on one box:
   `systemctl enable --now platinum-fdb-backup-expire.timer`.

TLS: FDB sets no CA bundle of its own, and without one every HTTPS connection to the bucket fails
certificate verification (the first production cluster, 2026-11-29). The agents get
`tls-ca-file = /etc/ssl/certs/ca-certificates.crt` in `[backup_agent]` (`install-fdb-box.sh`, and
`fdb-backup.sh setup` for a box installed before), `fdbbackup`/`fdbrestore` get `FDB_TLS_CA_FILE` from
the scripts (`fdb_s3_tls`, `infra/fdb/lib.sh`). Run by hand, export it first.

### Restore drill (monthly, and before the cutover)

Into a scratch cluster, never the live one:

1. Bring up a scratch cluster (one box is enough: `configure new single ssd` by hand) in the same
   private network, with `fdb-backup.sh setup` on it (the destination's backup agents perform the
   restore), the fdb `pt-sharedfs` binary, and `systemctl stop platinum-fdb-watch.timer`.
2. On it:
   ```
   infra/fdb/fdb-restore.sh --dest-cluster-file /etc/foundationdb/fdb.cluster \
     --expect-min-inodes <a count read from the live store> [--timestamp ... --target-unix ...]
   ```
   It refuses a destination with keys, without backup agents, or already past the restore version;
   restores to one resolved version V; runs `advanceversion V+1e8`; then checks the read version is in
   (V, V+6e8], that the backup canary (`\x01platinum/backup-canary`, written each minute by the live
   cluster's watch) is at most 15 minutes older than the restore point, and that
   `pt-sharedfs metad-reach -kv fdb -all -count` walks every volume of the restored store. Last,
   `metad-reach -all -verify` checks that every chunk the restored history names is still in the
   bucket (recipe and packs, trash included) and reads `--verify-read` of them whole; it takes the
   bucket settings and keys from `--metad-env` (default `/etc/platinum/sharedfs-metad-fdb.env`, copy
   the live metad's onto the scratch box). The backup keeps restore points (7 to 14 days) longer than
   the object sweep keeps an unreferenced chunk, so an older restore point can fail here: only a pass
   of this step means the restore is readable. `--metadata-only` skips it and says so.
3. Optional, deeper: start a metad on the scratch cluster with `-files` on loopback and no clients,
   read a few files through the file API, compare with the live volume.
4. Record the restore time and the canary age. Delete the scratch box.

In a disaster the same script restores into the wiped production cluster (`fdb-reset.sh` first, then
`fdb-restore.sh`, then metad as in Cutover step 9). Writes after the restore point are lost; clients
holding acknowledged ops resend them with their ids when they reconnect.

## Cutover from Postgres

A fenced stop-and-copy: no metad serves either store while the copy runs, so the copy is exact and
nothing is written twice. The copy tool is `pt-sharedfs metad-kvcopy` (PR #3824, not on main as this
is written: build from it or wait for it to merge).

Why the cluster is wiped at the start of the window. metad on FoundationDB uses commit versions as
its stamps and as its history clock (GC's "24 h ago" is counted in versions, about 10⁶ a second).
The copy carries the Postgres stamps, about 10⁹ today. The target must read above the source stamp
(kvcopy refuses otherwise and prints the `advanceversion` to run) and at most 6×10⁸ above it (600 s),
or every copied write looks that much older to GC and history is collected early. Versions only move
forward, and a database counts from its `configure new`: one configured more than about 10 minutes
before the copy is already too far ahead. So the window starts with `fdb-reset.sh`.

Before the window (each a separate, announced change):

- This PR's control plane deployed, so `PT_SHAREDFS_FILES_URL` may be a list.
- The FDB cluster healthy for days, the lab rehearsal (below) done, a restore drill passed.
- **Pre-stage the addresses**, a host roll and a control plane env change (prod config: Allen's go):
  - every host: `PT_SHAREDFS_METAD=<cp>:7600,<A>:7600,<B>:7600`;
  - the control plane: `PT_SHAREDFS_FILES_URL=http://<cp>:7602,http://<A>:7602,http://<B>:7602`.

  The host agent reads it at start and passes it to each client (`-metad`,
  `hosts/host-agent/cmd/host-agent/sharedfs.go:63`, `:414`), so it takes a roll and the clients'
  handover; check `pgrep -a pt-sharedfs` on a host shows the new list. A client starts on an address
  picked from its id (`wire.StartIndex`, `hosts/sharedfs/internal/wire/failover.go:22`) and moves to
  the next when a connect fails (`client2/conn.go:76-82`). While the FDB metads are not running
  (their unit refuses to start, see step 9), every client ends up on the Postgres metad as today.
  **The rule this relies on: never have a Postgres metad and an FDB metad running at the same time.**

The window (rehearse it on the lab first and write down each step's time; the budget from step 4 to
step 6 is 10 minutes):

1. On every FDB box: `systemctl stop platinum-fdb-watch.timer` (it would page the reset, and its
   canary key is the only non-metad key in the cluster).
2. Fence. On the control plane box: `systemctl stop platinum-sharedfs-metad` and
   `systemctl mask platinum-sharedfs-metad` (mask: nothing may start it again). Every mount's
   operations now wait; acknowledged writes stay in each client's journal and are resent later.
3. Check nothing else writes the store:
   `SELECT count(*) FROM pg_stat_activity WHERE application_name = 'sharedfs-metad'` reads 0
   (metad's connections carry that name, `internal/metad/kv_pg.go:259-260`).
4. Fresh FDB: from a machine with SSH to all three boxes:
   `infra/fdb/fdb-reset.sh --boxes ubuntu@A,ubuntu@B,ubuntu@C --yes-wipe-fdb-cluster`. It refuses
   while any FDB metad runs or the cluster holds sharedfs keys; it removes
   `/etc/platinum/sharedfs-metad-fdb.copied`, wipes the data and log directories, runs
   `configure new` with the layout's roles, prints the version.
5. Dry run, on box A with the source DSN in `SFS_PG_DSN`:
   `pt-sharedfs metad-kvcopy -from-kv pg -to-kv fdb -to /etc/foundationdb/fdb.cluster`.
   It prints the source stamp, the target version and the `advanceversion` to run. Run it at once:
   `fdbcli --exec 'advanceversion <the printed value>'`, and the dry run again: it must now pass.
6. Copy: the same command with `-apply`. It copies, then compares both stores.
7. Verify: `pt-sharedfs metad-reach -kv pg -all -count` and
   `pt-sharedfs metad-reach -kv fdb -cluster /etc/foundationdb/fdb.cluster -all -count` print the same
   inodes, list blocks and chunks.
8. Backup: `infra/fdb/fdb-backup.sh start` (the reset ended the old one), and start the watch timers
   again.
9. Serve: on boxes A and B, `touch /etc/platinum/sharedfs-metad-fdb.copied`, then
   `infra/fdb/install-metad.sh ... --start` on A, check `journalctl -u platinum-sharedfs-metad-fdb`
   and `curl http://<A>:7601/stats`, then B. Clients reconnect to them, resend unanswered ops (the
   copied idempotency records answer the ones already applied) and resume their streams.
10. Check: the hosts' `sharedfs_metad_unreachable` clears, a dashboard file read works (the file API
    list), add both metads to `PT_ALERT_SHAREDFS_METAD_STATS`.

After: drop `<cp>` from both lists in the next host roll and control plane env change. Keep the
Postgres store, untouched, until the rollback window is over; then follow the provisioning owner's
decision on the database.

### Rollback rule

Roll back **only before step 9**, while no write has reached FoundationDB: unmask and start
`platinum-sharedfs-metad` on the control plane box. The Postgres store is exactly as it was at the
fence, and the FDB metads cannot start (no `.copied` file).

From step 9 on, writes land in FoundationDB only. Starting the Postgres metad then would serve an
older copy of every volume beside the new one: never do it. A problem after step 9 is fixed forward
on FoundationDB, or by restoring its backup (Backup and restore).

### Lab rehearsal

On the lab cluster (not in use by anyone else at the time) with a copy of a real store: steps 4-9 end
to end, timed; the restore drill; one box powered off under load (redundancy degrades, the watch
pages, mounts keep working); a metad killed (clients and the control plane's file API move to the
other).

## Add a box

1. Install it (Bring-up step 2) with the current cluster file (`/etc/foundationdb/fdb.cluster` from a
   live box: FDB keeps it current). It joins with its nine processes; data distribution moves shards
   onto it.
2. With five boxes, move to five coordinators so two may fail:
   `fdbcli --exec 'coordinators auto'`. FDB rewrites every box's cluster file.
3. `PT_FDB_WATCH_PROCESSES` to the new count on every box.

## Replace a box

A box that is gone, or one to retire:

1. Exclude its processes so its data is re-replicated first (a live box: wait until the command
   returns; it reports when the processes can be removed safely):
   `fdbcli --exec 'exclude <ip>'` (every process on that address, 4500-4508).
   For a dead box, `exclude failed <ip>:...` (only once it can never come back: FDB treats its data as
   lost).
2. If it was a coordinator: `fdbcli --exec 'coordinators auto'` (or name three healthy boxes).
3. Install the new box (Add a box), then `fdbcli --exec 'include <old ip>:...'` only if the address is
   reused.
4. If it ran metad: install metad on the new box, `touch /etc/platinum/sharedfs-metad-fdb.copied`,
   `--start`, and replace its address in `PT_SHAREDFS_METAD`, `PT_SHAREDFS_FILES_URL` and
   `PT_ALERT_SHAREDFS_METAD_STATS`.

A dead NVMe takes the processes on it out (the log if it was the first disk, the six storage servers
if the second); data distribution re-replicates their data onto the other boxes (`status details`,
`fdb-watch` `redundancy_degraded`). Wait for `Healthy`, then have the disk replaced, partition it as at
bring-up and run `install-fdb-box.sh` again: it refuses while only one label exists, so first
`mkfs.ext4 -L <the missing label> <the new partition>` by hand. The processes start empty and data
distribution fills them. If the NVMe also carried half of the root RAID1, re-add it to that mirror
(`cat /proc/mdstat`, `mdadm --manage <md> --add <partition>`).

## Upgrade FoundationDB

Patch releases of 7.3 (7.3.x to 7.3.y) are protocol-compatible and roll one box at a time:

1. Bump `infra/fdb/versions.sh` (version and both sums, from the release page) and run
   `infra/test/fdb-scripts.test.sh`.
2. One box at a time: `infra/fdb/install-fdb-box.sh` with the same arguments (it installs the new
   packages; fdbmonitor restarts the processes), wait for `status details` to read `Healthy` with all
   processes, then the next box.
3. Rebuild and ship metad against the new client (below), one metad at a time.

A minor or major version (7.3 to 7.4) is not a rolling upgrade: all servers restart together and the
clients need the new protocol (the multi-version client). Plan it separately; not covered here.

## Pair the metads

A pair: each metad runs with `-peer http://<other>:7601`. A chunk PUT to either is stored on both
before it is answered, and with `-durability s3` in S3 too; one node uploads each chunk. The one-upload
and streamed-copy behaviour needs a metad build with `hosts/sharedfs/internal/metad/pair.go`. On an
older build pairing only adds a peer round trip to every chunk PUT, and both nodes upload every chunk.
Do not pair until both boxes run such a build.

What changes and what does not:

- Durability: unchanged for every volume. The ack still waits for S3 (`-durability s3`). The peer copy
  is in addition, and the chunk format, keys and recipes do not change. Keep `-durability s3` on both
  boxes: the node that uploads a chunk is chosen from its own `-durability`, so different values on the
  two boxes mean either both upload or both defer to the other.
- Availability: a paired metad answers chunk PUTs 503 while its peer is down, and clients retry the
  other metad, which is the peer. While either box is down, chunk writes on every shared volume wait.
  A client gives up on a write after 60 s (4 x its 15 s request timeout) and the write fails
  (ETIMEDOUT). Reads still work: a chunk not in the local cache is asked of the peer, then read from
  S3; a peer that drops packets instead of refusing them holds that read up to the 30 s peer request
  timeout. Unpaired, either metad serves alone.
- Clients and the host-agent: no change and no roll. `PT_SHAREDFS_METAD` already lists both metads.
- FoundationDB: no change. Pairing is in the chunk store only; it adds no transactions.

Rollout (one box at a time; needs the owner's go for production):

1. Both boxes run a build with `pair.go`. On each, `curl -s http://<ip>:7601/stats | jq .chunks`
   lists `pair_streamed`.
2. On each box, render without installing and compare the args (secrets stay in the file):
   `infra/fdb/install-metad.sh --private-ip <A> --peer <B> --from-env /etc/platinum/sharedfs-metad-fdb.env --cache-max <current> --cpus "<current>" --render /tmp/pair`
   then `diff <(grep ^METAD_ARGS= /etc/platinum/sharedfs-metad-fdb.env) <(grep ^METAD_ARGS= /tmp/pair/etc/platinum/sharedfs-metad-fdb.env)`.
   The only difference must be ` -peer http://<B>:7601`. Pass the box's current `--cache-max` and
   `--cpus`: they are rendered again from the arguments, not kept.
3. Box A: the same command without `--render`, with `--force-env --start`. The restart is the
   usual one: clients fail over to B. While A is paired and B is not, A's PUTs are also copied to B,
   and B uploads those copies itself, so S3 gets them twice; B's own PUTs are as before.
4. Check A: `journalctl -u platinum-sharedfs-metad-fdb | grep 'metad listening' | tail -1` shows
   `peer="http://<B>:7601"` and `durability=s3`; `/stats` `.chunks.peer_fails` stays at 0 while
   `peer_puts` grows.
5. Box B: steps 2 to 4 with `<A>` and `<B>` swapped. B's restart is the one moment the pair costs:
   A's chunk PUTs answer 503 until B is back, so writes wait for B's restart (seconds; RestartSec=2).
   Do it when writes are light.
6. On both, `pair_peer_confirmed` grows and `s3_put_bytes` grows about half as fast as before for the
   same writes.

Rollback: on each box, B first, then A, the same command without `--peer`, with `--force-env --start`
(step 2's diff shows `-peer` removed). B's restart again makes A's writes wait for a few seconds. A
deferred chunk is never lost: a node restarted unpaired queues every chunk it has not confirmed in S3
for upload at start.

## Ship a new metad

Take `pt-sharedfs-fdb` from the host roll's artifact (or build it), then on box A:
`infra/fdb/install-metad.sh --binary ./pt-sharedfs-fdb --private-ip <A> --from-env <env> --start`
(it installs by rename after running `version`), check it, then box B. Clients fail over to the other
metad while one restarts. Ship metad before the clients that need it.

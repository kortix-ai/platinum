# sharedfs: deploying metad and the client

One binary, `pt-sharedfs`, is both halves of a shared volume:

- `pt-sharedfs metad`: the metadata service, stateless, next to the control plane
  (unit `infra/systemd/platinum-sharedfs-metad.service`).
- `pt-sharedfs mount`: the client. The host agent runs one per volume on every host that serves
  shared volumes (`hosts/host-agent/cmd/host-agent/sharedfs.go`); nobody starts it by hand.

`infra/build-host-binaries.sh` builds it into `dist/pt-sharedfs`, stamped with the same
`git:<sha>` as the host agent (`pt-sharedfs version` prints it; metad logs it at start).

## Shipping a new client to hosts

`infra/deploy-hosts.sh` does it on every roll. Nothing else replaces the binary on a host.

1. Before the agent restart it stages the new binary beside `PT_SHAREDFS_BIN`
   (default `/usr/local/bin/pt-sharedfs`) as `.pt-sharedfs.new`, after running
   `pt-sharedfs version` with it. A binary that does not run there fails the roll
   (`GATE FAIL ... exit 38`) before anything is swapped. Identical bytes are not staged.
2. After the agent restart and every gate pass, it renames the staged file over
   `PT_SHAREDFS_BIN`. Never copy over the file in place: the agent hashes it, and a half-written
   file would be tried as a new client.
3. The agent sees bytes that differ from what each client runs and hands each volume over
   (`sharedfs_handover.go`): a client of the new binary mounts in the volume's other slot, the
   volume daemon moves the guests' sessions onto it, and the old client gets SIGTERM, commits what
   it still holds to metad, and exits. Sandboxes keep their mounts the whole time.
4. The roll waits up to `PT_SHAREDFS_HANDOVER_WAIT_SECONDS` (60) and prints how many volumes moved.
   A failed handover leaves the old client serving and is retried by the agent after 10 minutes,
   so it only warns. Look for it later with
   `journalctl -u platinum-host-agent | grep 'sharedfs: handover of'`.

Do not restart or kill clients to pick up a new binary: an old client can still hold acknowledged
writes that are only in its journal.

## Running metad

`/etc/platinum/sharedfs-metad.env`, mode 0600:

```
SFS_PG_DSN=postgres://...      # the store: schema sharedfs, created by the control plane's migrations
SFS_FILES_TOKEN=...            # equal to the control plane's PT_SHAREDFS_FILES_TOKEN
S3_ACCESS_KEY=... S3_SECRET_KEY=...   # only with -s3-endpoint
METAD_ARGS=-allow <private CIDRs> -files 0.0.0.0:7602 -chunks /var/platinum/sharedfs/chunks
```

Ports: 7600 ops (clients), 7601 chunk HTTP (clients), 7602 file API (the control plane's
`PT_SHAREDFS_FILES_URL`). All private network only; `-allow` filters all three.

Hosts name metad with `PT_SHAREDFS_METAD` in `host.env`, a comma list (`a:7600,b:7600`). A
client's chunk store uses port 7601 on each host of that list, starting with the metad its ops
connection starts on.

## Several metads on one store

Yes: two or more metads can serve one store at once, all active, behind the comma list. No leader
is needed. What makes it safe, from the code:

- **Writes and stamps.** A volume's writes commit in groups under the volume's partition lock, a
  Postgres advisory lock taken as the group transaction's first statement, and the stamp comes from
  the shared sequence inside that lock (`hosts/sharedfs/internal/metad/kv_pgs.go:3-21`, `:223-225`).
  A second metad queues on the same Postgres lock, so a volume's groups stay serial and its
  stamps ascending across processes. A reader's head is read from the same snapshot
  (`sfs_heads`, `kv_pgs.go:14-16`).
- **Leases and recalls** are rows in the store (`lease.go:20-30`). A recall posted through another
  metad reaches the holder's metad through a store watch on the holder's doorbell
  (`lease.go:1055-1066`, `:1097-1099`). On Postgres each process polls its watches every 5 ms
  (`kv_pg.go:39`, `:117-118`), which is the extra latency of a cross-metad recall.
- **File locks** are rows too (`locks.go:1-9`). **Idempotency records** are rows, so an op resent
  to another metad after a failover is answered from the first copy's record
  (`client2/conn.go:21`).
- **Change stream.** Each metad tails each volume's log from the store (`stream.go:17-20`), so a
  change committed through one metad reaches the subscribers of all of them.
- **Trash reclaim** claims its work in the store; two reclaimers never handle one entry
  (`trash.go:364`, `:395`; `TestTrashTwoMetads`, `trash_test.go:233`). Two metads creating one
  volume agree on its id (`volid_test.go:53`).
- **Client failover.** A client dials the next address when one fails or drops
  (`client2/conn.go:77-81`, `:173`) and resumes its stream from its last stamp (`conn.go:87`). Chunk
  reads and writes fall back over the other metads (`client2/http.go:85-126`).

What you must configure, or it is not safe:

1. **Chunks on more than one disk.** With `-durability node` (the default) a chunk a metad
   acknowledged is on that metad's disk alone until its S3 upload (write-behind,
   `store.go:26-38`). Lose that disk first and the file's bytes are gone for every metad. Run two
   metads with `-peer http://<other>:7601 -durability peer`, or any number with
   `-durability s3`. `-peer` names one metad (`store.go:95`), so three or more need `s3`.
2. **The writer cap is per process** (`admit.go:8-21`): N metads admit N×100 writing mounts per
   volume. The control plane's fleet-wide cap is what holds.
3. **The control plane's file API is one URL** (`apps/api/src/vol/sharedfsFiles.ts:48`). Run
   `-files` on every metad and point `PT_SHAREDFS_FILES_URL` at one of them, or at an address that
   moves. If it is down, the dashboard and API file calls answer 503 while mounts keep working.
   The CP does not fail over yet.
4. **Postgres connections:** 16 + 4 per metad (`SFS_PG_CONNS`, `SFS_PG_HICONNS`, `kv_pg.go:211-215`).
5. **Run `metad-gc` from one place**, not from every metad.

Not measured: load on more than one metad against one store (`sharedfs-scaling.md`, Not measured).
The code paths above are tested with several metads (`TestTrashTwoMetads`, the killed-metad cases
in `client2/appendoutcome_test.go:23`) but not benchmarked. Run the bench with two metads before
production.

## Metadata Postgres: size and provisioning request

### Measured cost per file

A real metad on a scratch Postgres 16 with migration 0193's schema; files written through the file
API (22,200 files in three volumes: 1 KiB, 200 KiB, 5 MiB; the 1 KiB files overwritten twice).
Rows are bytes on disk (heap + primary key, after `VACUUM FULL`):

| What | Rows | On disk |
|---|---|---|
| Live state per file: dentry `d`, inode `i`, parent `pa` | 3 | ~115 B per row, **~345 B per file** (names of ~6 characters; ~380 B at ~20) |
| Per write: history `dh`/`ih`/`pah`, log `log`, idempotency records `op` | ~12 | **~2.7 KB per write**, ~1 KB of it the 3 `op` records (~327 B each) |
| Chunk lists of files over 8 KiB | 0 | stored as list blocks in the chunk store, not in Postgres |
| WAL | | ~6.4 KB per file created, ~10.5 KB per overwrite |

A file API PUT is 3 metad ops (3 log rows, 3 op records). Writes from a mount were not measured
separately.

**Postgres keeps every write's rows for good today.** Age-based GC does nothing on Postgres:
`StampAtAge` treats versions as microseconds and Postgres stamps are a counter, so the cutoff comes
out below every stamp (`kv_pg.go:1535-1538`; measured: `metad-gc -keep 0s` deleted 0 rows).
`metad-gc -before <stamp>` works (measured: history and log trimmed to the live rows), but
`TrimOps` still clamps its cutoff to `StampAtAge(5m)` (`histcollapse.go:348`, `:365`), so idempotency
records are never trimmed, whatever the cutoff. Both need fixing before Kortix moves (the GC
item on the sharedfs blocker list).

### At Kortix scale

1.36B files, 17k volumes, 66k commits a day, peak 329 a minute. Files changed per commit is not
known, so two cases:

| | 100 files per commit | 1,000 files per commit |
|---|---|---|
| Live state (1.36B files, ~380 B, +10% directories) | ~570 GB | ~570 GB |
| File writes per day | 6.6M | 66M |
| History + log + ops per day | ~18 GB | ~180 GB |
| Kept with a working 24 h GC | +18 GB | +180 GB |
| Kept today (no GC on Postgres) | +18 GB every day (~6.5 TB a year) | +180 GB every day |
| Peak writes per second (329/min) | ~550 | ~5,500 |
| Peak WAL | ~4-6 MB/s | ~35-58 MB/s |

Moving 1.36B files in writes each file once: ~3.7 TB of history and op records on top of the live
state. `metad-gc -before` reclaims the history and log after the move; the ~1.3 TB of op records stay
until `TrimOps` is fixed. **Fix GC first, then move Kortix.**

5,500 writes a second on one volume is past the measured Postgres limit of a few hundred changes a
second per volume (`sharedfs-scaling.md`). Spread over 17k volumes it is a lighter per-volume load,
but nobody has measured it.

### Provisioning request (for the owner to approve; nothing is created)

- **What:** Scaleway Managed Database for PostgreSQL, PostgreSQL 16, HA (primary + standby),
  dedicated to sharedfs. Not the control plane's PlanetScale database in Frankfurt.
- **Where:** `nl-ams`, the region of the prod hosts, the control plane and the `nl-ams` S3 bucket
  (`docs/prod-bringup-runbook.md:8`, `:120-124`). Private Network only, reachable from the metad
  boxes; no public endpoint.
- **Node:** DB-GP-M (16 vCPU, 64 GB). The primary key alone is ~30% of the table (measured), about
  170 GB at full scale, so it will not fit in RAM. 64 GB holds its upper levels and the hot
  volumes. Budget option: DB-GP-S (8 vCPU, 32 GB).
- **Storage:** 1 TB on Block 15K: ~570 GB live, up to ~180 GB of one day's history, ~30% headroom
  for vacuum. Storage grows online. Do not size for the no-GC case; fix GC.
- **IOPS:** the 15K tier. Expected at peak: WAL ≤ 60 MB/s, a few hundred group-commit fsyncs a
  second, a few thousand random index reads a second.
- **Cost:** prices below are fr-par list prices read 2026-10-16
  (`research_notes/autoeng-loop/eu-regional-db-plan.md:15-26`). Check the `nl-ams` prices and the
  GP-M standby price before approving.

  | Item | Monthly |
  |---|---|
  | DB-GP-M primary | €554 |
  | HA standby (GP-S standby is +€132; GP-M assumed ~2×) | ~€264 |
  | 1 TB Block 15K (€0.1489/GB) | €149 (more if billed per node) |
  | Backups, 7 daily copies of ~1 TB at €0.03/GB, worst case | ~€210 |
  | **Total** | **~€1,180** |

  Budget option (GP-S HA, 1 TB): ~€660 a month.
- **Backups:** the metadata is the only record of every file tree. The chunks in S3 are
  content-addressed and have no names without it. So:
  - automated daily backups, kept 7 days;
  - PITR if Scaleway offers it on this tier (unverified; `reports/IMPLEMENTATION-REPORT.md:243`).
    Without it, take an API backup (`scw rdb backup create`) every hour, for an RPO of 1 h;
  - a monthly restore drill: restore the latest backup to a scratch instance, start a metad on it
    with no clients, check row counts and read a few files through `-files`, then delete the
    instance;
  - the HA standby is not a backup. It replicates a bad write or a wipe at once.

## Alerts

From metad's `GET /stats` on port 7601. Counters are cumulative since the process started, so
alert on their rate (per 5 minutes) and expect them to reset on a restart. The alert config itself
belongs to the bench-alerts work; this is the list.

| Signal (`/stats` path) | Warn | Page | Why |
|---|---|---|---|
| `/stats` unreachable | 1 min | 3 min, or every metad of the list down for 1 min | clients fail over; none left means every mount stalls |
| `chunks.disk_low` | | = 1 | new chunks are refused, so client writes fail ENOSPC |
| `chunks.disk_free / chunks.disk_total` | < 15% | < 8% | the reserve is 5%, at most 20 GiB (`diskfree.go:24-28`) |
| `chunks.s3_stuck` | > 0 | > 0 for 15 min | a chunk S3 refuses keeps its only other copy on local disk |
| `chunks.s3_pending` | > 10,000, or rising for 30 min | > 100,000 | write-behind is falling behind S3 |
| `chunks.peer_fails` rate (with `-peer`) | > 0 | > 0 for 5 min with `durability=peer` | each failed peer PUT fails the client's write |
| `live.renew_over_bound` rate | > 0 | > 10 in 5 min | a lease renew took past its 2 s bound; leases can be lost |
| `live.renew_errors` rate | > 0 | > 0 for 5 min | renews are failing |
| `live.shared_shed` rate | > 0 for 5 min | > 100 per 5 min | metad is shedding load |
| `pg.lock_wait.p99_us` | > 100,000 (100 ms) for 5 min | > 300,000 for 5 min | the partition lock queue, where Postgres saturated first (p99 368 ms at the breaking point) |
| `txn.commit.p99_us` | > 100,000 | > 500,000 for 5 min | commits slow, so every write is slow |
| `pg.unknown` rate | > 0 | > 10 in 5 min | commits whose outcome was lost with the connection |
| `pg.ser_fail` + `pg.deadlock` rate | > 0 | | group mode should have none |
| `recall_timeouts` rate | > 0 for 15 min | | a lease holder stopped answering; ops on its dirs wait for the TTL |
| `volumes.<vol>.max_lag_bytes` | > 16 MiB | | half of `-subqueue` (32 MiB); past it the subscriber resyncs |
| `resyncs` rate | > 0 for 15 min | | subscribers are falling behind and rereading |
| `volumes.<vol>.subscribers` | > 80 | ≥ 100 | `MaxWritersPerVolume` (100) refuses the next writer |
| `hot_shed` rate | > 0 for 5 min | | a hot file's queue is full |

On the Postgres instance (from Scaleway's metrics, not `/stats`):

- disk used: warn > 70%, page > 85%;
- standby replication lag: warn > 30 s, page > 5 min;
- connections: warn > 80% of the maximum;
- newest backup: page if older than 26 h;
- transaction ID age: warn > 1B. Every group commit uses an xid, so autovacuum has to keep up;
- `sharedfs.kv` growth per day: warn when it is more than the expected write volume. Today
  it is the sign that GC is not running.

To ship a new metad: install the binary (`install` to a temp name, then `mv -f`), then
`systemctl restart platinum-sharedfs-metad`, one metad at a time. Clients reconnect and resend
unanswered ops with their ids, which metad deduplicates. Ship metad before the clients that need
it.

## Stamp mode: xid to group

A Postgres store records the stamp mode it was written in; metad refuses to serve it in another
mode. `group` is the default. A store written with `SFS_PG_STAMP=xid` is converted once, with no
row rewritten:

```
systemctl stop platinum-sharedfs-metad        # every metad of the store
pt-sharedfs metad-stamp                       # dry run: reports the mode and what it would set
pt-sharedfs metad-stamp -apply
# remove SFS_PG_STAMP from the env, then start every metad again
```

It refuses while any session named `sharedfs-metad` is connected to the database, and holds an
exclusive lock on the store while it runs. It sets the stamp sequence and every partition's head
above every xid stamp in the store, and records `group`. Group to xid is refused.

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

This section is metad on Postgres. metad on its own FoundationDB cluster (build, boxes, backups,
cutover) is `docs/internal/sharedfs-fdb-runbook.md`.

`/etc/platinum/sharedfs-metad.env`, mode 0600:

```
SFS_PG_DSN=postgres://...      # the store: schema sharedfs, created by the control plane's migrations
SFS_FILES_TOKEN=...            # equal to the control plane's PT_SHAREDFS_FILES_TOKEN
S3_ACCESS_KEY=... S3_SECRET_KEY=...   # only with -s3-endpoint
METAD_ARGS=-allow cred,<private CIDRs> -files 0.0.0.0:7602 -chunks /var/platinum/sharedfs/chunks
```

The unit (`infra/systemd/platinum-sharedfs-metad.service`) also sets, before the env file (which
can override them):

- `SFS_PG_CONNS=6`, `SFS_PG_HICONNS=2`: metad's Postgres connections. Prod metad shares the control
  plane's Postgres: `max_connections` 100, 97 usable; the CP's pool log reads "24+8ctl+...+1retention
  of 97 usable (18 held by others, max_connections=100)", live backends 54-69, CP max 52. One metad
  at 8 connections keeps the worst steady case at 78 of 97.
- `SFS_PG_POLL=20ms`: the store watch poll (cross-metad recall latency). The AMS-to-prod-Postgres TCP
  RTT median is 16.6 ms, so a 5 ms poll buys nothing over one round trip; /drives peaks near 11.7k
  commits/h.

Ports: 7600 ops (clients), 7601 chunk HTTP (clients), 7602 file API (the control plane's
`PT_SHAREDFS_FILES_URL`). All private network only; `-allow` filters all three. Nothing in code keeps
them private, and the hosts are at other providers than the metads: turn on TLS (Encryption in
transit, below).

Hosts name metad with `PT_SHAREDFS_METAD` in `host.env`, a comma list (`a:7600,b:7600`). A
client's chunk store uses port 7601 on each host of that list, starting with the metad its ops
connection starts on.

## Access control: per-volume credentials

The control plane signs a credential per host and volume (host id, volume id, ro/rw, 10 minutes;
`apps/api/src/vol/sharedfsAccess.ts`) and issues it only while that host has a live mount of the
volume, and never for a deleted volume. The host-agent renews it once it is 2 minutes old
(`hosts/host-agent/cmd/host-agent/sharedfs_cred.go`); the client presents it at connect and hands
renewals to metad in band (`hosts/sharedfs/internal/client2/cred.go`); metad checks it at hello
and ends the session at its expiry (`hosts/sharedfs/internal/metad/access.go`).

- A mount rides out a control plane outage of at least 7.5 minutes (up to 10). After that its
  operations wait until the control plane is back and the next renewal reconnects it; nothing is
  remounted or lost.
- A host loses a volume at most 10 minutes after its last mount there ends. A delete ends every
  session at once when metad drops the volume, and no credential is issued for it afterwards.

Turning it on is one entry in the existing `-allow` list, no other setting. Order for a fleet that
runs without it:

1. Control plane with `PT_SHAREDFS_FILES_TOKEN` set (it starts minting), and metad with the same
   value in `SFS_FILES_TOKEN` and no `cred` in `-allow`: a credential that is presented is checked,
   a hello without one is still admitted.
2. Host-agent and `pt-sharedfs` on every host. A running client that has no credential is handed
   over to one that has (the usual binary handover), and a client that connected before its first
   credential reconnects with it.
3. Check `access.uncredentialed_live` in `GET :7601/stats` reads 0 on every metad (journal:
   `metad access: uncredentialed hello` names the client).
4. Add `cred` to `-allow` (`-allow cred,10.0.0.0/8,...`) and restart the metads one at a time.
   From then on a hello without a valid credential for that host and volume is refused, and the
   file API refuses the bearer token alone.

Rolling back is the reverse: drop `cred` from `-allow` first.

## Encryption in transit (TLS)

Every sharedfs network leg can run over TLS 1.3 with a pinned certificate
(`hosts/sharedfs/internal/sfstls`). Off by default; with it off nothing changes on the wire.

Legs and what they carry:

| Leg | Port | Carries | Encrypted by |
|---|---|---|---|
| host client → metad ops | 7600 | names, attributes, files up to 8 KiB, the volume credential, the change stream | host `PT_SHAREDFS_TLS_PINS` |
| host client → metad chunks | 7601 | file contents (chunk GET/PUT), the credential header | host `PT_SHAREDFS_TLS_PINS` |
| host client catch-up → metad ops | 7600 | the volume log | host `PT_SHAREDFS_TLS_PINS` |
| metad → peer metad chunks (`-peer`) | 7601 | file contents (replica copies), the peer credential | `-peer https://...` + `-tls-pins` |
| control plane → metad file API | 7602 | file contents, bearer token, per-call credential | `https://` in `PT_SHAREDFS_FILES_URL` + CP `PT_SHAREDFS_TLS_PINS` |
| control plane alert poller → metad `/stats` | 7601 | counters | `https://` in `PT_ALERT_SHAREDFS_METAD_STATS` + CP pins |
| file API → its own metad (loopback) | 7600, 7601 | file contents | automatic when metad runs `-tls` (pinned to its own certificate) |
| `pt-sharedfs versions` / `restore` | 7600, 7601 | names, file contents | `-tls-pins` (default `$PT_SHAREDFS_TLS_PINS`) |

Not changed here: metad → Postgres (`sslmode` in `SFS_PG_DSN`), metad → FoundationDB (FDB's own TLS),
metad → S3 (the endpoint's scheme). `hostd` is not in the shipped binary.

**Trust.** Each metad has its own P-256 key, made on its box and never copied:
`pt-sharedfs tls-cert -dir /etc/platinum/sharedfs-tls` writes `metad.key` (0600) and `metad.crt`
(self-signed, 5 years, one name `metad.sharedfs.pt.invalid`, under `.invalid` so no public CA can
issue it) and prints the certificate. The lane's **pins file** is the concatenation of its metads'
certificates, mode 0644 or stricter (a pins file anyone else can write is refused: it would be a man
in the middle). A client trusts a metad only if the certificate it presents is one of the pins, byte
for byte (Go: `RootCAs` plus an exact-match check; Bun: `ca` plus a throwing `checkServerIdentity` on
the SHA-256, on Bun 1.4 or later only). A client with pins never falls back to plaintext: a metad that
does not complete a pinned handshake gets no byte of the hello, and the control plane upgrades every
`http://` address to `https://` once its pins are set. Client authentication stays what it was: the
control plane's per-volume credential, now inside TLS.

Every reader re-reads its pins file when it changes (within 2 s, at the next connection): adding or
removing a pin needs no restart. Replace the file atomically (write a temporary file, then `mv`); a
file that is unreadable, half written, writable by others or not owned by root (or the reader's user)
keeps the last good set (logged). A change applies to new connections only. After a metad key is
**stolen**, removing its pin is not enough, because an impersonator keeps the connections it already
holds: remove the pin, then make every reader reconnect. On hosts, write the new pins file to a new
path and point `PT_SHAREDFS_TLS_PINS` at it, then restart the agent; that hands every client over to a
new one. Restart the control plane's API and the metads.

Addresses carry explicit ports (`:7600`, `:7601`, `:7602`): the control plane upgrades `http://` to
`https://` without adding one.

**The switch.**

- metad: `-tls off|prefer|require` (`$SFS_TLS`), `-tls-dir` (`$SFS_TLS_DIR`), `-tls-pins` for an https
  peer (`$SFS_TLS_PINS`). One port serves both protocols, told apart by the first byte (a TLS record
  starts with 0x16; no wire2 frame or HTTP request can). `prefer` serves both and logs each plaintext
  source once a minute; `require` answers a plaintext connection with a one-line refusal (wire2 error
  frame, or HTTP 426) and closes it. A metad on `require` refuses to start with an `http://` peer.
- `/stats` → `tls`: `mode`, `cert_sha256`, `not_after` (unix s), `peer_tls`, and per port (`ops`, `http`,
  `files`) `tls`, `plain`, `plain_refused`, `handshake_failed`, `probes`, `plain_live`, `tls_live`.
- host: `PT_SHAREDFS_TLS_PINS=<pins file>` in `host.env`. The agent starts clients with `-tls-pins`, refuses
  to start one if the binary lacks the flag, and hands every running client whose setting differs over
  to a new one (the binary handover: no remount).
- control plane: `PT_SHAREDFS_TLS_PINS` (inline PEM or a path) and `https://` addresses. An `https://`
  address without usable pins fails its calls; it is never tried unverified.

**Rollout** (node by node; a cluster is mixed until the last step):

1. Ship the binaries (host roll, metad install, CP deploy). Nothing changes: TLS is off.
2. On each metad box: `pt-sharedfs tls-cert`. Build the lane's pins file from the printed certificates.
   Put it on every metad box, every host and the control plane before any metad serves TLS.
3. Each metad in turn: add `-tls prefer` to `METAD_ARGS`, restart (planned restart: the maintenance window
   above). A pair keeps `-peer http://` until both of its metads run `prefer`; then each in turn gets
   `-tls-pins <pins>` and `-peer https://...` (`install-metad.sh --peer` renders https once the pins are
   in the flags or the env file) and restarts. Check
   `curl --cacert <pins> --resolve metad.sharedfs.pt.invalid:7601:<ip> https://metad.sharedfs.pt.invalid:7601/stats`
   and `tls.mode` = `prefer`.
4. Control plane: `PT_SHAREDFS_TLS_PINS`, then `https://` in `PT_SHAREDFS_FILES_URL` and
   `PT_ALERT_SHAREDFS_METAD_STATS`. Check `tls.files.tls` rising, file API calls green.
5. Hosts, a canary first, then the rest: `PT_SHAREDFS_TLS_PINS` in `host.env`, restart the agent; its
   clients are handed over (`journalctl -u platinum-host-agent | grep 'sharedfs: handover of'`).
6. When `tls.<port>.plain_live` is 0 on every port of every metad and `plain` stops rising for a day:
   `-tls require` on each metad in turn.

Roll back in reverse: metads to `prefer` first, then hosts and the control plane, then `off`.
Replacing a metad's key: add its new certificate to every pins file first (readers pick it up within
2 s), then switch the metad to it, then drop the old certificate from the pins. Alert on
`tls.not_after` 60 days ahead.

**Cost** (measured locally, see the PR that added it): one extra round trip per new connection for the
TLS 1.3 handshake, and AES-GCM on every byte. Ops and chunk connections are long-lived, so the steady
cost is CPU on bulk chunk transfers.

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

   Use `-durability s3` in production. A chunk is acked only once S3 has it, so it survives
   the loss of any metad, and it works with any number of metads. Measured on allen-metal
   (2026-11-20), 1 GiB written then fsynced through a client on the host, median of 3:

   | Durability | 8 PUTs in flight, write-behind off | 64 PUTs in flight, write-behind on |
   |---|---|---|
   | `node` | 472 MiB/s | 1011 MiB/s |
   | `s3` | 81 MiB/s | 354 MiB/s |
   | `peer` (both metads on one host) | 307 MiB/s | 517 MiB/s |

   With the writer held to 400 MiB/s, about what a sandbox writes through its mount: `s3`
   62 → 299 MiB/s. A `-durability s3` chunk PUT takes ~60 ms (p90 ~110-240 ms, p99 ~0.4-0.6 s
   measured from that host), so the client keeps 64 PUTs in flight (`client2/http.go`,
   `putWidth`) and metad hedges an acked S3 PUT after 1 s (`s3.go`, `s3HedgeAck`). `peer`
   between two hosts was not measured: the rig's tunnels between hosts stalled under load.
2. **The writer cap is per process** (`admit.go:8-21`): N metads admit N×100 writing mounts per
   volume. The control plane's fleet-wide cap is what holds.
3. **The control plane's file API takes a list.** Run `-files` on every metad and set
   `PT_SHAREDFS_FILES_URL` to all of them, comma separated (`apps/api/src/vol/sharedfsFiles.ts`,
   `withFailover`). A call moves to the next address when a connect fails (or, with more than one
   address, a TCP probe does after 15 s without an answer), and the failed address is skipped for
   30 s. A read is also resent after any failure before its answer; a write only when it cannot have
   reached the first address. With every address down, file calls answer 503 while mounts keep
   working.
4. **Postgres connections:** the code defaults are 16 + 4 per metad (`SFS_PG_CONNS`, `SFS_PG_HICONNS`,
   `kv_pg.go:211-215`), but the unit sets 6 + 2 for a store shared with the control plane. Run ONE
   metad until the CP's pool and metad's are sized together, and alert at 85 of 97 backends.
5. **History GC is scheduled in metad** (`-gc-keep`, `-gc-every`; see History GC below). Every
   metad runs the loop and one of them claims each pass.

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

These rows are kept until history GC collects them (History GC, below). Before
`fix/sharedfs-pg-gc` age-based GC did nothing on Postgres and idempotency records were never trimmed.

### At Kortix scale

1.36B files, 17k volumes, 66k commits a day, peak 329 a minute. Files changed per commit is not
known, so two cases:

| | 100 files per commit | 1,000 files per commit |
|---|---|---|
| Live state (1.36B files, ~380 B, +10% directories) | ~570 GB | ~570 GB |
| File writes per day | 6.6M | 66M |
| History + log + ops per day | ~18 GB | ~180 GB |
| Kept with the default 24 h GC (`-gc-keep 24h`) | +18 GB | +180 GB |
| Kept with GC off (`-gc-keep 0`) | +18 GB every day (~6.5 TB a year) | +180 GB every day |
| Peak writes per second (329/min) | ~550 | ~5,500 |
| Peak WAL | ~4-6 MB/s | ~35-58 MB/s |

Moving 1.36B files in writes each file once: ~3.7 TB of history and op records on top of the live
state. The scheduled GC reclaims history, log and op records once they are older than `-gc-keep`;
size the disk for the move's peak or move in batches a day apart.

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
  for vacuum. Storage grows online. Assumes the scheduled GC is on (the default).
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
| `gc.last_pass_ns`, max over the metads | older than 3 × `-gc-every` | older than 6 × `-gc-every` | no metad is collecting history |
| `gc.errors` rate | > 0 | > 0 on 3 passes in a row | a volume's pass failed (metad log: `metad gc:`) |

The client's `-debug` `/stats` carries the lease side of a slow store: `renew_slow` (renews
answered after 2 s), `renew_late` (after TTL/4, which older clients dropped), `renew_max_us`,
`lease_fences` (leases that stopped local apply: no renew confirmed for TTL/2, or TTL - TTL/5
while a renew is in flight and metad answers) and `fence_shared_ops` (ops sent to metad in shared
mode because their lease was fenced). The client log has one `leases self-fenced:` line per
second at most, and `leases back after a self-fence:` when they recover.

On the Postgres instance (from Scaleway's metrics, not `/stats`):

- disk used: warn > 70%, page > 85%;
- standby replication lag: warn > 30 s, page > 5 min;
- connections: warn > 80% of the maximum;
- newest backup: page if older than 26 h;
- transaction ID age: warn > 1B. Every group commit uses an xid, so autovacuum has to keep up;
- `sharedfs.kv` growth per day: warn when it is more than the expected write volume. That is
  the sign that GC is not keeping up.

To ship a new metad: install the binary (`install` to a temp name, then `mv -f`), then
`systemctl restart platinum-sharedfs-metad`, one metad at a time. Clients reconnect and resend
unanswered ops with their ids, which metad deduplicates. Ship metad before the clients that need
it.

### Silencing a planned metad restart

A metad restart or store cutover pages `sharedfs_metad_unreachable`, `sharedfs_metad_down:<addr>`
and `sharedfs_mount_down:<host>` while clients reconnect. To hold those three back, write a window
to the region's database before the restart:

```sql
INSERT INTO region_state (key, value, updated_by)
VALUES ('alert.sharedfs_maintenance', jsonb_build_object('until', (now() + interval '20 minutes')::text, 'reason', 'metad cutover'), '<you>')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by;
```

alert-cron logs each held alert. Every other shared-volume alert (lost ops, chunk disk, S3,
error rates) still pages. The window ends at `until`, and never more than 2
hours after the row was written, so a forgotten row cannot hide an outage. End it early with
`DELETE FROM region_state WHERE key = 'alert.sharedfs_maintenance';`. Code:
`apps/api/src/sharedfsHealth.ts` (`MAINTENANCE_STATE_KEY`).

## History GC

metad collects history itself (`hosts/sharedfs/internal/metad/gcsched.go`):

- `-gc-keep 24h` (the default; `0` turns it off): history, log and idempotency records older than
  this are deleted.
- `-gc-every 1h`: one pass per period across every metad of the store. The first metad to claim the
  pass row (`<prefix>-gcpass`) runs it.
- Each pass walks every volume:
  - GC and TrimLog keep what every snapshot and every fork child's stamp reads.
  - A volume nobody wrote since its last collection is skipped.
  - A volume the retention pass manages (it has `clk` marks; `retain.go` on
    `feat/sharedfs-history`) gets only TrimOps: its history is kept back to `vol.retention_days`.
- `/stats` → `gc`: passes, volumes, deleted, collapsed, log and op rows trimmed, skips, errors,
  `last_pass_ns`.

On Postgres, stamps are a counter, not a clock. "24 h ago" is found from the store's clock marks
(`kv_pgclock.go`): every metad records (unix ns → current stamp) every `SFS_PG_CLOCK` (1 min) in
`kv`, under the key prefix `\x01sfs-clock\x00`, and keeps 400 days of them. A cutoff never names a
write younger than `-gc-keep`. History is kept at most one mark interval longer. Before a
store's first mark, nothing is old enough to collect. FoundationDB uses its version clock, as
before.

`metad-gc -vol V -keep D` runs a collection of one volume by hand, with the same cutoff rule (it
reads the marks a running metad wrote).

Idempotency records (`op` rows, ~1 KB per file API write) need not wait for the record's age alone:
- A client that holds a lease resends a batch until it is answered, and replays its journal after a
  restart, so its records used to be kept for as long as it held any lease (for a mount, forever).
- Now its renew carries `Done`, the smallest request id it may still send (`client2/opdone.go`).
  metad stores it as `("opdone", cid, epoch)` and TrimOps deletes that client's records below it
  once they are older than the cutoff and `OpRetain` (5 min).
- An older client sends no `Done`, so its records are kept as before.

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

# sharedfs: metadata scaling and limits

Measured limits of the shared-volume (`sharedfs`) metadata layer, and the caps that follow from
them. Every number below comes from lab measurements (Nov 2026) on test hardware; anything not
measured says so.

## Decision

- **Launch on PostgreSQL**, behind the metadata service's KV interface
  (`hosts/sharedfs/internal/metad/kv.go`; Postgres backend `hosts/sharedfs/internal/metad/kv_pg.go`).
  For now it shares the control plane's Postgres, isolated from it: its own schema (`sharedfs`,
  created by the control plane's migrations), its own capped connection pool per metadata-service
  process, and its own advisory-lock class. A database of its own is the next step once load
  warrants it.
- **Cap writers per volume and admit load**, so Postgres is never driven past the point where it
  was measured to fail (below).
- **Move to FoundationDB** (`hosts/sharedfs/internal/metad/kv_fdb.go`, built with `-tags fdb`) when a customer needs more than the cap. The KV
  interface is the switch point; no client or wire change.

## Where PostgreSQL breaks

Design measured: one stamp sequence per volume taken under a per-volume advisory lock,
SERIALIZABLE transactions. Test box: 32 threads, 251 GB RAM, SATA SSD RAID1.

| Load on one volume | Offered | Achieved | Errors | Correctness |
|---|---|---|---|---|
| 100 clients | 200 ops/s | 200 ops/s | 0 | 0 anomalies |
| 1,000 clients, leases off | 2,000 ops/s | 196 ops/s | 943 timeouts | 0 anomalies |
| 1,000 clients, leases on | 2,000 ops/s | 424 ops/s | 492 timeouts | 0 anomalies |
| 10,000 clients | 5k–20k ops/s | 171–544 ops/s (most clients never finished setup) | — | **132–436 acknowledged writes lost** |
| 10,000 clients, 4 volumes | 10k ops/s | 0 (no client finished setup) | — | — |
| Small files, 128 lease lanes | closed loop | 982 creates/s | all 32 lease holders timed out | 0 anomalies |

**What saturates it:** the per-volume advisory lock (wait p50 40–65 ms, p99 up to 368 ms) and
serialization-failure retries (2–5 per update). Postgres used 6–17 cores; the disk was 17–56% busy.
Splitting into 4 volumes moved the top wait to `LWLock:SerializableFinishedList` and did not help.

**Breaking point:** between 100 and 1,000 concurrently writing clients on one volume, at a few
hundred changes per second. Past it, latency goes to tens of seconds and, under overload,
acknowledged writes were lost (root cause not established).

**Not measured:** an improved Postgres design (volume lock first, READ COMMITTED, group commit) is
being tested separately; update this table when it reports. Datacenter NVMe for Postgres.

### Group mode at production size (Nov 20)

One metad (group stamp mode, the default) on Postgres 16 (podman, 4 GB shared_buffers, 2x NVMe
RAID1 shared with other work, 6 cores), driven by `hosts/sharedfs/cmd/sfsload` through the real
client. 17.6M inodes: one volume of 5M files (depth-6 tree, leaf dirs of 50-5,000 files), 304
volumes of 20k, the rest from the runs. Writers: 200 sessions over 500 volumes, one mount per
volume; a commit is 20 file writes, one write-and-rename, then fsync of the dir.

| Single op, 5M-file volume, idle (outside a lease) | p50 | p99 |
|---|---|---|
| lookup | 0.2 ms | 0.4 ms |
| getattr | 0.2 ms | 0.6 ms |
| create / publish / rename / unlink | 2.6-3.1 ms | 7-8 ms |
| readdir of 5,000 entries, cold mount (5 pages) | 93 ms (152 before the decode fix) | 100 ms (185) |
| mount attach (connect + root + depth-6 path) | 2.4-9 ms | 18 ms |

| Writers, 500 leased mounts | commits/s | commit p50 / p99 | partition lock wait p50 |
|---|---|---|---|
| 55/s (10x the peak), before | 55 | 150 / 435 ms | 65-100 ms |
| 55/s, after | 55 | 14 / 386 ms | 0.5 ms |
| 110/s, before | 109 | 254 / 646 ms | 175 ms |
| 220/s, priority pool 16 | 219 | 50 / 586 ms | 0.6 ms |

Commit p99 moved between 50 and 390 ms from run to run with the other load on the box.

**What saturated first:** the priority connection pool. Every mount with a lease renews every 2 s,
each renew is a write on its volume's partition, so nearly every group carried a renew and took one
of the 4 priority connections (`SFS_PG_HICONNS`) while the normal pool sat idle. Groups now fall
back to the normal pool. Next: the pools themselves (16 + 4 connections; about 620 group commits/s
at 500 mounts), then the 64 partition locks shared by every volume.

**Storage:** 82M rows, heap 9.1 GB (83% tuples, 4% dead, 5% free), primary key 6.8 GB at 56% leaf
density. Live rows are 3 per file (`i` 105 B, `d` 45 B, `pa` 23 B of key and value); with tuple
and index overhead about 510 B per file once history is collapsed. A log row averages 1.3 KB.

**History GC:** a pass collapses 24-31k history rows/s (6.7M rows in 4 min).

## Where FoundationDB breaks

Same harness. FoundationDB single host, 3–5 processes.

| Load on one volume | Disk | Achieved | Errors | Correctness |
|---|---|---|---|---|
| 1,000 clients | SATA | 1,899–1,919 ops/s (of 2,000) | 0 | 0 anomalies |
| 10,000 clients, 5k–20k offered | SATA | 832–1,947 ops/s | — | 0 lost files; 17 anomalies at 20k offered (lease-batch rejection, fixed since) |
| 10,000 clients, 4 volumes | SATA | 2,102 ops/s | — | 0 lost files |
| Small files, 128 lease lanes | SATA | 12,091 creates/s | 0 | 0 anomalies |
| 100 real FUSE mounts, ML workload | NVMe | ~840 ops/s; change visible on every mount p50 7.5 ms, p99 50 ms | 0 | 0 lost writes, 0 divergence (fixed build) |
| 8 real mounts on 2 hosts, video workload | NVMe | project save on the other host p50 ~50 ms | 0 | all files identical, 0 torn reads |

**What saturates it:** the disk. On SATA the disk was 91–100% busy and commits took 29–113 ms
(p50); FoundationDB used 1.4–2.7 cores. On NVMe commits took 1–3 ms.

**Not measured:** 10,000 real mounts; a multi-machine FoundationDB cluster; more than one
metadata-service instance (the fan-out of every change to every connected client is the expected
next limit); anything across regions.

## Caps to enforce

| Cap | Postgres backend | FoundationDB backend |
|---|---|---|
| Concurrently writing sandboxes per volume | 100 | not yet set (1,000 measured clean on SATA) |
| Admission | refuse new writers past the cap with a clear error; never queue into timeouts | same, at the measured limit |
| Database | own schema, pool and lock class on the control plane's Postgres for now; dedicated once load warrants it | dedicated cluster |

Readers that only mount and read are cheaper than writers and are not the limiting factor in any
run above; set their cap from a dedicated read-heavy run before raising it.

## Sources

Lab measurements (Nov 2026): Postgres and FoundationDB backend runs on one volume (100 to 10,000
clients, leases on and off, 1 and 4 volumes), the ML-workload runs on 10, 50 and 100 real FUSE
mounts, and the two-host video-workload run. Raw results are kept with the lab, not in this
repository.

# Two-host acceptance — executed on real hardware

Run 2026-09-19 against the local control plane (:3082) driving the live rig.

- Compute: `allen-metal` (eu-west/fr-par-1) and `em-trusting-jang` (eu-west/fr-par-2), both `ready`, RPC-reachable.
- Storage: JuiceFS `platinum-dev-juicefs` (UUID `846d38da-…`), **adopted, never formatted**; metadata on Scaleway managed Postgres; objects on Scaleway S3.
- Guest transport: per-attachment virtiofsd (`ptsv-<hash>`) on each host.

## Results

| # | Case | Expected (documented) | Observed | Verdict |
|---|---|---|---|---|
| 1 | Local volume created at the capacity ceiling | 5 GiB accepted | `vol_…` created, `capacity {gib:5, bytes:5368709120}` | PASS |
| 2 | Create above the ceiling | refused with a structured error | `413 volume_capacity_above_max {requested_gib:10, max_gib:5, unit:"GiB"}` | PASS |
| 3 | Local volume mounted in guest | ext4 on virtio-blk | `/dev/vdb on /mnt/data type ext4 (rw,relatime)`, 4.9G avail | PASS |
| 4 | Cross-host attach of a host-pinned volume | refused | `409 volume on different host` | PASS |
| 5 | Sandbox placement follows a pinned volume | scheduled onto the volume's host | scheduled onto jang automatically | PASS |
| 6 | **Volume survives sandbox deletion** | data intact | sandbox deleted, new sandbox booted, `sha256` identical (`4168e89a…`) | PASS |
| 7 | Shared volume, 3 RW attachments across 2 hosts | permitted | 3 `attached rw` rows, 2 distinct hosts | PASS |
| 8 | **Cross-host visibility** | close-to-open, ~1 s | write on allen-metal readable on jang in ~2 s, checksum identical | PASS |
| 9 | Concurrent writers, **different** files, different hosts | safe | 200/200 and 200/200, no loss | PASS |
| 10 | Concurrent writers, **same** file, different hosts | UNSAFE: no atomic append, no advisory locks | 200 written → **129 survived; 71 lost (35.5%); 2 torn lines** | PASS (matches contract) |
| 11 | Rename-over while other host reads | new content visible | reader saw `REPLACED` | PASS |
| 12 | Delete on one host, read on the other | propagates | `No such file or directory` | PASS |
| 13 | External file API on a shared volume | unavailable | `409 juicefs_direct_file_api_unavailable` | PASS (documented gap) |

## Case 10 is the important one

`volumeAttachmentConsistency()` advertises `atomic_append: false`, `advisory_locks: false`,
`shared_file_writes: "unsafe"`, and `safe_pattern: "give each concurrent writer its own file"`.
Case 10 measured a **35.5% write-loss rate** with torn lines when that guidance is ignored, and
case 9 measured **zero loss** when it is followed. The documentation is accurate, and the product
must keep refusing to imply PostgreSQL/SQLite data-directory safety on a shared volume.

## A false positive I nearly filed

An earlier run of case 9 showed `writer_A.txt` holding 137 of 200 lines and looked like silent
data loss. It was **my client timing out at 90 s mid-loop**, not storage: the file was cleanly
contiguous `A-1..A-137` with no tearing, and a re-run with a 600 s timeout wrote 200/200, exit 0.
Recorded because "no crashes" is not a pass, and neither is "a scary number".

## Measured latency (rung-labelled)

- **200 sequential open-append-close cycles on a shared volume, cross-host: 45.27 s total ≈ 226 ms each.**
  Rung: bytes reach the JuiceFS client on `close()`; JuiceFS runs with `--writeback` off, so an
  acknowledged close is `s3-durable` (D3). Includes control-plane exec round-trip overhead, so it
  is an upper bound on the storage path, not an isolated storage measurement.
- Everything else: **NOT MEASURED** here — see the k6 and fio artifacts.

## Not covered by this run
Storage-node enrollment on real hardware, failure/recovery injection, node drain/kill/recover,
and the k6 concurrency ladder.

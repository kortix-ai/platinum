# Shared volumes: small fsync deltas durable in FDB (design, for decision)

Status: **proposal, not built.** Changes where an acked fsync's bytes are durable, so it needs Allen's go.
Paths are under `hosts/sharedfs/internal/`. Rig numbers are from the fsync track (PR #4138); everything else cites code.

## Today

An fsync of a small write under a lease = hash the dirty chunk, PUT it (whole or as a delta, `wire2/delta.go:8-19`)
to metad, then commit the lease batch that names it. The batch waits for the upload first
(`client2/lease.go:1162`, upload started at `client2/data.go:1772`). With `-durability s3` the PUT returns only once
the chunk's recipe and packs are in S3 (`metad/store.go:682-713`, `waitStoredQ` with a 60 s bound at `:708`).
**Contract: an acked fsync's chunk is in S3, and the list that names it is committed in FDB.**

Rig p50 ≈ 4.2 ms: client hash+publish 0.25 · chunk PUT ~1.9 (local store+fsync ~0.35, FastCDC 0.15-0.3,
pack+recipe S3 PUT ~0.75) · lease batch ~1.4 (FDB commit p50 0.47).

## Proposal

For a dirty chunk whose delta is small (cap e.g. 64 KiB of ranges), the client sends no chunk PUT. It puts
`{base sha, new sha, delta bytes}` in the publish op of the lease batch. In the same group transaction metad:

1. reads the base's raw bytes (in-memory delta base, `metad/delta.go:31-67`, else chunk store / S3), applies
   the delta (`wire2.ApplyDelta`) and checks it hashes to `new sha` (as the delta PUT does now);
2. writes a row `(prefix-"fdelta", org, new sha) → {base, delta}` next to the publish that names `new sha`.

The fsync acks when the batch commits. A background drainer in metad rebuilds each row's chunk and stores it as
an ordinary format-2 chunk (pack + recipe, the `packer.go` path), then clears the row. A chunk read that misses
the local store and S3 rebuilds from the row. `getChunkAny` already has this kind of fallback for small-file blob
rows (`metad/smallfiles.go:151-157`).

**Precedent:** small files (64 B < size ≤ 8 KiB, `wire2/wire2.go:18`) are already stored as immutable FDB rows
written in the same txn as the reference, "so a crash can never leave a dangling reference"
(`metad/smallfiles.go:14-23`). This proposal applies that to deltas of large files, adds a drain to S3, and
deletes rows once they drain.

## Expected latency

New path = client hash (~0.25) + one round trip to metad + group txn (base read from memory, apply + sha256 of
≤1 MiB ≈ 0.3-0.5 ms, not verified) + FDB commit (p50 0.47). **Estimate: p50 ~1.5-2.2 ms** (today ~4.2).
The FDB commit and the sha256 over the rebuilt 1 MiB chunk dominate. S3 leaves the ack path. Not measured; a
prototype would need a rig bench. p99 follows FDB commit tail and group-window wait (≤2 ms, `metad/group.go:51`)
instead of S3 PUT tail.

## Crash semantics

| Event | Today | Proposed |
|---|---|---|
| fsync returned | chunk in S3 + list in FDB | delta row + list in FDB, in **one** txn (no dangling ref possible) |
| metad dies before drain | n/a | row stays; next metad (any) drains; reads rebuild from row meanwhile |
| client dies mid-fsync | chunk maybe uploaded, list not committed: unreferenced chunk | txn all-or-nothing: nothing |
| base chunk lost (sweep) before drain | n/a | **must not happen**: row must pin its base (see GC) |
| FDB lost / restored from backup | lists lost too | same as today (FDB already holds every list) |

**This moves the durability point for these bytes from S3 to FDB.** FDB already holds the lists and small-file
blobs, so total data loss on FDB loss does not change. It does change the stated `-durability s3` contract
("chunk in S3 before the reply", `metad/store.go:29-31` doc). Which `-durability` each prod metad runs:
not verified.

## FDB cost

- Row = 64 B shas + delta bytes. FDB values must stay < 100 KB (`metad/lease.go:825` comment), so the cap is
  ≤ ~64 KiB, or the row is split into parts. A batch already caps at 2 MiB client side (`client2/lease.go:113`),
  and a group txn at 2 MiB (`metad/group.go:56`). FDB's 10 MB txn limit is not checked in this code: not verified.
  5 s txn timeout per attempt (`metad/kv_fdb.go:123`).
- Write volume: 4 KiB page fsyncs at 1k/s ≈ 4 MB/s logical, ×replication (3 in triple mode, not verified for our
  cluster) on the TLogs and storage servers, plus a second write and clear at drain. Undrained storage stays
  small if the drain keeps up (seconds' worth). Bound it: past N MB per org, fall back to today's PUT path.
- Group txns get bigger and slower, and `slowTxn` 500 ms (`metad/lease.go:825`) fires sooner. A data-heavy
  tenant's deltas share commits with metadata-only batches.

## GC

- Drained row: cleared after the recipe PUT succeeds (idempotent; re-drain is a create-only PUT).
- Base pinning: the chunk sweep is the control plane's, keyed on `Reach` with a ≥48 h trash window
  (`metad/recipes.go:26-31`). `Reach` walks inode/history rows (`metad/retain.go:460-477`), so an undrained
  `new sha` is in the reach. Its **base** may not be once history GC drops the old version (`metad/mvcc.go:687`).
  Fix: `Reach` also emits the bases of undrained rows, or rows store full chunks once the base leaves history.
  Drain within the 48 h window makes this practically safe, but that is not a proof.
- Snapshots, forks and time travel read the version → `new sha` → row fallback. Same as live reads, no extra rule.
- Rows whose version was GC'd before drain: drain anyway (harmless), or drop the row if `Reach` no longer names it.

## Format / rule implications

- S3 format unchanged: a drained chunk is an ordinary format-2 chunk (recipe + pack). No new storage format.
- New: an FDB keyspace (`-fdelta` rows), a new op field (delta in a publish), a read fallback and a drainer. This is
  new persistent state. Per "no new formats" and the durability contract it needs **Allen's explicit go**.
- Capability-gated (HelloOK flag) so an old metad never gets a delta-in-batch. hostd needs to pass it on, or guests
  keep the PUT path.

## Alternatives

| Option | fsync p50 est. | Durability point | Cost |
|---|---|---|---|
| A. This (FDB rows) | ~1.5-2.2 ms | FDB (replicated) | FDB write amp, drain, GC rule |
| B. metad local NVMe WAL + sync peer replica | ~1-1.5 ms | 2 metad nodes | needs a peer per metad (code has `-peer`, `store.go:690`); weaker than S3/FDB on a 2-node loss |
| C. Keep S3; overlap more (this PR series) | ~3-3.5 ms | S3 | no contract change |
| D. Batch several files' deltas per S3 PUT | p50 same, throughput up | S3 | helps many writers, not one fsync |

## Recommendation

Do C now: in flight, no contract change. If ~3 ms is still not enough against the 2 ms target, A gives the
largest gain while keeping replicated durability, and it reuses the blob-row pattern already in prod code. Build
it behind the HelloOK capability with a per-org undrained cap, after Allen signs off on the durability-location change.

**Open questions for Allen:** (1) Is FDB acceptable as the durability point for acked fsync bytes (it already is
for small files)? (2) Delta cap (16 / 64 KiB)? (3) Is base pinning via `Reach` acceptable, or should rows hold
full chunks when the base is old? (4) Which per-org FDB byte budget for undrained rows?

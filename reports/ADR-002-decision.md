# ADR-002 — Storage architecture decision (SUPERSEDES ADR-001)

Date: 2026-09-19. Status: **ACCEPTED**. Supersedes: ADR-001 (custom store agent), which is REJECTED.
Inputs: `ADR-001-architecture.md` (proposal), `RED-TEAM-001.md` (verdict: DO NOT BUILD),
`BLUE-TEAM-001.md` (10 plan-changing findings), `lix-readiness.md`, live-rig measurements.

## Decision

**Keep Scaleway S3 as the authoritative object store. Make NO change to the data plane.**
Ship the customer-visible product — one unified Volume, server-enforced GiB capacity with an
admin-editable maximum, an honest durability barrier, opt-in migration — on top of the existing,
working JuiceFS data path.

A storage node may, at most, become a **disposable GET-only read accelerator** holding no
authoritative and no un-shipped state. Any write-back tier is gated behind (a) measurement at
equivalent durability proving a real gain, and (b) a second node so N>1, and (c) building on an
existing maintained S3 server — never a from-scratch one.

## Why (the decisive facts, all verified, none assumed)

1. **Today, total loss of midday loses zero bytes.** Metadata is on Scaleway *managed* Postgres
   (`rw-…rdb.fr-par.scw.cloud:5350/juicefs_dev`, `verify-full`, ~1.4 ms from hosts); objects are on
   Scaleway S3 (`platinum-storage-bench-disposable/platinum-dev-juicefs`). Neither is on any host.
2. **Every acknowledged write is ALREADY synchronously s3-durable**, because Platinum runs the
   JuiceFS mount with `--writeback` OFF. `close()`/`fsync()` implies S3 acceptance.
3. ADR-001 would therefore have **downgraded** the guarantee of an acknowledged write from
   `s3-durable` to `staged-on-one-box`, and **introduced a new single point of permanent data
   loss that does not exist today**. It buys latency by spending durability.
4. **Compute-host caches are already bounded** at 4 GiB/host (`PT_JUICEFS_CACHE_SIZE_MIB=4096`,
   free-space ratio 0.1). ADR-001's 32 GiB figure was an 8x RAISE, not a reduction. The stated
   "reduce compute-host disk pressure" goal is already met by configuration, not architecture.
5. **The CP is single-filesystem by construction**: `juicefs_filesystem_bootstraps.namespace` is
   CHECK-constrained to `'development'` and the literal appears 127 times across 17 CP files.
   "Multiple cells" is a namespace-threading refactor, not a `cell_id` column.
6. **No JuiceFS metadata backup exists anywhere in the repo** (`--backup-meta`/`dump`/`load`
   grep is empty) and RDB backup/PITR is unverified. This is a REAL, CURRENT production gap that
   exists independently of any new design, and it must be fixed before anything is called
   production-ready.
7. **Key immutability is false after any metadata restore** — `juicefs load`/PITR regresses the
   slice counter, so the same object key can legitimately hold different bytes. Every fencing and
   dedup rule in ADR-001 depended on immutability.
8. **No maintained from-scratch-free alternative wins either**: MinIO CE archived (Feb 2026);
   Garage RF=1 is documented "test deployments only" with fsync off by default; `rclone serve s3`
   is experimental and lacks ListObjectsV2 (breaks `format`/`gc`/`fsck`); SeaweedFS remote-sync had
   a silent never-uploads bug closed 2026-09-03.

## NFS re-export (the option previously rejected in error)

JuiceFS CE **can** be exported by the Linux kernel NFS server; the earlier rejection was wrong.
It is structurally sound (the juicedata go-fuse fork sets `CAP_EXPORT_SUPPORT`, inodes are never
recycled, generation is fixed, so file handles are stable), needs `fsid=`, `no_subtree_check`,
`no_root_squash`, and leaves the metadata path unchanged.

**Rejected for production** because a hard mount turns storage-node loss into a fleet-wide D-state
hang that wedges every virtiofsd and every guest on the compute host (cf. the known
virtio-fs guest-mutex wedge), and a JuiceFS restart becomes fleet-wide EIO. The object-store path
has no D state anywhere. **Retained as a benchmark harness only**: NFS + `--writeback` is a
zero-code upper bound on what any write-back tier could ever gain, which is the cheapest possible
way to find out whether a write-back tier is worth building at all.

## What this changes in the plan

| Workstream | Status |
|---|---|
| Unified Volume product surface (API, capacity config, SDK, CLI, UI) | UNCHANGED — proceeds |
| Storage-node enrollment / identity / lifecycle / placement / drain | PROCEEDS, re-scoped to a **read accelerator** role holding no authoritative state |
| Custom S3 store agent | **CANCELLED** — never started |
| Data-plane change (`juicefs config --bucket`, forwarder, epochs, cells) | **CANCELLED** |
| Benchmark harness at equivalent durability | PROCEEDS — now also measures the NFS+writeback upper bound to decide if a write-back tier is ever worth it |
| JuiceFS metadata backup + verified restore | **NEW, REQUIRED** — pre-existing gap, blocks any production-ready claim |

## Explicitly NOT claimed
- Not production-ready. Durability, recovery, isolation and scale questions remain open.
- Horizontal scalability is unclaimed until add / drain / kill / recover is demonstrated.
- Every latency number is `NOT MEASURED` until the harness produces it at matched durability.

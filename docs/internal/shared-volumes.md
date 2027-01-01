# Shared volumes: one volume, mounted anywhere, by thousands of machines

Status: design, 2026-11-04. Read against `origin/main` at `1666d75cc` (#2681).
Nothing below is built unless it says "today" or "shipped".

This page is the design and the build plan for the north star's
[capability bar](north-star.md#capability-bar-at-least-everything-a-shared-filesystem-product-offers)
(PR #2660). Read with:

- [`research/archil-vs-platinum.md`](../../research/archil-vs-platinum.md) (PR #2685): how Archil works and where we stand;
- [`research/stateful-scalable-compute.md`](../../research/stateful-scalable-compute.md) (PR #2659, "#2659" below): measurements, the timeline model, M0–M6;
- [`vol-rpo.md`](vol-rpo.md) (PR #2670): M0, the bounded RPO;
- [`shared-fs-10k.md`](shared-fs-10k.md): the cell and sequencer design for live sharing inside our fleet;
- [`vold-flush-durability.md`](vold-flush-durability.md), [`regional-l2-cas-cache.md`](regional-l2-cas-cache.md), [`volume-node-share.md`](volume-node-share.md).

The founder, 2026-11-04: "(Linux and Mac, no Windows) yea we should support
the same etc. flawlessly on scale"; "up to 5,000 machines can use one disk, and
several can write at once … all same constraints we should match in its
entirety"; "no archil is just reference we want entirely for our design".
Archil is a reference only. Nothing here depends on it.

## 0. Summary

1. **One storage format, two access paths.** A volume stays what it is today:
   content-addressed chunks in object storage plus immutable commits. It
   gains a second way in. The **block path** (today: ext4 in a VM over
   ublk, one writer, local-disk speed) stays the default for a machine's
   own disks. The new **file path** serves the same volumes as a
   filesystem to any number of clients anywhere, through a metadata
   service.
2. **A new kind of volume, `shared`, is file-native.** Its truth is a
   namespace (inodes, directory entries, file versions) kept by a
   replicated metadata service, with file contents as chunks in the same
   content-addressed store. Its checkpoints are ordinary commits, so
   history, tags, restore, fork, retention and billing keep working.
   A block volume can be mounted on the file path read-only at any commit
   today-style, and forked into a shared volume in constant time.
3. **The metadata service is `volseqd`**, the regional service
   `shared-fs-10k.md` already plans for phase F6, widened from "sequencer
   of a cell's op log" to "authority for a shared volume's namespace". It
   runs as many small Raft groups (replicated logs, 3 copies, 2 to commit)
   on the regional storage cell, with an MVCC key-value store (every key
   keeps its versions) on NVMe. One design, not two.
4. **Durable `fsync` everywhere.** A regional **journal** on the same cell
   (the Raft logs for metadata and small writes, two NVMe copies for larger
   chunks) holds every acknowledged `fsync` before the call returns. Target
   p50 ≤ 1.5 ms, p99 ≤ 5 ms in-region, against Archil's published
   2.0 / 8.2 ms. The block path uses the same journal for vold's `peer`
   flush level, which closes M3 (#2659) with the same component.
5. **Delegations with fencing.** A client that is alone in a directory
   tree gets a **write delegation** on it automatically and works at local
   speed. A second writer triggers a recall; the tree then runs in shared
   mode, where each namespace change is one round trip. Every delegation
   is a lease with a fencing epoch and a timeout, so a crashed or
   partitioned holder never locks a tree until someone forces it (Archil's
   gap).
6. **Semantics:** strong (linearizable) namespace operations per shard,
   atomic rename including across directories, close-to-open file data,
   attribute staleness ≤ 1 s by default without a delegation and zero
   with one. **`flock`, POSIX `fcntl` and OFD locks are shared across every
   client** (Archil's are client-local).
7. **5,000 clients per volume, measured, not claimed.** Reads scale by
   delegations, client caches, follower reads and host aggregation (a
   Platinum host is one client for all its VMs). Writes scale by sharding
   directories across Raft groups. Leases renew in one message per client.
8. **Clients:** one Go core (`ptfs`), with Linux FUSE (reusing go-fuse and
   nodefs), our VMs through the host (vold is the client, nodefs relays it
   into guests over vsock, exactly as node share does), macOS through an
   NFS loopback first (no kernel extension, works on every macOS) and FSKit
   next, a Kubernetes CSI driver, and Windows through WinFsp later.
9. **Constant-time snapshot and fork, plus merge.** A snapshot is a
   timestamp; a fork is a new volume whose keys fall through to the parent
   at that timestamp. Whole-computer checkpoints (M1) name block commits
   and shared-volume timestamps cut at one instant. Merge is the three-way
   per-file merge of M2, fed by the MVCC change feed.
10. **Open data:** a commit-pinned export or continuous mirror of a volume
    as plain files in the customer's bucket, and a per-volume S3 API with
    `versionId=<commit>`.
11. **First milestones, in order:** (A) durable `fsync` for block volumes;
    (B) mount from outside a VM, read-only then single-writer, Linux and
    macOS; (C) many readers plus one writer; (D) delegations and
    multi-writer; (E) 5,000 clients; (F) CSI, export, S3 gateway. Each is
    shippable and judged by a benchmark (§17, §18).
12. **Decisions for Marko** (§19): exposing a public mount endpoint and an
    S3 endpoint; the price of the hot tier; the security posture for
    clients outside our VMs; whether the regional cell gets dedicated
    hardware.

## 1. Terms

- **Volume:** a named, versioned filesystem. **Commit:** one immutable
  version of it. **Fork:** a new volume from a commit, metadata only.
- **Block volume:** today's volume: an ext4 image over 1 MiB SHA-256 blocks
  (format 1) or FastCDC chunks (format 2), mounted as a disk by one writer.
- **Shared volume:** the new file-native kind in this design.
- **Client:** a machine that mounts a volume on the file path: a laptop, a
  VM in another cloud, a Kubernetes node, or a Platinum host on behalf of
  its VMs.
- **FUSE:** the Linux (and macFUSE) interface that lets a user-space
  program serve a filesystem. **FSKit:** Apple's user-space filesystem API
  (macOS 15.4+).
- **Raft group:** a small replicated log; an entry is committed once a
  majority (2 of 3) has it on disk. A **shard** is one Raft group holding
  part of a volume's namespace.
- **MVCC:** multi-version concurrency control: every key keeps versions
  tagged with a timestamp, so a read can name a point in time.
- **Lease:** a right that expires unless renewed. **Delegation:** a lease
  that lets one client cache or change a file or a directory tree without
  asking the server each time. **Recall:** the server asking a holder to
  give a delegation back.
- **Fencing epoch:** a number that grows each time a lease changes hands.
  The server refuses any request carrying an older one, so a holder that
  lost its lease without knowing it cannot corrupt anything.
- **Close-to-open:** a client that opens a file after another client closed
  it sees everything written before the close.
- **RPO:** the most recent work a failure can lose.
- **Storage cell:** the regional group of NVMe nodes that runs volseqd, the
  journal and the L2 chunk cache.

## 2. Requirements and non-goals

The requirements are the capability bar, with numbers.

| # | Requirement | Target |
|---|---|---|
| R1 | Mount anywhere | Linux (x86-64, arm64; kernel ≥ 5.4), macOS (13+ via NFS loopback; 15.4+ via FSKit), Kubernetes (CSI, RWO/RWX/ROX), other clouds' VMs and sandboxes with FUSE (E2B, Modal, Daytona, Fly, Cloud Run gen2). Windows later (WinFsp) |
| R2 | Machines per volume | ≥ 5,000 concurrent mounts, measured |
| R3 | Several live writers | close-to-open data, linearizable namespace, cross-client `flock`/`fcntl`/OFD locks, per-directory delegations |
| R4 | Durable `fsync` | survives losing the client and any one node of the cell; p50 ≤ 1.5 ms, p99 ≤ 5 ms in-region |
| R5 | Instant versions | snapshot ≤ 15 ms p50, fork ≤ 35 ms p50, both independent of size; whole-computer checkpoint; merge |
| R6 | Open data | export and mirror as plain files to the customer's bucket; per-volume S3 API |
| R7 | Near-local speed | delegated client ≤ 1.2× local disk on `npm ci`, `git clone`, `git status`, untar; reads from cache at local speed; block path inside our VMs unchanged (0.7–0.8× local today) |

Non-goals:

- One process using many hosts' CPUs, or a VM spanning hosts
  (`ptxp/CONTEXT.md`, roadmap item 5).
- Cross-client coherent `MAP_SHARED` writes. Within one client, mmap is
  coherent; across clients it is close-to-open, as on NFS.
- Replacing the block path for a machine's own root, work and home disks.
  It stays the fastest path and the default (§10).
- Merging running memory.

## 3. What exists today and what we reuse

| Piece | Where | Reused for |
|---|---|---|
| Content-addressed chunks, format 1 blocks and format 2 FastCDC chunks and packs | `hosts/host-agent/internal/volimg`, `vold` | file contents of shared volumes; the same store and dedup |
| Commits, heads, generations, retention, tags, `forkVolume` | `apps/api/src/vol/commits.ts`, `service.ts` | checkpoints of shared volumes are commits; history and billing unchanged |
| Per-commit file index `index.bin` | `volimg/index.go` | read-only file view of any block commit; diff and merge |
| Per-file merge rules R1–R12 | `volimg/merge.go`, `apps/api/src/vol/mergeModel.ts` | merge of forks; foreign-writer commits |
| Files API (`vol.files`: list, stat, ranged read, write, copy, move) through the volume gateway | `volgw`, `apps/api/src/vol/files.ts` | transport for milestone B1 (read-only external mount, no new endpoint) |
| nodefs: a hardened FUSE server (go-fuse) serving a host directory to guests over vsock, exactly-once frames, OFD locks, close-to-open validation | `hosts/host-agent/internal/nodefs`, `hosts/invm-agent/internal/nodefsrelay` | the in-VM path for shared volumes; the FUSE node code for the Linux client |
| volseq producer, applier, cursor | `hosts/host-agent/internal/volseq` | the client's op capture and apply logic |
| vold flush levels (`commit`, `node`, `peer`) and the chained flush manifest | `vold/flushdur.go` | milestone A (durable fsync on the block path) |
| Regional L2 CAS cache (`cache-agent`) and its registry | `hosts/host-agent/cmd/cache-agent`, `apps/api/src/api/cacheNodes.ts` | the chunk half of the journal; the cell's nodes |
| Generation fencing (`409 mount_fenced`) | `commits.ts`, `hostApi.ts` | the model for delegation epochs |
| ext4 journal replayer `pt-volfs` | `hosts/host-agent/cmd/pt-volfs` | crash-consistent cuts; materialising a shared checkpoint as ext4 (§10) |
| Ed25519 volume grants (60 s, scoped to host, org, volume, ops) | `apps/api/src/vol/gateway.ts` `volGrant`, `volgw/http.go` | the format for chunk tickets (§4.6) |
| SigV4 verify-and-forward with key and prefix scoping | `apps/api/src/api/workerStorage.ts` | the S3 gateway's auth (§12) |

What is **not** there, and this design adds (from a survey of `main`):

- **No durable regional tier.** The L2 is specified as a disposable cache
  (`regional-l2-cas-cache.md` §3), `flags.vol_l2_enabled` is off, no cache
  node runs in Development, and `PutPinned` writes **one** node
  (`regionalcache/client.go`). vold's `peer` level therefore survives a host
  loss only via S3 today, and only once S2 replay exists: the manifest
  chain's head is on the dead host's disk (`<data>/flushmf/`), and
  `LoadFlushManifests`/`RebuildFromFlushes` are called only by tests. The
  control plane never sends `Policy.Durability` (`mountDurability()` in
  `mounts.ts` returns `'commit'`).
- **No external listener or client identity.** The only TCP listener on a
  host is `:18048`, control-plane-only. nodefs's identity is the vsock
  listener a connection arrived on. `volume_mounts.sandbox_id` is NOT NULL:
  every mount belongs to a sandbox. There is no per-volume token.
- **No lease, delegation or cross-host lock service.** `volume_write_leases`
  is a dead table. Locks exist only among guests of one host (nodefs over
  host fds).
- **No metadata service.** Ordering lives in Postgres (drive log, P3
  sequencer under an advisory lock); the merge FIFO is one batch per volume
  on one gateway host.
- **The files API is a thin pipe.** Listings carry path, type, size and
  mtime only (mode and symlink targets need a `stat` per file); every read
  goes API → gateway host → object storage; every mutation is one commit
  plus a head CAS; and an org rate gate exists (`limits.vol_file_org_rate`)
  because file calls once starved the control plane (2026-10-30).
- Every node-share, L2, fast-ack, chunked-format and stream flag is off in
  production.

## 4. Architecture

### 4.1 The picture

```text
 clients                                   region (one per Platinum region)                        object storage
 ┌───────────────────────────┐            ┌───────────────────────────────────────────────┐       ┌──────────────────┐
 │ Linux: app → VFS → FUSE   │  TLS 1.3   │ mount endpoint (front door, L4 → cell nodes)   │       │ chunks, packs,   │
 │   ptfs (Go)               │◀──────────▶│                                               │       │ commits (image + │
 │ macOS: NFS loopback/FSKit │  one       │ storage cell: N ≥ 3 NVMe nodes                 │       │ index / manifest)│
 │   ptfs                    │  multi-    │  ├ volseqd: Raft groups (shards) per volume   │──────▶│ metadata         │
 │ k8s node: CSI → ptfs      │  plexed    │  │   MVCC KV (Pebble), leases, locks,          │ check-│ checkpoints      │
 │ local chunk cache (SSD)   │  stream    │  │   delegations, change feed                  │ point │ (SSTables)       │
 └───────────────────────────┘            │  ├ journal: chunk store, 2 copies until        │ every │                  │
 ┌───────────────────────────┐            │  │   checkpointed (extends the L2)             │ ~5 s  │ customer bucket  │
 │ Platinum host             │            │  ├ L2 chunk cache (read)                       │       │ (export/mirror)  │
 │  vold = one ptfs client   │◀──────────▶│  └ S3 gateway, exporter (stateless)            │──────▶│                  │
 │  nodefs ─vsock─▶ guests   │  private   └───────────────────────────────────────────────┘       └──────────────────┘
 │  block path: ublk (today) │  network            ▲ control plane (apps/api): volumes, tokens, placement of shards
 └───────────────────────────┘                     │ of volumes on cells, billing; never on the data path
```

Three rules hold the design together:

1. **The control plane is never on the data path.** Mount, read, write,
   fsync, lock and lease traffic goes from client to cell. The API issues
   tokens, places shards and bills. A control-plane outage stops new
   mounts, never running ones (the failure the 2026-10-28 stall showed).
2. **Object storage stays the long-term truth.** The journal holds only
   what has not been checkpointed yet, bounded in bytes and seconds. A
   checkpoint is a commit, so every recovery starts from a commit and
   replays a short log (Neon's safekeeper pattern, #2659 §2.1; I1 in #2659
   §6.1).
3. **Every byte is verified by hash** wherever it comes from: client cache,
   L2, a peer, object storage.

### 4.2 One storage format, two access paths

The bytes are the same chunks in the same org store. What differs is the
map from names to chunks.

| | Block volume (today) | Shared volume (new) |
|---|---|---|
| Live truth | the writer's ublk overlay on one host, then the head commit | the volume's shards in volseqd (namespace + file versions), then the last checkpoint commit |
| Commit body | `image.json` (block map) + `index.bin` (file index) | a **tree manifest**: per-directory SSTables of entries and per-file chunk recipes, content-addressed, plus `index.bin` built from it |
| Writers | one (generation-fenced) | many (delegation-fenced) |
| Readers | the writer; other mounts see commits after a pull | any number, live |
| Inside our VMs | virtio-blk disk, ext4, local speed | FUSE through the host (nodefs over vsock) |
| Outside | read-only at a commit through the file path (milestone B) | read-write through the file path |

Conversions are constant-time or proportional to changes, never to size:

- **Block → shared (fork):** a new shared volume whose first checkpoint is
  built from the block commit's `index.bin` and its chunk references
  (format 2) or block ranges (format 1). No file data is copied; the
  manifest points at existing chunks. Format 1 files point at
  `(block sha, offset, length)` extents.
- **Shared → block (materialise):** `pt-volfs` writes an ext4 image whose
  file extents point at the same chunks where alignment allows. Used when a
  machine wants a shared volume as a private, local-speed disk (a "block
  checkout", §10). Cost: proportional to metadata, once per checkout.
- **Block commit, read on the file path:** no conversion. `index.bin` maps
  each file to its blocks; the client reads blocks and slices them.

### 4.3 The metadata service (volseqd)

**Data model.** Each shard is an ordered MVCC key-value store (Pebble, as
CockroachDB uses) whose keys are:

| Key | Value |
|---|---|
| `i/<ino>` | inode: type, mode, uid, gid, size, times, nlink, xattr count, current file version id |
| `d/<parent ino>/<name>` | directory entry: child ino, type |
| `v/<ino>/<vid>` | file version: inline bytes (≤ 4 KiB) or a chunk recipe (offset, length, chunk sha) list, possibly paged |
| `x/<ino>/<name>` | xattr |
| `l/<ino>/<owner>` | lock (flock / fcntl range / OFD) with its lease |
| `g/<subtree ino>` | delegation: holder, kind, epoch, expiry |

Every write is a Raft entry. Every key carries the hybrid logical clock
(HLC) timestamp of the entry that wrote it, so a read "as of T" is exact on
every shard.

**Placement.**
- A **directory and the inodes it holds** (by their primary link) live on
  one shard, chosen by a hash of the directory's inode number. So create,
  unlink, write, setattr and rename inside one directory touch one shard:
  one Raft commit.
- A **directory with very many entries** splits into fragments by name hash
  (CephFS dirfrags), each on its own shard.
- **Cross-shard operations** (rename across directories on different shards,
  `mkdir` whose new directory lands elsewhere, a hard link) are a two-phase
  commit between the shards' leaders with write intents, the way
  CockroachDB and HopsFS do it. Rename stays atomic.
- **A new volume starts with one shard.** It splits by load or size (a
  shard is about 10 GB of metadata or 20k writes/s), and shards move
  between nodes like CockroachDB ranges. Most volumes never split.
- **Many volumes share a node** through multi-Raft (etcd-io/raft, as
  `shared-fs-10k.md` F6 already chose). A node holds thousands of groups.

**Checkpoints.** Every ~5 s while a volume changes (60 s at most), a
checkpointer writes the shards' state as of one HLC timestamp to object
storage as a tree manifest and lands it as a commit. The Raft logs are then
truncated up to that timestamp. Recovery of a lost cell = last checkpoint
+ the surviving replicas' logs.

**Why not Postgres, why not FoundationDB.** The control plane's Postgres
already carries every head move under a row lock; a filesystem's metadata
rate (tens of thousands of ops per second per busy volume) must not go
there (`shared-fs-10k.md` scale math). FoundationDB gives the semantics but
is a large operational dependency; `shared-fs-10k.md` rejected it (70–90
engineer-weeks plus FDB operations). Multi-Raft over Pebble is the same
building block CockroachDB, TiKV and etcd use, it is already the plan of
record for volseqd, and it keeps everything in one Go codebase.

### 4.4 The durable write tier (the journal)

A durable `fsync` must have two things off the client before it returns:
the namespace change and the bytes.

1. **Bytes.** The client cuts the file's dirty data into chunks (FastCDC,
   the format-2 chunker) and writes each new chunk to **two** cell nodes in
   parallel, chosen by rendezvous hash of the chunk's sha so retries land
   on the same nodes. A chunk is acknowledged when it is fsynced on NVMe
   on both. Chunks stay pinned there until a checkpoint that references
   them has reached object storage, then become ordinary L2 cache entries.
   Writes ≤ 4 KiB skip this: they ride inline in the Raft entry.
2. **Namespace.** The client sends the metadata op (new file version with
   its recipe, size, mtime) to the shard leader, which commits it through
   Raft (2 of 3 NVMe logs).
3. Both run in parallel. The `fsync` returns when both are acknowledged.

Latency budget in one region (*derived*, to be measured in milestone A):
one round trip to two chunk nodes in parallel (~0.2–0.4 ms in-DC plus an
NVMe fsync, ~0.05–0.2 ms) overlapped with a round trip to the leader plus
its fsync and one follower round trip (~0.4–0.8 ms). About 0.7–1.2 ms p50.
From a client in another cloud, add its round trip to the region; that is
physics and the docs will say so (Archil has the same).

**The block path uses the same journal.** vold's `peer` flush level already
writes the blocks dirtied since the last flush plus a chained flush manifest
to the L2 (`flushdur.go`). Milestone A points it at the journal (two
copies, pinned until the next commit lands) and builds the missing replay
(S2): on a start after a host loss, the control plane finds the newest
manifest chain past the head and the new host applies it before the guest
boots. Until the cell exists in a region, the journal for block volumes is
"two L2 nodes, or S3" (§18, milestone A). No region runs an L2 node today, so
on prod the first version of A writes the journal to S3. That is correct but
costs one PUT round trip per flush (+20–60 ms, `vol-rpo.md`). That is why it
is an opt-in `fsync` class for databases and ledgers, never the default,
until the cell brings it to about 1 ms.

**Fencing the chain on S3.** Each manifest is written at a key derived from
(mount, generation, seq) with a create-only conditional PUT
(`If-None-Match: *`). Before it replays, the new host writes a *seal* at the
next seq of the old generation the same way. A zombie host's next flush
then fails to create its key and returns `EIO`, so it never acknowledges an
`fsync` the replay did not see. If the object store does not honour
conditional PUTs, the head pointer moves into the control plane instead:
one row CAS per flush batch, under the existing `mount_fenced` check.
Verified on 2026-11-04 against the Development bucket (`s3.fr-par.scw.cloud`): a create-only PUT (`If-None-Match: *`) on an existing key answers `412 PreconditionFailed`, and an `If-Match` PUT with a stale ETag answers `412`; both succeed when the precondition holds. So the seal-by-conditional-create fence works on Scaleway. The same test saw `GET` and `ListObjectsV2` answer `405 MethodNotAllowed` intermittently, then succeed on retry, so the replay's reads must retry 405 like a 5xx (test objects deleted afterwards).

**Bounds.** The journal is bounded per volume (default 4 GiB or the RPO
target of M0, 60 s, whichever is smaller). Past it, writers get M0's
proportional backpressure (slower, never an error), the same rule as the
block path.

### 4.5 The client (`ptfs`)

One Go core, several front ends. Go, because the host side (vold, nodefs,
volimg, volseq) is Go and the in-VM path embeds the core in vold.

**Core.** Session with the cell (one multiplexed TLS stream per client,
server-initiated messages for recalls and invalidations), lease renewal,
the metadata cache, the chunk cache, the write-back buffer, op capture and
replay, fencing.

**Front ends.**

| Platform | How | Notes |
|---|---|---|
| Linux | FUSE via go-fuse (already a dependency, v2.11), protocol 7.31+ with writeback cache, `readdirplus`, `FUSE_NOTIFY_INVAL_*`, and passthrough (kernel ≥ 6.9) for files fully in the local cache | the node code is a sibling of nodefs's; needs `/dev/fuse` and `CAP_SYS_ADMIN` or `fusermount3` |
| Our VMs | the host's vold runs the core once per (volume, host); nodefs serves it to every guest over vsock; nothing new in the guest | one client per host, not per VM: 64 VMs count once against R2. This is node share's plumbing with the cell instead of a host-kernel replica |
| macOS, phase 1 | an NFSv3 server on `127.0.0.1` inside `ptfs`, mounted with the built-in NFS client | no kernel extension, works on every supported macOS, no notarised system extension. Close-to-open is native to NFS. Locks through NLM loopback |
| macOS, phase 2 | an FSKit module (Swift shim over the Go core via XPC) in a signed app | better metadata latency and Finder integration; macOS 15.4+ |
| Kubernetes | CSI driver (§4.7) running `ptfs` per node | |
| Windows (later) | WinFsp front end over the same core | welcomed by the bar, not required |
| No mount possible (Lambda, Fargate) | the S3 API (§12) or the existing files API | |

**Install and update.** A signed static binary per OS and architecture,
shipped with `pt` (`pt vol mount`), with a version floor the cell enforces
so a vulnerable client can be refused (Archil had to cut clients off after a
CA incident; we plan for it from day one).

### 4.6 The data path for reads

`page cache → client chunk cache → cell (L2 / journal) → object storage`.
External clients never get object-storage credentials. They read chunks
from cell nodes with a **chunk ticket**: the metadata reply that hands a
client a file's recipe also carries a short-lived HMAC over (org, volume,
chunk shas, expiry). Cell nodes check the ticket, serve from L2 or fetch
from object storage, and verify the hash. Knowing a hash is never enough to
read a chunk. Hosts keep their current path (L1 → L2 → object storage).

### 4.7 The CSI driver

- **Controller:** `CreateVolume` creates or opens a Platinum volume (shared
  kind, or a block volume for `ReadOnlyMany`), `DeleteVolume` deletes it if
  the StorageClass says so, `CreateSnapshot` is a Platinum snapshot,
  `CreateVolume` from a snapshot is a fork. The controller holds an
  org-scoped key in a Kubernetes Secret.
- **Node:** a DaemonSet running `ptfs` once per (volume, node), bind-mounting
  into pods. RWX, RWO and ROX. The node gets per-volume mount tokens from
  the controller, never the org key.
- Shipped as a Helm chart with the client version pinned.

## 5. Delegations and leases with fencing

**Session lease.** A client's session is one lease, TTL 10 s, renewed every
2 s in one message that covers every lock and delegation the client holds
on that cell. The client counts validity from when it *sent* the renewal,
minus a 1 s margin for clock drift, on its monotonic clock. The server
counts from when it received it. So the client always believes its lease
ends before the server does.

**Kinds of delegation.**

| Kind | Granted on | Lets the client | Recalled when |
|---|---|---|---|
| **read** (file or directory) | open or `readdir` when nobody is writing it | cache attributes, pages, listings and negative lookups with no revalidation | another client writes or changes it |
| **write** (directory tree) | the first create, write-open or rename in a tree no other client is using; or explicitly (`ptfs checkout <path>`) | create, write, rename, delete, lock inside the tree locally; flush ops in batches | another client opens anything in the tree for writing, or reads a file whose latest version is still in the holder's buffer |
| **volume** | `--exclusive` mount | the whole volume, like today's single writer | another client mounts |

**Granting is automatic.** The server grants the widest tree that has no
other active client, up to the volume root. Two agents in sibling
directories each get their own. A tree with readers but no writers can be
write-delegated with read delegations broken first. Archil makes users
manage delegations by hand today; ours are automatic from the first
release, with `checkout` as an explicit override.

**Recall.**
1. The server sends a recall on the holder's stream.
2. The holder flushes its buffered ops and data for the tree (they become
   ordinary journal writes), then returns the delegation.
3. The requester's op proceeds; the tree is now in shared mode, where each
   namespace change is a round trip and data is close-to-open.
4. If the holder does not answer, the server waits until the holder's
   lease has certainly expired (TTL + margin), bumps the tree's **epoch**
   and grants elsewhere. The holder, past its own validity, has already
   stopped accepting writes and returns `EIO` for anything not yet
   flushed; its later requests carry the old epoch and are refused.
5. When contention ends (no other writer for 30 s), the tree can be
   delegated again.

**What a holder may lose.** Only writes that were never fsynced and were
still in its buffer when it died or lost its lease. Its fsynced writes are
in the journal. This is the same contract as a local disk.

**Fencing everywhere.** Every op carries (session, delegation epoch). The
shard refuses a stale epoch inside the same Raft entry that would apply
the op, so there is no window. This is today's `mount_fenced` generation
check, made per tree.

## 6. Consistency semantics

| Situation | Guarantee |
|---|---|
| One client | full POSIX, read-after-write, through the kernel's caches |
| Namespace ops (create, unlink, mkdir, rename, link, setattr) | linearizable: once acknowledged, every client's next lookup sees it. Rename is atomic, also across directories and shards |
| File data between clients | close-to-open: an `open` after another client's `close` (or `fsync`) sees all of it. Under a read delegation, the cached copy is valid until recalled, so this costs no round trip |
| Attributes without a delegation | at most 1 s stale (FUSE attr timeout); `open` always revalidates |
| `O_APPEND` from several clients | each write is appended atomically at the end the shard decides, never torn, never overwritten |
| mmap | coherent within a client; close-to-open across clients |
| `fsync` / `fdatasync` / `O_SYNC` / `sync` | durable in the journal before returning (§4.4) |
| `close` | not durable by default (as on a local disk); `--sync-close` makes it flush |
| Readers at a snapshot or commit | exact and immutable (MVCC read at a timestamp) |

Compared with Archil: attribute staleness 1 s against 30 s, listings
always current (Archil: up to 5 min), cross-client locks, atomic directory
renames in every format, and no `renameat2` gap: `RENAME_NOREPLACE` and
`RENAME_EXCHANGE` are single-shard or 2PC transactions like any rename, so
overlayfs upper directories work.

## 7. Locks

- `flock`, POSIX `fcntl` byte-range locks and OFD locks are records in the
  shard that owns the file, held under the session lease.
- **Fast path:** inside a write-delegated tree, locks are granted locally
  by the holder, since nobody else can open those files. They are made
  real on the server if the delegation is recalled, before it is returned.
- **Blocking locks** (`F_SETLKW`, `LOCK_EX` without `LOCK_NB`) wait in a
  queue on the shard; the grant is pushed to the waiter.
- **A dead holder's locks** drop when its lease expires (≤ 11 s), like
  NFSv4. A partitioned holder past its validity gets `EIO` on the locked
  file rather than continuing as if it held the lock.
- **Deadlock detection** for `fcntl` (`EDEADLK`) runs per shard over the
  wait-for graph; cross-shard cycles are broken by the waiter timeout.
- The git lock protocol (`O_CREAT|O_EXCL` on `x.lock`, then rename) is
  correct with no special case: `O_EXCL` create and rename are both
  linearizable here (`shared-fs-10k.md` needed StrongOps because its
  replicas apply ops optimistically; here the shard is the authority).

## 8. Metadata sharding: the 5,000-client math

What 5,000 clients on one volume cost, and where it goes (*derived*; the
milestone E benchmark replaces these with measurements).

| Load | Rate at 5,000 clients | Absorbed by |
|---|---|---|
| Lease renewals | 5,000 / 2 s = 2,500 msgs/s per cell, one per client whatever it holds | any node (the lease table is sharded by session) |
| Opens and stats of hot files (e.g. a dataset or a shared repo) | say 200/s per client = 1 M/s | read delegations: zero server ops for cached, unchanged objects. Without delegations: follower reads on 3 replicas × S shards; at 50k reads/s per replica, S = 7 |
| Mount storm (5,000 mounts in 60 s) | 83 mounts/s; each fetches the root and its first directories | constant per mount; the top of the tree is read-delegated and served from followers |
| Cold reads of chunks | bounded by bytes, not clients | client chunk cache, the cell's L2, object storage; one cold read per chunk per client, or per host for our VMs |
| Writes (several writers) | e.g. 500 writers × 20 namespace ops/s = 10k ops/s | spread over shards by directory; a shard sustains ~20k Raft-committed ops/s with batching (*derived* from etcd and CockroachDB figures; measured in E) |
| Invalidations after a write to a file 5,000 clients have open | 5,000 messages | fan-out from the shard through per-node relays; batched per client; a client with no delegation on it gets nothing (it revalidates on open) |
| Recalls | one per delegation holder, not per client | |

**Host aggregation.** In our fleet a host is one client per volume however
many VMs mount it. 5,000 VMs at 64 per host is about 80 clients.

**Hot spots and what we do.** A single directory receiving creates from many
writers splits into fragments. A single file written by many clients is a
lock-class or append-class workload by nature; the shard serialises it and
the benchmark reports its rate. A root directory read by everyone is
read-delegated.

## 9. Client caching

| Cache | What | Valid while |
|---|---|---|
| Kernel page cache | file pages (FUSE `keep_cache` when the version is unchanged; writeback cache on) | the file's version id is unchanged; a recall or invalidation drops it |
| Attribute and entry cache | attrs, directory entries, negative entries | 1 s, or until recall under a delegation |
| **Chunk cache on local disk** | content-addressed chunks, verified on read, shared by all the org's volumes on that client | forever (immutable); LRU by size, default min(10% of the disk, 20 GiB) |
| Inline small files | contents of files ≤ 4 KiB arrive with `readdirplus` | as attributes |
| Write-back buffer | dirty data and pending ops, journaled on local disk | until flushed (≤ 1 s idle, ≤ 5 s busy, or `fsync`) |

The chunk cache on disk is where we beat Archil's RAM-only client cache
(min(25% RAM, 2 GiB)): a re-mount after a reboot, a second checkout of a
repository, or a model that is larger than RAM reads at local-disk speed.

**Prefetch.** Sequential read-ahead (4 MiB), a directory's small files in
one batch when its listing is read with `readdirplus` (what `git status` and
`npm` need), and the recorded working set of the last mount of this
volume on this client.

## 10. The two paths together

- **A machine's own disks stay on the block path.** Root, work and home in
  PTXP keep ext4 over ublk, local-disk speed and M0's bounded RPO. Nothing
  here slows them.
- **Shared volumes serve what is shared:** datasets and weights read by
  thousands of machines, a team's repository read by agents, a shared home,
  outputs gathered from a swarm, and anything mounted from outside.
- **A block volume is readable on the file path at any commit**, from
  anywhere, with no conversion (`index.bin`). That is milestone B's first
  step.
- **Single-writer external mounts of a block volume** (milestone B2)
  write through the file path; the client's changes land as commits
  merged per file, the same path `vol.files` writes use today.
- **Block checkout of a shared volume** (later): a machine that wants a
  shared tree at local speed takes a write delegation on it, materialises
  it as an ext4 device (§4.2), works on the block path, and on release its
  commit's `index.bin` diff becomes ordinary metadata ops. Other clients see
  the tree as delegated (they wait for the release, or read the last
  version). This is how a swarm agent can work at block speed on a tree
  the rest of the swarm can still see.
- **One history.** Block commits and shared checkpoints are rows in the same
  commits table with the same retention, tags and billing.

## 11. Snapshot, fork and merge

- **Snapshot of a shared volume:** record (volume, HLC timestamp) and pin
  versions at or below it from garbage collection. O(1), target ≤ 15 ms.
  The checkpointer later lands it as a commit.
- **Fork:** a new volume whose shards start empty with a parent pointer
  (parent volume, timestamp). A read misses in the child, falls through to
  the parent as of the timestamp, and caches the result. Writes go to the
  child only. O(1), target ≤ 35 ms. This is Neon's branch model applied to
  a filesystem.
- **Fork of a block volume into a shared one:** §4.2, metadata only.
- **Whole-computer checkpoint (M1):** vold's multi-device cut for the block
  volumes, and a timestamp for each shared volume, at the same instant.
  Shards guarantee a timestamp is "closed" (no later write can land below
  it) within milliseconds, so the cut waits at most that long.
- **Merge (M2):** three-way per file against the common ancestor
  snapshot. Each side's changes come from the MVCC change feed since the
  ancestor's timestamp (cost proportional to changes, not size). Rules are
  the existing R1–R12 plus M2's keyed JSON and `git merge-file`, with a
  conflict report. The result is applied as one cross-shard transaction,
  so a merge is atomic.

## 12. Export to a bucket and the S3 gateway

**Export (one-shot).** `POST /v1/volumes/:id/exports {bucket, prefix,
credentials ref, at}` writes the commit's files as plain objects at their
paths in the customer's bucket, plus `.platinum/commit.json` naming the
commit. Symlinks are small objects with a `x-amz-meta-pt-symlink` header,
and hard links are copies (S3 has neither). Runs on the cell's stateless
exporter, reading chunks from L2 and object storage.

**Mirror (continuous).** The exporter follows the volume's checkpoints and
applies each diff (PUT changed files, DELETE removed ones). It lags by one
checkpoint (≤ 5 s busy) and states the commit it mirrors. A directory
rename is a diff, so it shows as copies plus deletes in the bucket, but the
volume itself renames atomically. The mirror is one-way: writes into the
bucket are not read back (unlike Archil, which reads bucket-side changes and
warns that mixed writes may corrupt). Read-only import of a bucket as a
shared layer is a separate, later feature.

**S3 gateway.** A per-volume S3 API on the cell's stateless gateway:
`GetObject` (ranges), `HeadObject`, `ListObjectsV2`, `PutObject`,
`DeleteObject`, `CopyObject`, multipart upload. `versionId=<commit id>` or
`versionId=<snapshot>` reads history. A `PutObject` is create + write +
rename as one transaction, so readers never see a partial object.
Credentials are SigV4 keys scoped to one volume (and optionally a prefix,
read-only or read-write), minted by the API.

## 13. Auth and multi-tenant isolation for clients outside our VMs

- **Mount tokens.** `POST /v1/volumes/:id/mount-tokens {mode: ro|rw, path?,
  ttl, max_uses?}` mints a token scoped to one volume (and optionally a
  subtree), with a TTL. Stored hashed. A client presents it once over TLS
  and receives a session; the token is read from `PT_MOUNT_TOKEN`, a file
  or stdin, never argv. The API key itself never reaches the cell.
- **Session credentials** are short-lived (1 h, refreshed over the
  session), bound to the TLS connection.
- **Chunk tickets** (§4.6) scope data reads to what the session may see.
- **Path confinement** is enforced by the shard, not the client: a token for
  `/datasets` cannot name an inode outside it, checked on every op.
- **POSIX identity.** External clients are root-squashed by default:
  every op runs as the token's uid/gid (default 1000), and mode bits are
  enforced by the shard. POSIX permissions are not a tenant boundary (one
  volume belongs to one org); the token is.
- **Isolation of tenants on the cell:** a shard holds one volume, a volume
  one org. Per-session and per-org rate limits on ops and bytes, per-volume
  inode and journal quotas, and fair queuing per org on each node, so one
  tenant's storm cannot starve another's `fsync`.
- **Encryption.** TLS 1.3 in transit. At rest, today's object-storage
  encryption; per-org chunk encryption keys (#2659 §6.2) are a later step
  that this design does not block (chunk ids stay hashes of plaintext
  within an org).
- **Audit.** Every token mint, mount, and revocation is an audit event
  (`docs/audit.md`). A token can be revoked; its sessions end within one
  lease period.
- **Client version floor** enforced at session start (§4.5).

## 14. Failure model and RPO per path

| Failure | Block path (ublk) | File path (shared) |
|---|---|---|
| Client process crash (laptop, VM in another cloud) | n/a | unflushed, unsynced writes in its buffer (≤ 1–5 s); fsynced writes kept; its delegations and locks expire in ≤ 11 s; the on-disk buffer is replayed on remount if its epoch is still current, else saved as conflict copies |
| Platinum host loss | today: since the last commit (M0: ≤ 60 s). After milestone A: zero for acknowledged fsyncs on `fsync`-class volumes | the host is a client: same as a client crash; nothing acknowledged is lost |
| One cell node lost | reads fall through to other copies and object storage; journal copies re-replicated | Raft groups elect a new leader in ≤ 3 s; ops stall for that long, nothing acknowledged lost |
| Two cell nodes lost at once (of ≥ 3) | journal chunks with both copies on those nodes lost → volumes fall back to their last commit (alerted) | shards with two replicas on those nodes stop until a node returns; if the data is gone, recover from the last checkpoint and lose up to one checkpoint interval (alerted, paged). Placement spreads replicas across racks to make this rare |
| Region / DC loss | committed data is in object storage | same: last checkpoint (≤ 5 s busy, ≤ 60 s bound) |
| Client partitioned from the cell | n/a | reads from cache continue; writes buffer up to the buffer cap, then block; locked and delegated paths return `EIO` past lease validity; on rejoin, stale-epoch ops become conflict copies, never silent loss |
| Control plane down | running mounts run; commits queue | running mounts run; new mounts and token mints fail |
| Object storage down | commits queue, backpressure | checkpoints queue; the journal grows to its cap, then backpressure |
| Zombie holder returns | `mount_fenced`, alerted (#1641) | stale epoch refused, alerted |

**RPO, stated per path:**

| Path | Acknowledged `fsync` | Writes never fsynced |
|---|---|---|
| Block, default (`async`) | ≤ 60 s (M0) | ≤ 60 s |
| Block, `fsync` class (milestone A) | 0 | ≤ 60 s |
| File path, any client | 0 | the client's buffer, ≤ 5 s |

Multi-AZ: Scaleway fr-par has three AZs. The first cell lives in the AZ
with the hosts; Archil's tier is multi-AZ. A cross-AZ placement of the
second Raft replica and second chunk copy is a configuration of the same
design and costs about +1 ms on `fsync` (*derived*); it needs a decision on
hardware (§19).

## 15. Cost

**Infrastructure, per region** (*derived*, to be replaced by measured
sizing in milestone E):

- A cell of 3 nodes like the cache nodes (NVMe, 25 Gbit). The Raft logs and
  metadata of 10k active volumes fit easily (metadata is ~1 KiB per file;
  100 M files ≈ 100 GB × 3 copies).
- The journal holds at most 60 s of writes per active volume; at 1 GB/s of
  regional write, 2 copies, that is ~120 GB live.
- The L2 is sized by the hot set as in `regional-l2-cas-cache.md` §22.
- Object-storage requests: one checkpoint per busy volume every 5 s is
  ~0.2 PUT/s per volume plus chunks; batching chunks into packs keeps it
  at WarpStream's lesson (never one object per small write).

**Price.** Today a volume bills $0.0599 per GiB-month for its compressed
unique data, flat (`docs/billing.md`). Archil charges $0.20 per GiB-month
for data touched in the last hour plus $0.025 for storage, and $0.07/GB
egress. Data in the journal and L2 costs us SSD, and a swarm of 5,000
clients reading one hot volume costs us cell bandwidth that the flat rate
does not see. Whether to add an "active" price, and whether external mounts
pay egress, is a **pricing decision for Marko** (§19). The design meters
both from the start (journal GiB-hours per volume, bytes served to external
clients per volume) so the decision can be made on data.

## 16. Parity matrix against Archil

Archil column: Archil's own published material (sources in #2685).

| Capability | Archil | Platinum target | How we meet or beat it | How we measure it |
|---|---|---|---|---|
| Linux client | FUSE (Rust), root, `/dev/fuse` | FUSE (Go), `fusermount3` or root | go-fuse, writeback cache, passthrough for cached files | xfstests generic group + pjdfstest pass rate; milestone B/D |
| macOS client | FSKit, macOS 26+, Apple Silicon only | NFS loopback (13+, Intel and Apple Silicon), then FSKit | wider OS range from day one | same small-file suite on a Mac |
| Windows | none | WinFsp, later | beats when shipped | – |
| Kubernetes | CSI, RWO/RWX | CSI, RWO/RWX/ROX, snapshots and clone from snapshot | snapshot = fork, O(1) | csi-sanity + a kind cluster e2e |
| Partner sandboxes (E2B, Modal, Daytona, Fly, Cloud Run, Vercel) | yes | yes (any FUSE Linux) | same | a mount from each in the e2e matrix |
| Clients per volume | 5,000 | ≥ 5,000, measured | delegations, follower reads, host aggregation | milestone E: 5,000 simulated then real clients |
| Several writers | delegations (manual), conditional mode (last writer wins) | automatic delegations; shared mode with linearizable namespace | no manual checkout needed; no LWW on namespace | multi-writer suite (§17.2) |
| Cross-client locks | no (client-local) | yes: flock, fcntl, OFD | locks in the shard under leases | lock suite across 2 and 50 clients |
| Crashed writer | delegations held until `--force` | lease expiry ≤ 11 s, epoch fencing | automatic | kill -9 drill: time to next writer |
| Consistency | close-to-open; attrs 30 s, listings 5 min stale by default | close-to-open; attrs ≤ 1 s; listings current; namespace linearizable | | visibility probe p50/p99 |
| Atomic directory rename | yes (not in native bucket format) | yes, always, across shards | 2PC | rename suite |
| `renameat2` flags, overlayfs upper | no | yes | | xfstests + Docker overlay2 on a mount |
| xattrs, ACLs | xattrs behind a flag; no ACLs | xattrs on; POSIX ACLs as xattrs | | pjdfstest |
| Durable `fsync` | 2.0 ms p50, 8.2 ms p95, multi-AZ | ≤ 1.5 ms p50, ≤ 5 ms p99 in-region; multi-AZ by decision | Raft + 2 chunk copies on NVMe | 4 KiB `O_SYNC` write latency, the script published |
| Host / node loss | no acknowledged data lost | same | | host-kill drill: 0 acked writes lost |
| Snapshot | 13 ms p50, manual | ≤ 15 ms, plus automatic history every 5–10 s | MVCC timestamp | latency script |
| Fork / branch | 33 ms p50; sandbox must be stopped | ≤ 35 ms, running machines too | parent-pointer fork | latency script |
| Whole-machine snapshot | no | yes (M1) | multi-device cut + timestamps | M1 counter test |
| Merge | future work | yes (M2) | three-way per file from change feeds | M2 suite |
| Export to own bucket | native format (no versioning) or flat-block | plain-file export and continuous mirror of any version; versioning kept on our side | | export diff test |
| S3 API | per disk, `versionId=checkpoint` | per volume, `versionId=commit` | | s3-tests subset |
| Small files, delegated writer | `npm ci` 1.16×, `git clone` 1.28× local | ≤ 1.2× local on the file path; block path 0.7–0.8× | local write-back + disk chunk cache | #2659 harness on the file path |
| Client cache | RAM, ≤ 2 GiB | RAM + local disk chunk cache | survives remount and reboot | warm re-mount `git status` |
| Mount latency | 50 ms p50 | ≤ 100 ms p50 in-region | one round trip + root delegation | latency script |
| Write throughput per volume | capped at 1 GB/s | ≥ 1 GB/s, sharded chunk writes | chunk writes spread over cell nodes | fio sequential |
| Auth | disk tokens with TTL, IAM, SigV4 per disk | mount tokens with TTL and subtree scope, SigV4 per volume and prefix | subtree scoping | token tests |
| Isolation within a disk | none (one credential = whole disk) | subtree-scoped tokens, root-squash | | confinement suite |
| Regions | AWS, GCP | every Platinum region with a cell; external clients from any cloud | | – |
| Price, hot data | $0.20/GiB-month active + $0.025 stored, $0.07/GB egress | $0.0599 flat today; decision pending (§19) | | – |

## 17. Benchmarks and acceptance tests

Everything extends #2659's harness (`bench.sh`, `smallfile.py`, the storm
probe) and `shared-fs-10k.md`'s suites. Every run records SHA, lane, host
and client versions, client location, and is compared with local disk on
the same client.

### 17.1 Small-file workloads (per milestone, every client type)

#2659's `bench.sh` and `smallfile.py` run on: local disk of the client, the
block path in a VM, the file path from a VM, the file path from a laptop
(Linux and Mac), from a VM in another cloud, and under a delegation versus
in shared mode. Workloads: create/stat/unlink 20k files, 4 KiB write+fsync
p50/p99, atomic save, SQLite `synchronous=full`, `npm install`, `pnpm
install`, `git clone` of Linux, cold and warm `git status`, checkout,
`rm -rf`, `cargo build`. Gate: the R7 ratios.

### 17.2 Multi-writer correctness suite (`verify/shvol/mw`)

- **POSIX:** pjdfstest (all 8,789 cases) and xfstests `generic` on one
  client and on two clients sharing the mount.
- **Rename atomicity:** N clients rename files and directories into and out
  of a shared directory while M clients `stat` and list it; no reader ever
  sees a name missing in both places or present in both, across shards.
- **Close-to-open:** writer writes a versioned payload and closes; on a
  signal, readers on other clients open and check they read exactly that
  version or later (never earlier, never torn). 10k rounds, 2 and 50
  clients.
- **Locks:** `flock`, `fcntl` ranges and OFD locks contended from 2 to 50
  clients; a shared counter incremented under the lock must equal the
  number of increments; deadlock detection returns `EDEADLK`; killing a
  holder releases within 11 s.
- **Appends:** N clients `O_APPEND` fixed-size records; the file holds every
  record exactly once, untorn.
- **Delegations:** automatic grant to a lone writer (local-speed numbers),
  recall on a second writer (no lost write, recall time p99), kill -9 of a
  holder, partition of a holder (it returns `EIO`; no stale epoch op lands).
- **git:** `shared-fs-10k.md`'s gitfs suite: N clients commit, rebase,
  `update-ref` CAS on a shared branch; `git fsck --full` clean everywhere.
- A **Jepsen-style history checker** (Elle-like) over the recorded ops for
  linearizability of namespace ops.

### 17.3 Durability drills

- **fsync latency:** 4 KiB `O_SYNC` writes and SQLite FULL commits, p50/p95/p99,
  published with the script, in the shape of Archil's latency table.
- **Host-kill drill (block path, milestone A):** the existing
  `verify/rpo/drill.py hostloss` with a timestamped fsync writer log, on an
  `fsync`-class volume. Kill Cloud Hypervisor, kill vold, and power off the
  host. Pass: zero acknowledged fsyncs missing after the box comes back on
  another host.
- **Client-kill and cell-node-kill drill (file path):** writers on several
  clients fsync a ledger; kill -9 a client, kill a cell node, kill the Raft
  leader, partition a client for 60 s. Pass: zero acknowledged writes lost,
  zero stale-epoch writes applied.

### 17.4 Scale (milestone E)

- **5,000 concurrent mounts.** A load client runs K simulated `ptfs`
  sessions per process (real protocol, no kernel mount), from many hosts;
  ramp 0 → 5,000 in 60 s. Each session: mount, walk a 100k-file tree, open
  and read a working set, hold leases, and a fraction write. Measured:
  mount latency, op latency p50/p99 per kind, lease renewal lag,
  invalidation fan-out time, cell CPU/disk/network, bytes per client.
- **Real clients:** 500 real FUSE mounts on our VMs (≈8 hosts) plus 100
  from another cloud, then 5,000 real.
- **Writer scaling:** 1 → 1,000 writers on disjoint and on shared
  directories.
- Pass: every op class within its latency target at 5,000 clients, no
  lease expiries without a fault, cell resources under 70%.

### 17.5 Snapshot, fork, merge

Latency of each (p50/p99) at 1 GB, 100 GB and 1 TB volumes (must be flat);
M1's one-instant counter test; M2's fork-and-merge suite.

## 18. Milestones

Ordered by user value and risk. Each one ships alone, through the lanes, and
is done when its benchmark passes on prod, not when its code merges.

| # | Milestone | Ships | Done when | Depends on |
|---|---|---|---|---|
| **A** | **Durable `fsync` on the block path** (M3) | `durability: fsync` per volume (API, `pt`, SDK); vold `peer` level sent by the control plane; the flush chain fenced by generation; **S2 replay** on a start after a host loss; the journal as "two L2 nodes, or S3 when the region has none" | host-kill drill loses 0 acked fsyncs; fsync p50 overhead ≤ 1 ms in-DC with L2 (≤ 60 ms via S3); `npm install` and `git clone` within 10% of today on `async` volumes | M0 (#2670) |
| **B1** | **Read-only mount from anywhere** | `pt vol mount <vol>[@commit] <dir> --read-only`: `ptfs` for Linux (FUSE) and macOS (NFS loopback) over the existing files API, local chunk cache | mounts a volume at head or a commit on a Linux box and a Mac; `git status`, `ls -R`, reads of a 1 GB file correct; benchmark vs local disk published | nothing new on the server |
| **B2** | **Single-writer mount from anywhere** | `pt vol mount <vol> <dir>` read-write with a volume-wide lease; changes land as batched commits merged per file (the `vol.files` path) | single-writer suite + #2659 workloads on the mount; a VM mounting the same volume sees each commit after a pull | B1; a batched mutation route on the API |
| **C** | **The cell, and many readers plus one writer** | volseqd (single shard per volume), the journal, the mount endpoint, mount tokens; shared volumes; block → shared fork; readers see the writer's closes live | close-to-open suite with 1 writer and 100 readers; durable fsync p50 ≤ 1.5 ms; client-kill and cell-node-kill drills | A; Marko's OK for the public mount endpoint (§19) |
| **D** | **Delegations and multi-writer** | leases, automatic delegations, recall, shared mode, cross-client locks, 2PC rename, in-VM path through vold + nodefs | §17.2 suite green on 2, 10 and 50 clients; delegated writer ≤ 1.2× local | C |
| **E** | **5,000 clients** | shard split and move, follower reads, invalidation relays, per-org fair queuing | §17.4 | D |
| **F** | **CSI, export, S3 gateway** | CSI driver + Helm chart; export and mirror; per-volume S3 API | csi-sanity; export diff test; s3-tests subset | C (export needs only commits: it can ship after B1) |
| **G** | **Instant versions and merge on shared volumes** | MVCC snapshot and fork; whole-computer checkpoints with M1; merge with M2 | §17.5 | D, M1, M2 |

### Status (2026-11-04; B1+ 2026-12-06)

| Milestone | State | Evidence |
|---|---|---|
| A | owned here by agreement with M0's owner; starts after #2670 merges (shared `VolPolicy` and vold files) | – |
| B1 | built, PR #2699: `clients/ptfs`, plus listings carrying mode, owner and symlink target | prod, volume `e2e-shvol-a5f476dd` (6,082 files, deleted afterwards): every file byte-identical on macOS (NFS loopback, no root) and Linux (FUSE); writes refused; mount 0.2–0.5 s; re-mount from disk cache 0 requests, full read 3.5 s against 2.3 s local on macOS; warm `git status` 0.14–0.22 s against 0.02–0.07 s local |
| B1+ (read-write on shared volumes) | built, branch `feat/ptfs-mount-anywhere`: ptfs 0.2 mounts a **shared** volume read-write and live over the public files API (no new public endpoint: the control plane still proxies to the shared volume service on the private network). Close-to-open: a file is uploaded whole on close/fsync (FUSE) or after 1 s idle (NFS); a mount polls the head (one stat of `/`) every 2 s and applies a new listing when it moved; listings carry each file's `version` so cached bytes stay valid while it does. New server surface: `POST /files/symlink`, `PATCH /files` (mode, mtime; the file API's `attr` op). Block volumes stay read-only (B2 not built: block writes are commits through a host gateway and the block listing has no per-file version) | local stack only (real volume routes + real `sharedfs metad`, `clients/ptfs/e2e`): POSIX checks pass across two mounts on macOS (NFS) and Linux (FUSE, in a container); a write+close on one mount visible on the other in 1.8–2.0 s (p50 1.84 s, n=10) |

What B1 taught, for B2 and C:
- **The cold read is request-bound:** one files-API call per file, through
  API → gateway host → object storage, capped at 20/s to protect the
  control plane. First read of 6,082 files: 271 s (Linux) to 560 s (macOS).
  The next step on the existing API is a bulk read (a directory as one
  stream from the gateway). The real fix is C's chunk reads from the cell.
- **Owners must be mapped.** A sandbox's uid means nothing on a laptop, and
  git refuses a repository another uid owns. ptfs shows files as the
  mounting user by default, which is the root-squash posture of §13.
- **Executable bits need the listing fields.** Until hosts roll with #2699,
  every executable shows as 0644 (84 of 84 in the test repo).

Notes:
- **A is first** because it is the gap every comparison leads with, it is
  needed by every later milestone (the journal), and it coordinates with M0
  (#2670), which is in flight in the same files.
- **B1 needs no new server surface,** so it ships while the cell is being
  built and gives "mount anywhere, read-only" to users at once. Its
  transport is replaced by the cell in C without changing the user's
  command.
- **C is the first milestone that exposes a new public endpoint.** It waits
  for Marko's decision.
- Estimates (*rough*): A 3–4 weeks; B1 1–2 weeks; B2 2 weeks; C 6–8 weeks;
  D 6–8 weeks; E 4–6 weeks; F 4 weeks; G 4–6 weeks after M1/M2.

## 19. Decisions (Marko, 2026-11-04)

Asked and answered. These are now requirements.

1. **Endpoints: build all of it, end to end, public.** Marko: "Id consider
   adding all that e2e… also a full s3 endpoint & all like all of the
   things." Approved for public exposure:
   - **`mount.<region>.platinum.dev`**, TLS on 443: the cell's front door for
     `ptfs` (milestone C onward).
   - **`s3.<region>.platinum.dev`**: a full S3-compatible API per volume.
     "Full" means multipart upload, ranged `GET`, `ListObjectsV2`,
     presigned URLs, versioning mapped onto our commits (`versionId` =
     commit id; `ListObjectVersions` walks history), and checksums
     (`Content-MD5`, `x-amz-checksum-*` CRC32/CRC32C/SHA1/SHA256).
   - **Proof of compatibility:** the AWS CLI, boto3 and the AWS JS SDK
     v3 against every operation, plus a standard conformance suite
     (Ceph `s3-tests`, the subset that applies to a single-bucket-per-
     volume model), reported pass/fail per test.
   - **DNS/TLS:** normal patterns. Cloudflare owns the records. A name
     whose TLS Caddy terminates on our nodes stays DNS-only (grey cloud),
     like the sandbox wildcards. The rollout report includes the DNS
     answers, the certificate chain and expiry, and a TLS handshake from
     outside.
2. **Pricing: "100% correct so that we are charging correctly."**
   - Meter every dimension exactly, end to end:
     - stored GB-hours (as today);
     - the hot / fast-save tier: journal and L2 bytes pinned for a volume,
       in GiB-hours;
     - bytes served to clients outside Platinum (egress), mount and S3
       alike;
     - requests, wherever they carry a real cost (object-storage PUT/GET
       they cause, S3 API calls).
   - Each rate is set so it never sells below cost, in the existing
     billing system's conventions (`docs/billing*.md`: µ$ per unit, daily
     receipts, `volume.storage`-style events).
   - A test reconciles the meters against the real usage of throwaway
     e2e resources: bytes written, read and served, measured on the
     client, must equal the receipts.
   - **The rate card goes in this doc, and is shown to Marko before any
     customer is charged.** Until then, every new dimension records at
     $0, the way Worker storage launched (`docs/billing.md`).
3. **Security: strict defaults.**
   - Root-squash: files show as, and ops run as, the token's identity.
   - Mount tokens scoped to one volume and optionally a subtree, with a
     TTL, stored hashed, read from env/file/stdin, never argv.
   - A client version floor, enforced at session start.
   - BYOC and self-hosted cells come later.
4. **Hardware: the recommendation, "probably".**
   - Reuse the regional cache-node type for the cell.
   - Place the second replica (the Raft follower and the second chunk
     copy) in another fr-par AZ: true multi-AZ, about +1 ms on `fsync`.
     The `fsync` target becomes ≤ 2.5 ms p50 multi-AZ (Archil: 2.0 ms),
     with ≤ 1.5 ms p50 kept as the single-AZ figure.

**What changes in the plan.**
- Milestone C ships the public mount endpoint; F ships the full S3
  endpoint. Both are cleared for prod, after their benchmarks pass.
- Metering lands with each milestone, not after: B1's bytes served
  through the files API already count as volume transfer (`countOut`);
  C adds journal/L2 GiB-hours and external egress; F adds S3 requests.
- The rate card (§15) is filled with measured costs before C goes live
  to customers.

## 20. Risks

| Risk | Mitigation |
|---|---|
| A new distributed metadata service is the hardest part and can lose data if wrong | Raft from etcd-io (battle-tested), a TLA+ model of leases, delegations and 2PC before protocol code (as `shared-fs-10k.md` F3 asks), the Jepsen-style checker in CI, checkpoints to object storage every few seconds so a bug costs at most an interval |
| FUSE tax on metadata-heavy work | delegations make most ops local; passthrough for cached files; the block path stays for a machine's own disks; measure every milestone against local disk |
| macOS NFS loopback limits (no inotify-like events across clients, attribute caching quirks) | FSKit front end in phase 2; document |
| Customers depend on an external mount we must keep running | the cell is regional and redundant; mounts survive control-plane outages; status page per region |
| Cost of hot data at scale | metered from day one; pricing decision (§19) |
| Overlap with `shared-fs-10k.md` | one service (volseqd), one benchmark suite; the in-VM shared home and `/work` become shared volumes served through the host, with that doc's classes as policies on top |

## 21. Coordination

- M0 / RPO (#2670) owns vold's commit, cut and backpressure code. Milestone
  A builds on it after it merges and touches `flushdur.go`, the replay, and
  the control plane's policy; boundaries are agreed with its owner before
  any edit.
- Host robustness work (ublk reaper, watchdog, heal) is not touched.
- Only one agent dispatches `promote-prod` or `deploy-hosts` at a time.

# Stateful, horizontally scalable compute: the computer as a versioned filesystem

Status: research and design proposal, 2026-11-04. Read against `origin/main` at `5afd405c3` (#2650). Nothing here is built unless it says "today."

**Related designs** (this page synthesizes them and does not replace them):
- [`ptxp-v2.md` §12](../docs/internal/ptxp-v2.md) (the elastic Desktop, "Neon for whole computers");
- [`platinum-stateless-compute.md`](../docs/internal/platinum-stateless-compute.md) (the refactor, phases S0–S10);
- [`shared-fs-10k.md`](../docs/internal/shared-fs-10k.md) (one live filesystem for 10k agents);
- [`volume-node-share.md`](../docs/internal/volume-node-share.md);
- [`vold-flush-durability.md`](../docs/internal/vold-flush-durability.md);
- [`regional-l2-cas-cache.md`](../docs/internal/regional-l2-cas-cache.md);
- [`instant-cold-resume.md`](../docs/internal/instant-cold-resume.md).

## 0. Summary

**The ask.** Marko, verbatim: "Stateful horizontally scaleable compute is needed. We need to decouple everything that makes a machine into a distributed scaleable, (versionable) filesystem… infini scaleable FS & infinite compute that we can attach it to… 1 distributed shared filesystem." And: "this is not solved yet, right?" Later: "with versioned distributed compute, any compute anywhere would just work flawlessly."

**Short answers.**

1. **Partly solved.** Separating compute from versioned storage on object storage is solved and proven (Neon, Aurora, Snowflake, WarpStream, and Platinum's own vold). Forking a running machine is solved commercially, with caveats (CodeSandbox, Morph, E2B). Two things are **not** solved by anyone:
   - POSIX multi-writer at local-disk speed;
   - general merge of divergent filesystem branches.

   Nobody sells the combination: a whole computer on one versioned timeline, forkable with its processes, attached to any amount of disposable compute (§2, §3).
2. **"One distributed shared filesystem" is the wrong unit; one versioned timeline is the right one.**
   - Every system that is fast for small files is fast because exactly one machine owns the data (CephFS "loner" capabilities, Weka's adaptive caching, Platinum's block volumes).
   - In our measurements a FUSE filesystem with a metadata database was **3–40x slower** than a Platinum volume on `npm`, `git` and small-file tests, even with no network at all (§5).
   - So: hot data goes in single-writer volumes, at local speed. Read-mostly data goes in immutable, versioned shared layers. The few multi-writer classes (home, git refs) get explicit merge rules. Everything is tied together by **one timeline of checkpoints** for the whole computer. **Fork → work → merge** is how it scales (§7).
3. **Platinum already has most of the substrate.** Single-writer CoW volumes over content-addressed object storage, metadata-only fork, generation fencing, a regional L2 design and flush levels. The measurements show its hot path is already local-disk class: `npm install` 9.6 s against 12.6 s on a laptop's NVMe, `git status` on 97k files in 0.7–0.9 s cold (§5).
4. **The gaps** (§4.5):
   - no whole-machine timeline;
   - forks keep no memory and cold-boot in about 20 s;
   - no user-facing merge;
   - `fsync` is not host-loss durable;
   - the "RPO ≤ 60 s enforced" promise is not what the code enforces;
   - the save path depended on the guest (this week's fd-limit wedge #2493 and freeze storm #2615).
5. **"Any compute anywhere" is true for correctness and durability**, once versioned volumes in object storage are the only truth and every server is a hash-verified cache. **It is not yet true** for performance, cache locality, memory snapshots (tied to CPUID) or trust on third-party metal. Each of those can be neutralized with classes, regional and peer caches, portable CPU profiles plus cold boot, and encryption with scoped credentials and trust tiers. The purchase rule against non-standard servers should become an automatic qualification pipeline (§6).
6. **First steps** (§8):
   - **M0:** crash-consistent cadence commits and proportional backpressure, so RPO is bounded under write storms without guest cooperation.
   - **M1:** whole-machine checkpoints via a multi-device cut in vold.
   - **M2:** merge as a primitive.
   - **Prototype first:** the multi-device cut.

**Terms used throughout.**
- **Volume:** a versioned block device.
- **Commit:** an immutable version of one volume.
- **Checkpoint:** an immutable record naming one commit per volume of a computer, plus an optional memory image, cut at one instant.
- **Branch:** a movable pointer to a checkpoint.
- **Fork:** a new branch at a checkpoint.
- **Merge:** applying one branch's changes since a common ancestor onto another.
- **RPO:** how much recent work a failure can lose.
- **Crash-consistent:** a state equal to a sudden power loss.
- **App-consistent:** a state after the applications or filesystem flushed.

## 1. The ask and the framing already given

Marko was given this framing before this document. It is checked against the code in §4.

- **Disaggregated compute and storage.** Capacity is easy. The hard part is coordinating multiple writers and metadata: small-file operations, coherence and `fsync`.
- **Where Platinum is.**
  - Single-writer copy-on-write volumes backed by content-addressed storage on object storage (vold, ublk, commits), attachable to any host and forkable (`ptxp fork`, `ptxp scale`).
  - A shared home volume.
  - A per-machine `/work` ("node share is off for your org").
  - JuiceFS mounted on hosts. **Correction:** JuiceFS was retired on 2026-09-25 by #1268, see §4.2.
- **The proposed direction.**
  1. Versioned single-writer volumes for hot work.
  2. A shared layer for data that is mostly read or rarely changes.
  3. One namespace and timeline for the whole computer, so it can be snapshotted, restored and branched as a unit.
  4. Fork → merge as the way to scale.

This document tests that direction against the state of the art (§2, §3), the code (§4) and measurements (§5). It then adds the hardware-independence argument (§6) and makes the direction concrete (§7, §8). The direction holds. The two refinements are where the shared layer ends (§7.8) and that merge must be per class of data (§7.5).

## 2. State of the art

Every system below answers the same four questions differently:

- **Consistency model:** what a reader on another machine is guaranteed to see, and what `fsync` (the call that asks for durability) promises.
- **Metadata architecture:** where names, directories, file-to-block maps and versions live. Metadata is the hard part. Bytes scale easily; names and their ordering don't.
- **Small-file performance:** the cost of `create`, `stat` (read a file's attributes), `close` and `fsync`. This is what `git`, `npm` and compilers stress.
- **Versioning and branching:** how a point in time is named, how a copy is made, and whether two copies can be combined again.

### 2.1 Databases and logs that split compute from storage

**Neon** (serverless Postgres).
- **Architecture:** compute is stock Postgres that "exists to execute work, not to preserve data" ([architecture overview](https://neon.com/docs/introduction/architecture-overview)). It streams its WAL (write-ahead log: the ordered record of every change) to **safekeepers**, a Paxos group in which "compute nodes act as proposers" ([Neon: Paxos](https://neon.com/blog/paxos)). Pageservers turn the WAL into immutable layer files on S3 and act as "just a cache of what's stored in the object storage" ([architecture decisions](https://neon.com/blog/architecture-decisions-in-neon)).
- **Consistency:** a single writer per timeline, fenced by Paxos terms. A commit is durable "once a quorum of safekeepers has acknowledged the WAL record" (architecture overview). S3 is not on the commit path ([walservice.md](https://github.com/neondatabase/neon/blob/main/docs/walservice.md)).
- **Metadata:** layer files keyed by (key range, LSN range), never modified in place, LSM-style. An LSN (log sequence number) is a position in the WAL.
- **Small ops:** a commit costs one round trip to a safekeeper majority. A page miss costs an RPC to the pageserver, then possibly an S3 GET.
- **Branching:** a read names an LSN, and a branch is a pointer to (parent timeline, LSN) with copy-on-write: "only new or modified data consumes additional storage" ([branching](https://neon.com/docs/introduction/branching)). Neon has no merge.
- **Lesson:** separate the small, fast durability quorum from the big history store, and make every read name a version. Then branch, point-in-time restore and replica are one operation.

**Amazon Aurora** ([Verbitski et al., SIGMOD 2017](https://cdn.amazon.science/dc/2b/4ef2b89649f9a393d37d3e042f4e/amazon-aurora-design-considerations-for-high-throughput-cloud-native-relational-databases.pdf)).
- **Architecture:** "the log is the database." The writer ships only redo records to a storage fleet of 10 GB segments, each replicated 6 ways across 3 AZs, and storage materializes pages in the background.
- **Consistency:** writes need 4 of 6 copies and reads 3 of 6. There is one writer plus up to 15 readers on the same volume. Commit is acknowledged when the durable point (VDL) passes the commit's LSN, so no consensus runs on the hot path.
- **Metadata:** the storage control plane keeps volume metadata in DynamoDB.
- **Small ops:** the paper reports 7.7x fewer I/Os per transaction than mirrored MySQL, replica lag under 20 ms, and crash recovery under 10 s.
- **Branching:** fast clones are storage-level copy-on-write, "up to 15 clones" before a clone becomes a full copy ([Aurora cloning](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Clone.html)).
- **Multi-writer:** Aurora's multi-writer story (Limitless) is sharding behind routers, each shard still a single writer ([Limitless architecture](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/limitless-architecture.html)).
- **Lesson:** ship deltas, not pages. Size the replication unit for fast repair (10 GB in about 10 s), not for capacity.

**Snowflake** ([Dageville et al., SIGMOD 2016](https://info.snowflake.net/rs/252-RFO-227/images/Snowflake_SIGMOD.pdf)).
- **Architecture:** immutable micro-partition files on S3, stateless compute clusters with SSD caches, and a services layer whose "hard state is kept in a transactional key-value store", which is FoundationDB ([Snowflake on FoundationDB](https://www.snowflake.com/en/blog/how-foundationdb-powers-snowflake-metadata-forward)).
- **Consistency:** snapshot isolation over MVCC (multi-version concurrency control). A write adds and removes whole files, and the metadata transaction is the commit.
- **Small ops:** S3 objects "can only be (over-)written in full", so the design trades small-op latency for scan throughput.
- **Branching:** `CLONE` "simply copies the metadata"; time travel keeps removed files for up to 90 days.
- **Lesson:** when data is immutable, a version is a set of references in a transactional metadata store. Snapshot, clone and undo become nearly free. The metadata store becomes the system of record and must be the most reliable part.

**WarpStream** (Kafka on object storage).
- **Architecture:** stateless agents write batched multi-partition files straight to S3. A control plane sequences them, and "the file does not 'exist' in WarpStream until this step is completed" ([delayed sequencing](https://www.warpstream.com/blog/the-art-of-being-lazy-log-lower-latency-and-higher-availability-with-delayed-sequencing)).
- **Small ops:** about 400 ms p99 produce latency on S3 Standard ([Kafka is dead](https://www.warpstream.com/blog/kafka-is-dead-long-live-kafka)). On S3 Express One Zone it is 105 ms median and 170 ms p99, and 33 ms median with relaxed ordering ("Lightning topics").
- **Cost:** batching exists because one file per partition every 100 ms would cost about $130 per partition per month in PUTs alone ([architecture](https://docs.warpstream.com/warpstream/overview/architecture)).
- **Lesson:** on object storage, PUT latency plus the metadata commit *is* your fsync. Batch to amortize request cost.

**turbopuffer** (search on object storage).
- **Architecture:** the WAL lives on S3: "Every write adds a new file to the namespace's WAL directory." Commits are at most one per second per namespace, grouped ([architecture](https://turbopuffer.com/docs/architecture)).
- **Small ops:** a 500 kB write takes 165 ms at p50. A cold query takes 874 ms at p50 and a warm one 14 ms. RAM and NVMe are disposable caches.
- **Lesson:** object storage can be the only durable tier if you accept roughly 100–200 ms commits and design for few round trips.

Two object-storage primitives matter here:
- **S3 conditional writes:** `If-None-Match` arrived in August 2024 and `If-Match` compare-and-swap in November 2024 ([announcement 1](https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/), [announcement 2](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes)). A manifest object can therefore be a linearizable commit point for low-rate commits.
- **S3 Express One Zone:** single-digit millisecond requests, in a single AZ ([performance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-express-performance.html)).

### 2.2 Distributed filesystems

First, a definition: **close-to-open** consistency is the NFS baseline. A file closed on one client is seen in full by the next `open` on another, and nothing is promised between open and close. Attribute caches default to 3–60 s ([nfs(5)](https://man7.org/linux/man-pages/man5/nfs.5.html)).

**JuiceFS.**
- **Architecture:** a FUSE client (a filesystem implemented in user space). Data goes to object storage as 64 MB chunks, written as slices of blocks of at most 4 MB. Metadata goes to Redis, TiKV, PostgreSQL, MySQL or SQLite ([architecture](https://juicefs.com/docs/community/architecture)).
- **Consistency:** close-to-open by default, with 1 s kernel attribute and entry caches. A `write` only fills a buffer. `fsync` or `close` uploads and then commits metadata, and until then "other mount points cannot see the latest writes" ([cache guide](https://juicefs.com/docs/community/guide/cache)). `--writeback` commits metadata before the upload and can lose data if the cache disk fails. It passes all 8,789 pjdfstest cases. OFD locks are unsupported, a FUSE limit ([POSIX compatibility](https://juicefs.com/docs/community/posix_compatibility)).
- **Metadata:** JuiceFS's own benchmark shows file stat at 54k ops/s on Redis and 20k on PostgreSQL, but file *creation* at about 275–310 ops/s on every engine ([metadata engines benchmark](https://juicefs.com/docs/community/metadata_engines_benchmark)). Creation is bound by the object upload at close, not by the engine; that reading is ours, the doc doesn't say it.
- **Branching:** `juicefs clone` is metadata-only copy-on-write, but a directory clone "is not atomic" when the source changes during the clone ([clone guide](https://juicefs.com/docs/community/guide/clone)). It has no merge.

**CephFS.**
- **Architecture:** clients do file I/O directly to RADOS objects. A cluster of MDS daemons (metadata servers) journals metadata into RADOS ([CephFS](https://docs.ceph.com/en/latest/cephfs/)).
- **Consistency:** the strongest network filesystem here. The MDS hands out *capabilities*, and a single "loner" client gets all of them and caches like a local disk. When readers and writers mix, clients drop to synchronous I/O ([capabilities](https://docs.ceph.com/en/latest/cephfs/capabilities/), [POSIX notes](https://docs.ceph.com/en/latest/cephfs/posix/)).
- **Metadata:** scales with more MDS ranks and directory pinning. The automatic balancer is off by default and "can be slow or inefficient" ([multi-MDS](https://docs.ceph.com/en/latest/cephfs/multimds/)).
- **Branching:** snapshots are `mkdir .snap/x`, from one snapserver per filesystem ([snapshots](https://docs.ceph.com/en/latest/dev/cephfs-snapshots/)). Subvolume *clones are full copies* and "slow for very large data sets" ([fs-volumes](https://docs.ceph.com/en/latest/cephfs/fs-volumes/)).
- **Lesson:** exclusive-owner caching gives local speed exactly when one machine owns the data. That is our single-writer case.

**Lustre** ([manual](https://doc.lustre.org/lustre_manual.xhtml)).
- **Architecture:** metadata servers (MDT) hold names and layouts, and object servers (OST) hold striped data. A distributed lock manager (LDLM) gives byte-range and metadata locks, so semantics are effectively POSIX-strong.
- **Metadata:** DNE spreads directories over many MDTs. The manual's scaling table cites about 100k creates/s and 200k stats/s in production.
- **Small files:** these need extra OST round trips, hence Data-on-MDT ([DoM](https://wiki.lustre.org/Data_on_MDT)).
- **Branching:** snapshots need ZFS backends and a global write barrier, and they are "non-atomic across multiple MDTs and OSTs."
- **Lesson:** if versions span many servers, consistent snapshots need a freeze. Keep the version point in one transactional store.

**WekaFS** ([architecture white paper](https://www.weka.io/wp-content/uploads/resources/2023/03/weka-architecture-white-paper.pdf)).
- **Architecture:** user-space NVMe and DPDK, erasure-coded data, and thousands of hash-sharded "virtual metadata servers."
- **Consistency:** adaptive caching. A file used by one client is cached locally with no coordination, and the client switches to coherent mode when a second client opens it.
- **Small files:** the best audited small-file numbers in the industry. SPECstorage 2020 SWBUILD, a compile-like workload, reached 3,500–6,200 builds at 0.25–0.86 ms response time ([SPEC results](https://spec.org/storage2020/results/swbuild)).
- **Branching:** 4K copy-on-write snapshots, writable ones included, plus snapshot-to-object ([snapshots](https://docs.weka.io/weka-filesystems-and-object-stores/snapshots)).
- **Lesson:** sub-millisecond small-file performance on shared storage comes from *single-owner local caching* plus hash-sharded metadata on NVMe. It takes dedicated hardware and a 40-node cluster to show it.

**3FS** (DeepSeek, [design notes](https://github.com/deepseek-ai/3FS/blob/main/docs/design_notes.md)).
- **Architecture:** stateless metadata services over FoundationDB, with inodes and directory entries as keys under serializable transactions, and CRAQ chain replication on local SSDs.
- **Throughput:** 6.6 TiB/s of aggregate reads on 180 nodes ([README](https://github.com/deepseek-ai/3FS)).
- **Weak points, in its own words:** FUSE "only handles approximately 400K 4KiB reads per second"; small random reads over FUSE "perform poorly"; file length is only eventually consistent during writes.
- **Lesson:** FoundationDB-backed metadata makes renames and snapshots simple transactions. FUSE then becomes the ceiling, so the hot path needs a kernel or native client. 3FS is built for AI dataloaders, not `git`.

**Amazon EFS and FSx.**
- **EFS** is NFSv4.1 with close-to-open semantics. Best-case latency is about 1 ms to read and 2.7 ms to write ([performance](https://docs.aws.amazon.com/efs/latest/ug/performance.html)). AWS itself warns that an open/close round trip "can take as much time as reading or writing megabytes" and that these operations "generally cannot be made asynchronously or through a pipeline" ([tips](https://docs.aws.amazon.com/efs/latest/ug/performance-tips.html)). EFS has no snapshots.
- **FSx for Lustre** sells metadata IOPS explicitly: 1,500–192,000, where one IOPS is 2 creates or 0.1 directory renames ([performance](https://docs.aws.amazon.com/fsx/latest/LustreGuide/performance.html)).
- **FSx for OpenZFS** reaches a few hundred microseconds from its NVMe cache, with instant writable clones that pin their source snapshot ([snapshots](https://docs.aws.amazon.com/fsx/latest/OpenZFSGuide/snapshots-openzfs.html)). It is a single server, so it gets clean semantics by not scaling out.

### 2.3 Versioning systems

**ZFS and Btrfs.**
- **How snapshots work:** a snapshot is a new root of a copy-on-write block tree, atomic and free at creation ([zfsconcepts(7)](https://openzfs.github.io/openzfs-docs/man/master/7/zfsconcepts.7.html), [Btrfs subvolumes](https://btrfs.readthedocs.io/en/latest/Subvolumes.html)).
- **Clones:** writable, and they pin their origin snapshot.
- **Replication:** `send`/`recv` ships incremental streams along a *linear* lineage ([zfs-send(8)](https://openzfs.github.io/openzfs-docs/man/master/8/zfs-send.8.html)). Btrfs reflinks clone single files.
- **Merge:** neither has one. Block trees carry no notion of "the same file changed on both sides."

**lakeFS.**
- **How it's stored:** a commit is a two-level Merkle tree of SSTables naming objects. Branches are zero-copy pointers, with a mutable staging area in a KV store ([internals](https://docs.lakefs.io/concepts/internals/)).
- **Merge:** a three-way diff per object against the nearest common ancestor. A conflict is both sides changing an object differently. Resolution is all-or-nothing: `source-wins` or `dest-wins` for the whole merge, with no per-file choice.
- **Lesson:** merge exists *only because* the unit is a named object with a common ancestor.

**Git.**
- **How it's stored:** a content-addressed object store of blobs, trees and commits, packed with deltas ([Git objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)).
- **Merge:** `ort` three-way merge of trees, with text merged hunk by hunk and binaries in conflict ([merge strategies](https://git-scm.com/docs/merge-strategies)).
- **Scaling limit:** the worktree, not the object store. `git status` must `lstat()` every tracked file. GitHub measured 17.6 s on Chromium (about 393k files) and 85 s at 2M files, down to under 1 s with FSMonitor (a filesystem watcher) and the untracked cache ([GitHub engineering](https://github.blog/engineering/infrastructure/improve-git-monorepo-performance-with-a-file-system-monitor/)).
- **Large-repo answers:** Scalar, partial clone and sparse checkout ([scalar](https://git-scm.com/docs/scalar), [partial clone](https://git-scm.com/docs/partial-clone)).

**Dolt** merges structured data cell by cell over prolly trees, content-defined B-trees ([merge](https://www.dolthub.com/docs/concepts/dolt/git/merge)). This shows that merge quality is set by how much structure the data exposes.

**Filesystem-level merge research.**
- **Ficus** auto-merges directories (a union of entries) and reports file conflicts to the owner ([USENIX 1994](https://usenix.org/legacy/publications/library/proceedings/bos94/heidemann.html)).
- **Coda** runs application-specific resolvers per file type, with manual repair when they fail ([USENIX 1995](https://www.usenix.org/legacy/publications/library/proceedings/neworl/kumar.html)).
- **Unison** shows conflicts and propagates neither side by default ([manual](https://raw.githubusercontent.com/bcpierce00/unison/documentation/unison-manual.txt)).
- **The pattern after 30 years:** namespaces merge, opaque bytes don't.

### 2.4 Machine snapshots and sandbox products

**Firecracker** ([snapshot support](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md)).
- **What's captured:** memory and device state. Disks are the caller's job.
- **Memory restore:** memory is `MAP_PRIVATE`-mapped or served page by page by a userfaultfd handler.
- **Clone caveats:** the docs call resuming one snapshot more than once "insecure." VMGenID reseeds only the kernel random generator, so application-level unique state is duplicated. Network connections are not preserved, the clock must be corrected, and restore requires identical hardware.

**Cloud Hypervisor** ([snapshot/restore](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/snapshot_restore.md), [live migration](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/live_migration.md)). It is what Platinum runs.
- **What's captured:** `config.json`, `memory-ranges` and `state.json`. Disks are separate.
- **Memory restore:** eager copy, on-demand via userfaultfd, or copy-on-write.
- **Live migration:** precopy or postcopy, with a 300 ms downtime *target*. Disks must be at the same paths on both hosts.

**Sandbox products:**

| Product | Captures memory and processes | Disk model | Fork of a running machine | Published latency |
|---|---|---|---|---|
| CodeSandbox | yes | CoW | yes | clone < 2 s, resume 200–300 ms ([post](https://dev.to/codesandboxio/how-we-clone-a-running-vm-in-2-seconds-39m3)) |
| Morph Cloud | branches "instance state" | yes | yes, `branch(count=N)` ([docs](https://cloud.morph.so/docs/documentation/instances/branch)) | < 250 ms (claim) |
| E2B | yes (pause) | Firecracker disk | not documented | pause ~4 s/GiB, resume ~1 s ([persistence](https://docs.e2b.dev/sandbox/persistence)) |
| Fly.io | yes (suspend, ≤ 2 GB) | local NVMe volume tied to a host | no; volume fork only ([volumes](https://docs.fly.io/volumes/overview)) | resume "a few hundred ms" ([suspend](https://docs.fly.io/reference/suspend-resume)) |
| Daytona | yes on VM sandboxes | yes | start N from a snapshot ([snapshots](https://www.daytona.io/docs/en/snapshots/)) | not published |
| Modal | yes, as a cold-start template | Volumes: explicit commit/reload, "last write wins" ([volumes](https://modal.com/docs/guide/volumes)) | no | 3–10x faster cold start ([memory snapshots](https://modal.com/docs/guide/memory-snapshot)) |
| Vercel Sandbox | no | filesystem snapshot, region-bound | yes, disk only ([snapshots](https://vercel.com/docs/vercel-sandbox/concepts/snapshots)) | not published |
| GitHub Codespaces | no | container snapshot (prebuild) | no ([prebuilds](https://docs.github.com/en/codespaces/prebuilding-your-codespaces/about-github-codespaces-prebuilds)) | not published |

**Research lineage:**
- Potemkin's flash cloning (SOSP 2005, [paper](https://www.eng.utah.edu/csl-sem/old/f05/papers/potemkin-sosp05.pdf)) cloned only within one host.
- SnowFlock's cross-host VM fork (EuroSys 2009, [paper](https://www.cs.toronto.edu/~brudno/snowflock_eurosys.pdf)) forked a 1 GB VM to N clones in 600–800 ms, and threw children's state away rather than merging it.
- REAP (ASPLOS 2021, [arXiv](https://arxiv.org/abs/2101.09355)) and FaaSnap (EuroSys 2022, [paper](https://www.sysnet.ucsd.edu/~voelker/pubs/faasnap-eurosys22.pdf)) show that restore latency is page-fault bound and fixed by prefetching the recorded working set.

## 3. Is this solved?

Marko asked: "this is not solved yet, right?" The honest answer is that the *pieces* are solved, two of the three hard parts are not, and nobody sells the combination.

| Capability | Status | Who has it |
|---|---|---|
| Disaggregated compute and storage, object storage as truth, disposable caches | **Solved**, commercially and in open source | Neon, Aurora, Snowflake, WarpStream, turbopuffer, JuiceFS, and Platinum's vold |
| Instant zero-copy branch of one volume or database | **Solved** | Neon, Aurora (≤ 15 CoW clones), Snowflake `CLONE`, ZFS/Btrfs, lakeFS, JuiceFS `clone`, Platinum `forkVolume` |
| A consistent snapshot across many volumes or servers | **Solved inside one system with one metadata store**; needs a global barrier otherwise | Snowflake (one FoundationDB transaction), ZFS `snapshot -r` within a pool; Lustre needs a write barrier and is still non-atomic across servers |
| Branch a whole *running* machine, processes included | **Solved commercially, with known caveats** | CodeSandbox (< 2 s clone), Morph `branch(N)`, E2B and Fly pause/resume, Daytona VM snapshots. Caveats everywhere: duplicated randomness and identity, broken network connections, clock, same-hardware restore |
| A branch of a machine that is portable across hardware and regions | **Not solved** | Firecracker requires identical hardware; Vercel snapshots are region-bound; Fly discards suspend images on host migration |
| POSIX multi-writer at local-disk speed | **Not solved** for general multi-writer metadata-heavy work. Solved only for **one active writer**, with coherence costs paid only on real sharing | CephFS's "loner" capabilities and Weka's adaptive caching give local speed to a single owner. With real concurrent writers every system falls to synchronous or close-to-open behaviour, and metadata ops pay a network round trip: EFS open/close, JuiceFS creates at about 300/s per engine benchmark, Lustre locks. Weka's sub-ms SWBUILD needs dedicated NVMe clusters and kernel bypass |
| Merge of divergent filesystem branches | **Not solved in general.** Solved for namespaces and for structured or text content with a common ancestor | Git (three-way, text hunks), lakeFS (whole object, one side wins), Dolt (cells), Ficus and Coda (directory union, per-type resolvers). No block-level system merges. Nobody merges memory |

So the claim to make, internally and to customers, is precise:
- **Unsolved:** "one infinitely scalable POSIX filesystem that many machines write at local speed." Nobody has it, and physics (a round trip per coordinated metadata op) says nobody will for arbitrary workloads.
- **Buildable from proven parts, and not sold by anyone:** a computer whose state is versioned volumes on one timeline, branched in seconds with or without its processes, attached to any amount of disposable compute, with merge-back for the parts that have structure. That is Platinum's opening.

## 4. Platinum today

This section describes what `origin/main` at `5afd405c3` (#2650) does. It quotes the code where the docs and code disagree. Paths are relative to the repo root.

### 4.1 The pieces

```text
 guest (Cloud Hypervisor microVM)                   host (bare metal)                         region
 ┌──────────────────────────────┐   virtio-blk    ┌──────────────────────────────────┐     ┌───────────────────┐
 │ ext4  /         (vda, root)  │◀──────────────▶ │ vold: one ublk device per mount  │     │ object storage    │
 │ ext4  /home/dev (vdb, home)  │                 │   epochs = sparse CoW overlays   │────▶│ (S3 API): blocks, │
 │ ext4  /work     (exclusive)  │                 │   L1 block cache on NVMe (XFS)   │     │ maps, commits     │
 │ /tmp  loop file on root      │   vsock         │   commit loop, freeze, fencing   │     └───────────────────┘
 │ invm-agent: exec, fsfreeze,  │◀──────────────▶ │ host-agent: CH launch, stop/     │     ┌───────────────────┐
 │   syncfs, nodefs relay       │                 │   resume, heartbeats             │────▶│ control plane     │
 └──────────────────────────────┘                 └──────────────────────────────────┘     │ (apps/api, PG):   │
                                                     optional regional L2 chunk cache ────▶│ volumes, commits, │
                                                                                           │ heads, mounts,    │
                                                                                           │ generations       │
                                                                                           └───────────────────┘
```

**A volume** is a guest-formatted ext4 image over content-addressed blocks.
- **Device:** vold (`hosts/host-agent/internal/vold`) serves each mount as a **ublk** device, a Linux block device whose I/O is handled by a user-space server. The guest sees it as a virtio-blk disk.
- **Blocks:** 1 MiB, named by their SHA-256. All-zero blocks are holes that are never stored (`internal/volimg/format.go`).
- **Writes:** they go to the active **epoch**, a sparse overlay file with a 4 KiB dirty bitmap (`vold/layers.go`).
- **Commit:** freezes the current epoch, starts a new one, uploads the dirty blocks and a new `image.json` (the block map) plus `index.bin` (a file index used for merges). The control plane then moves the volume's `head` under a Postgres row lock (`apps/api/src/vol/commits.ts`).
- **Storage tiers:** blocks live in a host L1 cache on NVMe, an optional regional L2 (`docs/internal/regional-l2-cas-cache.md`), and object storage, which is the source of truth.
- **Chunked format:** format 2 adds FastCDC content-defined chunking with a chunk catalog, behind a flag (`apps/api/src/vol/service.ts`).

**Fork** is metadata only. `forkVolume` copies `image.json` and `index.bin` to a new commit of a new volume, and blocks are shared within the org (`apps/api/src/vol/service.ts:321-372`).

**Single-writer fencing.** Every root disk and exclusive mount carries a `generation`. A commit must match host, generation and `base == head`, or it gets `409 mount_fenced` (`commits.ts:192-241`, `hostApi.ts`). Since #1641, a fenced data mount stops committing and its unsaved writes are dropped with an alert. There is no time-based writer lease. Fencing is by generation CAS (compare-and-swap) when the mount moves.

**A sandbox fork** (`api/sandboxes.ts`, `forkRootVolumeSandbox`):
1. Commit the root disk and exclusive mounts.
2. Fork each one as metadata.
3. Create a new sandbox that **cold-boots** the forked root on any host.

Shared mounts such as home are re-attached as the same volume. `ptxp fork` wraps this. `ptxp scale N` is client-side: one commit, then N forks at that commit, then N creates, 8 at a time (`ptxp/crates/ptxp/src/commands.rs`, `machine.rs`). There is no scale endpoint.

**Memory.**
- A stop of an ordinary sandbox can keep memory: freeze, `ch-remote pause`, `ch-remote snapshot`, final commit (`cmd/host-agent/pause.go`). Resume restores through userfaultfd with prefault.
- A **root-volume sandbox's stop never keeps memory**. Its next start cold-boots head (`stop_memory.go`).
- Every snapshot and fork is **disk-only**, because of Cloud Hypervisor v52 bugs (memory aliasing on re-snapshot, a virtio-blk flush wedge; `snapshot.go`, `docs/LIMITATIONS.md`).
- The snapshot-compatibility family is `<vendor>-<microarch>-<region>`. `/restore` requires a CPUID subset, and the control plane refuses a cross-family migration up front (`docs/FEATURES.md`).

### 4.2 The PTXP computer today

`ptxp/CONTEXT.md` and `docs/internal/ptxp-v2.md` split the computer by what each byte is worth:

| Path | What it is | Writers | Sharing across machines |
|---|---|---|---|
| `/` | the machine's root volume (OS, tools) | one machine | none; forked per machine |
| `/work` | an **exclusive** work volume per machine (`ptxp-api/src/boxes.rs`) | one machine | none, unless node share is on; work moves by git or `ptxp fork` |
| `/home/dev` | **one home volume** mounted by every machine of the user | many | node share off: each machine has a private copy-on-write mount; changes reach the others by commit → per-file merge → drive log in about 1–3 s, last writer wins |
| `/scratch`, `/tmp` | caches and build output | one machine | none; never saved (`/tmp` is a loop file on the root disk) |

**What "node share is off for your org" means.**
- **What it is:** a `ptxp` message, printed when `GET /v1/volumes/limits` returns `node_share: false` (`ptxp/crates/ptxp/src/onboard.rs`, `work.rs`).
- **Node share** (`docs/internal/volume-node-share.md`, `apps/api/src/vol/nodeShare.ts`) gives one host-kernel replica of a volume per host. It serves that replica to every guest on the host as FUSE over vsock ("nodefs"): real POSIX with `flock` on one host. Across hosts, changes travel through a change log and a sequencer stream in about 1–2 s.
- **Status:** it is built behind `flags.vol_node_share_enabled` and off in production. Without it, `/work` is per machine and `/home/dev` is a private copy-on-write mount on each machine.

**JuiceFS is no longer part of the system.** The framing given to Marko said "JuiceFS mounted on hosts." That was true until 2026-09-25, when #1268 (`c548a7db7`) replaced JuiceFS volumes, object-FUSE and virtio-fs shares with "one volume type … local-speed ext4 disk in the VM, object storage as the source of truth."
- **Before #1268:** JuiceFS CE ran on hosts with PostgreSQL metadata and a private S3 bucket, served into guests through virtio-fs.
- **What remains:** only import and cleanup scripts (`infra/scripts/import-legacy-juicefs-volume.sh`).
- **Why it went:** the virtio-fs device, not JuiceFS itself, wedged memory restores, left ghost PCI devices, piled processes into D-state and gave no cross-guest `flock` (`volume-node-share.md`, "the virtio-fs era").

That history matters for any plan that brings a shared filesystem back.

### 4.3 What a commit, an fsync and the RPO really are

The **RPO** (recovery point objective) is the most data a failure can lose, measured in time.

**Cadence.**
- **Data mounts:** a commit runs 5 s after the device first goes dirty.
- **Root and work mounts:** 10 s, with a 5 s minimum interval. A guest that is writing hard can have its commit put off for up to 30 s (`maxDeferMs`) (`vold/commit.go:3715-4079`, `apps/api/src/vol/mounts.ts` `ROOT_POLICY`).
- **Explicit commits** (API, stop, pull) are not deferred.

**Freeze.** A commit first asks the guest to `syncfs`. If that leaves the epoch clean, there is no freeze. Otherwise it `FIFREEZE`s the guest filesystem through invm-agent, switches epochs in milliseconds, thaws, then uploads (`commit.go:313-462`).

**fsync.**
- The default flush level is `commit`: a guest `fsync` returns as soon as the block is in the host overlay and a commit is *scheduled* (`vold/flushdur.go`, `docs/internal/vold-flush-durability.md`).
- An acknowledged fsync therefore **does not survive host loss**. Everything since the last landed commit is lost.
- The `peer` level (fsync waits until the blocks and a flush manifest are on the regional L2) exists, but is not sent by the control plane, and the replay that would make it useful (S2) is not built.

**RPO enforcement.**
- `ptxp-v2.md` promises "RPO for work ≤ 60 s, enforced." The code alerts at 300 s (`vold.rpo_breach`), throttles writes to about 20 MB/s after 900 s or 4 GiB dirty, and only behind `flags.vol_rpo_enabled` (`vold/backpressure.go`, `config.ts`).
- In practice the RPO is 5–10 s plus upload time while things are healthy. It stretches to about 5 min under a write storm before the crash-consistent fallback, and has no bound while object storage or the control plane is down. Backpressure only slows growth.

### 4.4 This week's lessons

**1. The Cloud Hypervisor fd limit (#2493, prod 2026-11-02).**
- **What happened:** main2's Cloud Hypervisor reached its 1024 open-file limit, the systemd default inherited through host-agent. It stopped accepting on its vsock socket.
- **Effect:** for 20 minutes the host could not exec, could not freeze, and the root disk stopped saving. Nothing paged.
- **Fix:** `LimitNOFILE=1048576`, a 30 s loop that raises every running CH, a `ch.fd_pressure` signal at 80%, and a `guest_unreachable` page.
- **Knock-on:** the same wedge left a ublk device that could not stop, holding its hypervisor in `blkdev_fsync` forever. #2650 bounded every ublk stop and added an orphan reaper.
- **Lesson:** *the save path ran through the guest's control channel.* When the channel died, durability died with it. A save that needs the guest's cooperation is only as available as the guest.

**2. The freeze storm (#2615, prod 2026-11-04 03:49–03:58).**
- **What happened:** a small-file install on main2 wrote to `/`, `/home` and `/work` faster than the devices took it. Every cadence commit's guest `syncfs` timed out.
- **The loop:** after `maxDeferMs`, vold froze anyway. `FIFREEZE` had to write back everything dirty with every writer blocked, outran its 30 s deadline, and the thaw queued behind it. Then the next cycle froze again. The box was frozen end to end for nine minutes.
- **Fix:** a cadence commit whose guest sync timed out no longer freezes. It fails and retries, and a run of failures falls back to a crash-consistent save of the device as it stands (the #2494 path).
- **Lesson:** *a consistent snapshot that needs the guest to drain its dirty pages costs time proportional to the dirty data, paid while every writer is stopped.* The crash-consistent cut costs O(1), because ext4's journal already makes a block-level cut recoverable. The default should be inverted: crash-consistent cadence commits, application-consistent freezes only on request.

### 4.5 Gaps against "the computer as a versioned filesystem"

1. **No single timeline.** Each volume has its own linear history and head. The computer (root + work + home, plus memory) has no version id, so it cannot be snapshotted, restored or branched as one unit. A fork commits each volume separately, at slightly different instants.
2. **Branching keeps no memory.** Forks cold-boot. Memory images are not part of any versioned object and cannot be forked. That is blocked on CH snapshot bugs and on root-volume stops never keeping memory.
3. **Merge exists, but only as the substrate's conflict rule.** Concurrent writers to one volume are reconciled per file, last writer wins (`overwritten`, `resurrected`, `skipped` in `docs/volumes.md`). There is no user-facing "merge this fork back" with a common ancestor and conflict report. `ptxp fork` hands work back through git only.
4. **fsync is not durable,** and the RPO promise is a doc, not a mechanism.
5. **Hot metadata.** Every commit, merge and restore moves a head under one Postgres row lock. The 2026-10-28 85 GB stall was the chunk catalog (`ptxp-v2.md`). `shared-fs-10k.md` lists the ceilings at 10k agents.
6. **The save path depends on the guest.** Freeze and `syncfs` go through invm-agent over vsock (lessons 1 and 2).
7. **Shared live filesystem is off.** Node share is built and flagged off. Across hosts, sharing is 1–3 s per-file convergence with last writer wins.

## 5. Measurements

All runs were on 2026-11-04.

### 5.1 Setup

- **Platinum (prod, eu-west):**
  - **Boxes:** two throwaway `e2e-fsbench-*` machines in the Kortix Dev org, 4 vCPU and 8 GB each, on a Scaleway EM-I520E host (EPYC 8434P). Guest kernel 6.8.
  - **Isolation:** each box had its own home volume and its own `/work` (`PT_HOME_VOLUME`, `PTXP_WORK_SHARE=0`, the pattern of `verify/experience/hang/run.py`).
  - **Cleanup:** both boxes, the fork, and their root and home volumes were deleted, and their absence was checked by API.
- **Targets inside the box:**
  - `/` (root volume, `vda`; `/work` lives on it with work share off);
  - `/home/dev` (home volume, `vdb`);
  - `/tmp` (an ext4 loop file on the root volume);
  - `/dev/shm` (tmpfs: RAM, the ceiling).
- **JuiceFS:**
  - JuiceFS is retired from the fleet (§4.2), so there was none to reach. Instead, JuiceFS 1.x was installed *inside* the box: Redis metadata on the same VM, a `file` bucket on the root volume, and the default client cache.
  - This is JuiceFS's **best case**: no network between client, metadata engine and storage. A production setup adds a network round trip per metadata operation and object-storage latency on close.
- **Local disk:** ext4 on a Docker Desktop volume (Linux VM on an Apple M4 Max laptop's internal NVMe, 4 CPUs, 8 GB). It is a different and faster CPU than the box, so compare filesystem-bound tests, not CPU-bound ones. The micro tests were also run on macOS APFS directly.
- **Method:**
  - Page caches were dropped before each cold test, except in Docker and macOS, where it isn't possible.
  - Micro tests were repeated three times on Platinum (two boxes). Ranges are shown where the runs differed.
  - Workloads ran once per target.
  - The harness is in the appendix.

### 5.2 Results

**Small-file and fsync micro tests** (seconds unless noted):

| Test | tmpfs (RAM) | Platinum root | Platinum home | Platinum `/tmp` (loop) | JuiceFS, best case | Local ext4 (M4 NVMe) | macOS APFS |
|---|---|---|---|---|---|---|---|
| create 20k × 4 KiB files | 0.30 | 0.58–0.60 | 0.60 | 0.57–1.15 | **22.9** | 0.21 | 1.49 |
| stat 20k, cold | 0.07 | 0.18–0.21 | 0.21 | 0.19–0.20 | **2.21** | 0.02 (warm) | 0.04 (warm) |
| unlink 20k | 0.15 | 0.43–0.44 | 0.44 | 1.12–1.15 | **10.7** | 0.10 | 0.71 |
| 4 KiB write+fsync, p50 / p99 (ms) | 0.003 / 0.01 | 0.51–0.54 / 0.70–0.91 | 0.54 / 0.82–1.18 | 0.74–0.77 / 0.96–1.0 | 0.52 / 0.98 | 0.56 / 3.75 | 0.04 / 0.07 † |
| atomic save: write, fsync, rename, fsync dir, p50 (ms) | 0.025 | 1.00–1.04 | 1.07–1.11 | 1.44–2.54 | 1.79 | 1.28 | 0.12 † |
| SQLite WAL `synchronous=full`, 1000 commits | 0.017 | 0.54–0.56 | 0.56–0.59 | 0.70–0.75 | 2.18 | 0.79 | 0.16 † |

† macOS `fsync` does not flush the drive's cache (that takes `F_FULLFSYNC`), so these numbers are not comparable.

**Developer workloads** (seconds):

| Workload | Platinum root | Platinum home | Platinum `/tmp` | JuiceFS, best case | Local ext4 (M4) |
|---|---|---|---|---|---|
| `npm install`, warm cache, Next.js + React + TS + ESLint + Vitest (12,324 files) | 9.6 | 9.7 | 10.5 | **24.7** | 12.6 |
| `pnpm install --offline`, warm store on the same FS (hardlinks) | 2.5 | 2.6 | 2.8 | **11.9** | 2.5 |
| `git clone --local` of Linux (depth 1; 97,359 files) | 20.2 | 21.1 | 21.6 | **164.6** | 29.1 |
| `sync` right after that clone | 2.9 | 3.3 | 3.3 | 0.1 | 6.6 |
| `git status`, cold cache | 0.88 | 0.70 | 1.16 | **9.59** | 0.79 (warm) |
| `git status`, warm | 0.22 | 0.23 | 0.22 | **5.17** | 0.17 |
| `rm -rf drivers/gpu && git checkout` (9,134 files, 655 MB) | 13.8 | 13.9 | 16.5 | **43.7** | 5.1 |
| `rm -rf` the Linux tree | 2.9 | 2.5 | 6.5 | **51.0** | 1.9 |
| `cargo build` ripgrep 14.1.1, debug, offline | 13.8 ‡ | 9.0 | 9.0 | 13.3 | 4.2 (faster CPU) |

‡ The first build warmed the toolchain's own files; later builds on the same box took 9.0 s.

**Separating CPU from filesystem.** The checkout row is the one where Platinum trails local by 2.7x.
- Re-running it on a quiet volume, after 90 s with no commits in flight, gave the same 14.8 s. Commit activity is not the cause.
- Generating the same 655 MB, 9,134-file tree with `git archive` took 1.9 s of pure CPU.
- Extracting it took 2.5 s on tmpfs, 2.8–3.0 s on root and home, 2.4 s on `/tmp`, and **22.7 s on JuiceFS**.
- So the Platinum volume adds 10–20% over RAM for this tree. The rest of the 14 s is git's own CPU work (index, zlib, hashing) on a slower core than the M4.

### 5.3 RPO and responsiveness under a write storm

While the benchmarks ran, a poller read `GET /v1/sandboxes/:id` every 3 s (`root_disk.unsaved_bytes`, `unsaved_age_s`, `backpressure`) and timed an `exec` of `true` through the API.

The storm itself:
- **Workload:** two parallel `git clone --local` of Linux into `/work`, about 195k files and 3.5 GB of new data in 31.5 s.
- **Probe:** an in-guest fsync probe on `/work`, writing 4 KiB plus fsync every 50 ms. It detects a frozen filesystem directly, because a frozen ext4 blocks the write.

| Measure | Result |
|---|---|
| Peak unsaved bytes on the root disk | **3.52 GB** |
| Peak unsaved age (the live RPO) | **24 s** (25 s over the whole session, 316 samples) |
| Backpressure engaged | never |
| Drain | unsaved went from 2.85 GB to 0 in about 6 s after the clones finished |
| fsync probe during the storm (5,642 samples) | p50 0.96 ms, p99 67 ms, **max 659 ms**, 0 stalls over 1 s |
| `exec true` through the API during the storm | p50 0.18 s, max 0.32 s, 0 failures |

**Reading.**
- On this host, a storm about twice the size of the main2 incident's 1.5 GB did not freeze the guest. Its RPO peaked at 24 s, inside `ptxp-v2.md`'s 60 s target.
- Two caveats. This was a 4 vCPU box writing about 110 MB/s; main2 is 16 vCPU and wrote to three devices at once. And the host's host-agent build (with or without #2615) was not checked.
- The test is reusable as the M0 acceptance benchmark (§8): run it at main2's size, on three volumes at once, with the freeze path forced.

### 5.4 Fork latency

On the first box:
- 1 GB of fresh data and a marker file were written to `/work`, then `POST /v1/sandboxes/:id/fork` was called. This commits the root disk, forks the volumes as metadata and cold-boots the fork.
- **The API call returned in 16.4 s.** That includes the final commit of the 1 GB.
- **The fork answered its first exec at 20.0 s**, with the marker intact.
- Reading the 1 GB file on the fork took 4.1 s (245 MB/s, page cache cold). The fork landed on the parent's host, so the blocks came from the host's L1, not object storage.

This is the cost today's disk-only fork pays for a cold boot. CodeSandbox-class memory forks are under 2 s.

### 5.5 What the numbers say

1. **The single-writer block-volume path is already local-disk class** for every small-file workload measured. `npm`, `pnpm`, `git clone` and `git status` on Platinum root and home volumes match or beat ext4 on a laptop NVMe. Metadata micro-ops cost about 2x tmpfs. The fast hot path doesn't need to be invented; it has to be protected.
2. **A FUSE filesystem with a metadata database is 3–40x slower on the same workloads, even in its best case.** JuiceFS with no network at all was 38x slower on small-file creates, 10x on cold `stat`, 8x on `git clone`, 11–23x on `git status` and 2.6x on `npm install`. This confirms #1268's decision and §3's verdict: a shared POSIX layer must not sit on the hot path of a machine's own work.
3. **Platinum's fast fsync is fast partly because it is not durable.** The 0.5 ms p50 is the `commit` flush level: the write is in the host overlay, not off the host (§4.3). Making fsync survive host loss (`peer`) will add an in-DC round trip. Measure it in M3 against this baseline.
4. **`/tmp` as a loop file on the root volume costs up to 2.5x** on unlink and atomic save (double journaling) and is saved with the root disk. Scratch that is never saved should be a separate never-committed device or tmpfs-backed.
5. **Fork is metadata plus a cold boot,** about 20 s to the first command. Memory forks (M4) are the path to seconds.

## 6. The thesis: with versioned state, any compute anywhere just works

Marko's claim is that once the computer is a versioned, distributed filesystem, compute is interchangeable: "any compute anywhere would just work flawlessly." Today the team has a rule against buying non-standard servers, such as a Hetzner auction EPYC 7401P (Zen 1, 512 GB, SATA SSDs) in FSN1. The rule exists because today a server is a pet. It holds state that only it has (unsaved overlays, fast-acked blocks pinned in L1, memory images), and its quirks become incidents.

This section argues that the thesis is right for **correctness and durability**, that it is wrong for **performance, locality, live memory and trust** until each is engineered, and how to engineer each one.

### 6.1 What becomes hardware-independent, and why

Suppose these invariants hold:

1. **I1, one truth.** Every byte of durable state is in a committed version in object storage, or in a quorum-acked journal on another failure domain (the `peer` flush level). Nothing durable lives only on one host.
2. **I2, a single fenced writer.** Every writable volume has exactly one writer generation. A commit from any other generation is refused (generation CAS, as `commits.ts` does today).
3. **I3, content addressing.** Every block is named by its hash and verified on read.
4. **I4, the host is a cache.** A host holds only caches (L1 blocks, page cache), uncommitted overlays, and running RAM.

Then the following are true whatever the server is:

- **A dead or misbehaving server loses no committed data.** By I1 the data is elsewhere. By I2 a zombie host's late writes are refused, never merged. Losing a host is the same event as losing a cache plus the RAM and the bytes written since the last commit. That loss is the RPO, which is a property of the volume's durability class, not of the server.
- **Wrong bytes are detected.** A flaky SATA SSD, bad non-ECC RAM in the cache path, or a corrupted L1 file all fail the hash check by I3. The read then falls through to L2 or object storage. Bad hardware becomes a performance event plus a quarantine signal, not corruption. The one exception: corruption *before* hashing, meaning a guest write corrupted in RAM on the way to the overlay. Non-ECC RAM can corrupt a block before its hash is computed, and that block is then committed faithfully. That is the real case for preferring ECC, and why the scorer's ×1.10 no-ECC penalty is right. It is a price, not a ban.
- **Any server can be drained, wiped or abandoned.** Running machines move off it through live migration or stop-and-resume elsewhere, or simply die and cold-boot from their last commit. Nothing needs to be copied off the box except RAM.

So **correctness and durability become hardware-independent**: a server is a disposable cache with CPUs attached.

The work to get there is closing I1 and I4 where they are violated today:
- uncommitted overlays (RPO, §7.6);
- fast-acked blocks pinned in L1 with only the L2 copy (`vold/fastack.go`);
- memory images held on the host;
- "ordinary" sandboxes still on host-local disks plus snapshots (`platinum-stateless-compute.md`).

### 6.2 What still depends on the hardware, and how to neutralise each

| Dependency | Why it remains | How to neutralise it |
|---|---|---|
| **Performance**: CPU generation, NVMe vs SATA, NIC | A Zen 1 core is about 0.65 of the fleet's Zen 4c baseline (`infra/compute-market/lib/cpu.ts`). SATA SSD L1 caches have about 5–10x the latency and a fraction of the IOPS of NVMe. A 1 GbE NIC caps cold-chunk pulls near 110 MB/s. | **Classes, placement, SLOs.** Every host gets a measured *class* (cpu score, cache IOPS, network bandwidth). A machine asks for an SLO, not a server. Examples: `interactive` (high clock, NVMe cache), `batch` (any CPU, priced per work done), `memory` (RAM-rich, slow CPU acceptable: CI runners, test fan-out, agents mostly waiting on an LLM). The scheduler's family pin (`scheduler.ts`) becomes a class constraint. Price per class, so a Zen 1 vCPU is sold as what it is. |
| **Data locality**: cold-cache pulls | A machine landing on a host that has never seen its volumes pulls blocks from object storage. A cross-region pull is tens of ms per request and costs egress. | Regional L2 chunk caches (`regional-l2-cas-cache.md`); **peer chunk fetch** from other hosts' L1 in the same DC (a block is verified by hash, so any peer is a valid source); working-set prefetch recorded at last run, the way REAP and FaaSnap prefetch memory; placement that prefers hosts already warm for the volume. The fork-heavy workload (N machines from one commit) is the best case: N−1 machines read blocks the first one pulled. |
| **Memory and process snapshots** | A memory image encodes CPU state and the CPUID features the guest saw. Restore requires a CPUID *subset* on the target; the snapshot-compatibility family is `<vendor>-<microarch>-<region>` (`docs/FEATURES.md`). A Zen 1 host cannot restore a guest that saw AVX-512 from Zen 4. | Two answers, used together. (a) **A portable CPU baseline profile:** boot machines that should move freely with a masked CPUID, for example x86-64-v3 (AVX2, no AVX-512), so their images restore on every host at or above it. That costs AVX-512 where it was available; offer a "native" profile for pinned workloads. (b) **Cold boot from the versioned disk** is always the fallback, and is correct by construction: the disk commit is hardware-neutral. A restore that cannot happen becomes a reboot that keeps every file, which is what `ptxp restart` already promises. |
| **Trust**: third-party bare metal | An auction server's previous tenant, its BMC/IPMI, its firmware and the provider's staff are outside our control. A host sees guest RAM in the clear and holds the keys it uses to read object storage. | Encrypt chunks client-side per org, so object storage and caches see ciphertext. Give hosts short-lived, scoped credentials that read only the chunks of volumes placed on them, never a fleet-wide bucket key. Measured boot or attestation where the hardware supports it (TPM 2.0; SEV-SNP from Zen 3 up, **not** on Zen 1). Admit **trust tiers**: untrusted hosts run only orgs or workloads that opted in (internal CI, public-repo agents), never a customer's secrets-bearing home volume. Wipe and reimage on every (re)admission. |

### 6.3 Automatic qualification and onboarding of any server

The rule "don't buy non-standard servers" should become **"any server that passes qualification, in the class it qualifies for."** Qualification is a pipeline, not a judgement call. It extends `infra/compute-market/lib/onboard.ts` and the install scripts.

1. **Order:** `cm.ts order` as today, test order by default.
2. **Admit:** a rescue boot, wipe, then the fleet's pinned host kernel and guest kernel (#2618, #2634). Register as `qualifying`, schedulable for nothing.
3. **Burn-in, about 2–6 hours.**
   - **Memory:** a memtester pass and EDAC counters (ECC hosts).
   - **Storage:** SMART health, then fio random-read/write and fsync latency on the cache device.
   - **Network:** iperf to the regional L2, and a timed object-storage pull of a reference volume.
   - **CPU:** a short benchmark (CPU score and steal), and the exact CPUID feature set, which maps to a snapshot family and to the portable profiles the host can serve.
   - **Hypervisor:** a Cloud Hypervisor boot, pause/snapshot/restore and live-migration round-trip with a canary guest.
   - **Kill drills:** the fd-limit drill (#2496) and a vold kill-and-recover.
4. **Classify:** compute the host's class vector and price from the measurements. Fail closed. A host that misses any hard gate (CPUID below the minimum profile, fsync p99 above the bound, hash errors, ECC errors) is returned, not admitted.
5. **Canary:** internal-only workloads for a day, in the lowest trust tier, with the chaos drill allowed to kill it.
6. **Serve:** admitted to its class. It is re-qualified continuously: a host whose hash-failure, ECC or fsync-latency signals degrade is drained and quarantined automatically, the same quarantine path a wedged host takes today.

Under I1–I4, a host that fails at any step costs only its own capacity.

### 6.4 What the current fleet would need to change

- **Close I1 for root and work volumes.**
  - Make cadence commits crash-consistent by default (§7.6), so the RPO is bounded under write storms.
  - Turn on `peer` flush durability for volumes that ask for fsync-durable writes, and build the manifest replay (S2).
  - Stop treating fast-acked L1 blocks as one of two copies on a host we might abandon: either require the L2 copy plus a second L2 replica, or don't fast-ack.
- **Memory images as volume objects** in object storage, not files on the host (`platinum-stateless-compute.md` S2/S10). Until then, losing a host loses memory, which is acceptable only because a cold boot from disk is correct.
- **Converge "ordinary" sandboxes onto volumes.** Today they still use host-local disks plus snapshots, with backup RPO up to about 90 minutes (`docs/snapshots.md`).
- **Classes in the scheduler**, replacing the implicit "every host is an EM-I520E" assumption. The scorer's penalties (old CPU ×1.5, SATA ×1.25, no ECC ×1.10, slow cores ×1/perf) become prices and placement constraints, not reasons to refuse a purchase.
- **Per-host scoped, short-lived object-storage credentials, and client-side chunk encryption,** before any third-party or auction host serves customer data.
- **A portable CPUID profile** option at machine creation, and cross-family restore attempted only between compatible profiles.
- **Peer chunk fetch** between hosts in a DC, so a cheap host with a small or slow cache is not penalised on every cold block.

### 6.5 Economics

Numbers from `infra/compute-market` against the public market on 2026-11-04 (`bun infra/compute-market/cm.ts baseline|search|deals`):

| Server | RAM | €/month | €/GB-RAM-month (raw) | Sellable slots (scorer) | €/slot-month |
|---|---|---|---|---|---|
| **Fleet baseline:** Scaleway EM-I520E-NVME, EPYC 8434P 48c, 2 × 3.84 TB NVMe, ECC | 384 GB | 606 | **1.58** | 240 (CPU-bound) | 2.52 |
| Hetzner auction, cheapest per GB today: Xeon E5-1650 v3, 6c, 128 GB, FSN1 | 128 GB | 112.7 | **0.88** | CPU-bound at 30 | 3.76 before penalties *derived* |
| OVH Eco, best per slot today: Ryzen 7 3800X 8c, 64 GB ECC, NVMe, GRA | 64 GB | 65 (+65 setup) | 1.02 | 40 | 2.20 (13% cheaper than the fleet) |
| Hetzner auction **EPYC 7401P, 24c Zen 1, 512 GB, SATA** (Marko's example) | 512 GB | not in today's feed (86 auction offers, largest 192 GB) | break-even at **€808/month** for raw €/GB | CPU slots 24 × 5 = 120; RAM slots 512 × 0.982 × 1.3 / 2 = 326 | depends on price |

What the table says:

- **Per GB of RAM, auction servers are roughly half the fleet's raw cost.** €0.88 against €1.58 today.
- **Per sellable slot (1 vCPU + 2 GB), they are usually *not* cheaper.** The scorer sells vCPUs at 5 per physical core, and old servers are core-poor: the 7401P has 24 cores against the fleet's 48. It is **CPU-bound at 120 slots while its RAM could back 326**. The scorer then multiplies by penalties: Zen 1 ≈ 0.65 per-core performance and old CPU ×1.5, plus SATA ×1.25.
- **The 7401P is a bad buy for the current product and a good buy for a different one.** The current product sells 2 GB per vCPU. A RAM-heavy class sells, say, 8–16 GB per vCPU for agents that idle on LLM calls, test fan-out, and memory-resident caches and L2 chunk caches. For that class the 7401P's 512 GB is the point. At a hypothetical €250/month it would cost €0.49/GB-month, a third of the fleet.
- **The thesis turns this into arithmetic.** Under I1–I4, buying one is a pricing decision with a bounded downside: if the server is bad, qualification rejects it or the drain loses nothing durable. Without I1–I4, buying one is a reliability bet, which is why the rule exists.

The sell side for reference: RAM bills at $0.0108/GiB-hour, about $7.9/GiB-month (`docs/billing.md`), so even the fleet's €1.58 raw cost leaves a wide margin. A RAM-rich class can be priced below the general RAM rate and still earn more per server.

## 7. Target architecture

### 7.1 The model in one paragraph

A **computer** is a named set of volumes plus, optionally, a memory image, versioned together on **one timeline**. Each point on the timeline is a **checkpoint**: an immutable record naming one commit per volume, and optionally one memory image, taken as one consistent cut. A **machine** is disposable compute attached to a checkpoint: it boots or restores from the checkpoint, writes as the single writer of its own branch, and produces new checkpoints. **Fork** creates a branch at a checkpoint in O(metadata). **Merge** brings a branch's changes back into another branch through per-class rules, with a common-ancestor checkpoint and a conflict report. **Shared data** is either immutable and versioned (read by many, written by publishing a new version), or one of a few narrow multi-writer classes with explicit merge rules. Nothing else is shared live.

This is Neon's model ("read at (timeline, LSN)") applied to a whole machine. It is the direction `ptxp-v2.md` §12 and `platinum-stateless-compute.md` already set ("Neon, for whole computers"). This document adds the timeline, the checkpoint, merge as a product primitive, and the line where sharing stops.

### 7.2 Components

```text
                       ┌──────────────────────────── control plane ─────────────────────────────┐
                       │ timeline service (new): computers, branches, checkpoints, merge jobs   │
                       │ volume catalog (today): volumes, commits, heads, generations, mounts   │
                       │ placement: classes, SLOs, warm-cache affinity, CPU profiles            │
                       └───────▲──────────────────────────▲──────────────────────────▲──────────┘
                               │ checkpoint CAS            │ commit CAS               │ place
 ┌─────────────────────────────┴───────┐  ┌───────────────┴─────────────┐  ┌────────────┴────────────┐
 │ host (any class)                    │  │ regional cache cell         │  │ object storage (truth)  │
 │  CH microVM ── virtio-blk ── vold   │  │  L2 chunk cache (2 copies)  │  │  chunks (per-org,       │
 │   root / work / home / scratch      │──│  flush journal (peer level) │──│   encrypted), commits,  │
 │   epochs, crash-consistent cut      │  │  peer-fetch directory       │  │   checkpoints, memory   │
 │  L1 cache, peer chunk server        │  └─────────────────────────────┘  │   images, layers        │
 │  memory image writer (CAS chunks)   │                                   └─────────────────────────┘
 └─────────────────────────────────────┘
```

1. **Timeline service** (new; a module of the control plane, in Postgres at first).
   - **Tables:** `computers`, `branches` (a head checkpoint per branch), `checkpoints` (immutable: `{id, parent_ids[], volumes: {name → commit_id}, memory_image?, cpu_profile?, cut: crash|app, created_at}`), `merges`.
   - **Moving a branch head** is one compare-and-swap on one row. That is the commit point of a checkpoint, the way Snowflake's metadata transaction is the commit of a table version.
2. **Volume catalog** (today). Volume commits stay as they are. A checkpoint *references* commits; it does not replace them. Per-volume history keeps working for API users who never use timelines.
3. **vold on each host** (today, extended).
   - A **multi-device cut:** pause the ublk queues of every writable mount of one VM, switch all their epochs, resume. That takes microseconds to milliseconds and needs no guest cooperation.
   - Per-volume upload bandwidth accounting.
   - A **peer chunk server** for other hosts in the DC.
4. **Memory image writer** (new). After `ch-remote snapshot`, the `memory-ranges` file is chunked into the same CAS (zero pages are holes, and pages identical to a parent image dedupe), and the checkpoint records it. Restores fetch lazily through userfaultfd with recorded-working-set prefetch.
5. **Regional cache cell** (specified: `regional-l2-cas-cache.md`). L2 chunk copies, the `peer` flush journal, and a directory of which host holds which hot chunks.
6. **Placement** (extended). Host classes, SLOs and CPU profiles (§6.2), plus warm-cache affinity.

### 7.3 Data paths

- **Write (hot path, unchanged):** guest ext4 → virtio-blk → ublk → active epoch overlay on host NVMe. **Local-disk speed**; the measurements in §5 confirm it.
- **Commit (background):**
  1. Take the cut: switch the epoch, with no guest freeze for cadence commits.
  2. Hash and upload the dirty blocks, deduped against L1, L2 and the catalog.
  3. Write `image.json`.
  4. CAS the volume head.
- **Checkpoint:**
  1. Cut every writable volume of the machine at one instant (the multi-device cut).
  2. Commit each.
  3. CAS the branch head to a checkpoint naming all the commits.

  A checkpoint is as consistent as a power loss of the whole machine: every volume at the same instant. That is what ext4, Postgres, SQLite and git are all designed to survive.
- **App-consistent checkpoint (on request):** the same, preceded by a guest `syncfs` plus `FIFREEZE` with the deadline and fallback #2615 introduced. Used before `save`, before a planned move, and when the user asks.
- **Read (cold):** page cache → L1 → peer host in the DC → L2 → object storage. Every hop is verified by hash.
- **Fork:** create branch B at checkpoint C, metadata only. A machine attaches to B: its volumes are forked at C's commits (metadata only, today's `forkVolume`). It boots from disk, or restores C's memory image if one exists and the CPU profile matches.
- **Merge:** see §7.5.

### 7.4 Consistency guarantees per layer

| Layer | Guarantee | Notes |
|---|---|---|
| Inside one machine | Full POSIX: ext4 on a block device, a single kernel | Local speed, `flock`, `rename`, `mmap`, inotify, all native |
| A volume branch | Linear history; each commit a crash-consistent image of that device; single fenced writer (generation CAS) | As today |
| A checkpoint | All volumes cut at the same instant (crash-consistent cut), or after a freeze (app-consistent) | New: the multi-device cut |
| A fsync | Per volume durability class: `scratch` (never saved), `async` (acked fsync survives a vold crash; host loss loses up to the RPO), `peer` (acked fsync survives host loss) | `peer` exists in vold; needs replay (S2) and a control-plane knob |
| Immutable shared layers (setup image, dependency layers, team caches) | Snapshot isolation by version: a machine mounts version V read-only; a new version is a new publish | Like Snowflake files or Docker layers |
| Home (multi-writer) | Per-file convergence in seconds; last writer wins per file, with keyed merges for known files (for example `~/.claude.json`) | As today; with node share on, POSIX on one host |
| Git repositories across machines | Git's own semantics: each machine has its own worktree and branch; integration is `git` commit, push and merge | No shared index or refs; merges are git's three-way merge |

### 7.5 Fork and merge as a product primitive

**Fork** exists. What changes:
- it forks a *checkpoint* (all volumes at one instant) instead of each volume separately;
- it can carry memory (§7.7);
- `ptxp fork`, `ptxp scale N` and the API all return branch ids that can be merged later.

**Merge** is new as a product. It is per class, because §2.3 shows that merge only works on units with structure and a common ancestor:

| Class | Merge rule | Conflicts |
|---|---|---|
| Git repositories in `/work` | The fork's commits on its branch are pushed to the shared repository (the parent's `.git` or the remote). Integration is git: fast-forward, three-way merge or rebase, by the user's choice. Uncommitted changes in the fork are captured as a commit on a `fork/<id>` branch first (the safety net in `ptxp/CONTEXT.md` already captures destructive changes) | Git's conflict markers, reported per file |
| Other files in `/work` and `/home` | Three-way file merge against the common-ancestor checkpoint's `index.bin`. Changed on one side only: take it. Directories: union. Both changed: text files get `git merge-file`; known structured files get a keyed merge (JSON, TOML, `.env`); other files get "keep both" (`name.fork-<id>`) and a conflict entry | A conflict list in the merge result; nothing silently overwritten |
| Root volume (OS, installed tools) | **Not merged by default.** Offer "adopt": the fork's root becomes the base for new machines (today's `ptxp save`) | Reported as "root differs; adopt or discard" |
| Scratch, caches, build output | Never merged. Content-addressed caches are merged by union (publish new layer entries) | None |
| Memory and processes | **Never merged.** A merge always lands on disk; processes in the target keep running and see the files appear (with node share, same-host inotify) or after a pull | — |

This makes "scale by fork → merge" concrete: `ptxp scale 8` forks 8 machines at one checkpoint. Each works on its own branch at local-disk speed with no coordination. Results come back as merges: git branches for code, file merges for the rest, union for caches. This is the pattern `ptxp-v2.md` §12 calls "workers from the Desktop as it is now … return results as data … never by syncing a live disk back," with the merge step made a primitive instead of left to each agent.

### 7.6 Bounded RPO under write storms

The freeze storm (#2615) and the fd wedge (#2493) show the save path must be (a) independent of the guest and (b) bounded by bytes, not by luck.

1. **Cadence commits are crash-consistent cuts by default.** No `syncfs`, no `FIFREEZE`, no guest round trip. The cut is O(1) at the block layer. ext4's journal makes the image recoverable, and the guest's own fsyncs are what applications rely on for ordering. #2615 already falls back to this after repeated timeouts; make it the first choice and reserve freezes for explicit, app-consistent checkpoints.
2. **The RPO is a function of dirty bytes and upload bandwidth:** `RPO ≈ cadence + dirty_bytes / upload_bw`. At 1 GB/s of upload per host, a 2 GB burst adds about 2 s; at 100 MB/s, 20 s. Make it bounded:
   - **Continuous commits during a storm:** a new cut every cadence interval, even if the previous upload is still running. Uploads pipeline; epochs stack; each commit lands in order.
   - **Proportional backpressure, not a cliff:** when `unsaved_age` exceeds the class target (say 60 s for `work`), slow writes in proportion to the excess, starting gently. Today's 900 s / 4 GiB cliff only slows growth long after the promise is broken.
   - **Upload bandwidth is reserved per host,** shared fairly by volume, so one storming VM cannot starve every other volume's commits.
   - **Bytes that should not be saved are not saved:** `node_modules`, package stores and build output on `scratch` (routing in `ptxp-v2.md` §2). The incident's install wrote 1.5 GB that did not need saving at all.
3. **fsync-durable volumes use `peer`:** an fsync returns after the blocks are on the L2 journal in another failure domain (about +0.5–1 ms in one DC, `ptxp-v2.md`). Their RPO for acked writes is zero.
4. **Make the RPO observable and enforced:** expose `unsaved_age_s` for every mount, not only root (§5.3 shows it works), alert at the class target, and turn on `flags.vol_rpo_enabled` everywhere.

### 7.7 Process and memory snapshots

- **Memory images become versioned objects.** CAS-chunked, deduplicated against the parent image, referenced by checkpoints, and stored in object storage. Then a host loss after a stop does not lose memory, and a fork can carry processes.
- **Restore is lazy:** userfaultfd on demand, plus prefetch of the working set recorded at the last run (REAP/FaaSnap), from L1, peers or L2.
- **A fork with memory gets a new identity on resume:**
  - VMGenID changes (already, by CH); new MAC and IP; new hostname suffix; `systemd-machine-id` regenerated.
  - The clock is stepped. Open TCP connections are reset.
  - An in-guest hook tells agents "you are a fork" (invm-agent already has a capability channel).
  - Secrets and tokens leased per machine are re-leased (`secretsEpoch` exists).

  This is the list Firecracker's docs warn about. It needs an explicit owner.
- **CPU portability:** a checkpoint records the CPU profile its memory image was taken under. Restore is allowed on hosts that satisfy the profile; otherwise the machine cold-boots from the same checkpoint's disks (§6.2).
- **Prerequisite:** the CH v52 re-snapshot and virtio-blk flush bugs that make every snapshot disk-only today, and root-volume stops never keeping memory. Until those are fixed, forks are disk-only checkpoints with a cold boot, which is still correct.

### 7.8 Where the shared layer ends

Shared data falls into four groups.

**Shared, immutable, versioned.** This is where scale is free:
- the setup image;
- dependency layers keyed by lockfile hash (`shared-fs-10k.md`);
- team package and build caches (content-addressed: writing a new entry is publishing, never overwriting);
- datasets and model weights;
- the git object store of a repository (objects are immutable; packs are union).

These scale to any number of machines, because every reader reads the same immutable chunks through L1, peers and L2.

**Shared, multi-writer, with a merge rule.** These are narrow, with explicit semantics:
- the home volume: per-file last writer wins, plus keyed merges;
- git refs and the index: owned by one machine at a time, through git's own lock files and push;
- append-only logs: session logs as ordered appends.

**Shared live POSIX on one host.** Node share (nodefs) gives real POSIX with `flock` among the machines on one host. It is useful for "6 sessions of one user" (`shared-fs-10k.md` targets).

**Not shared live.** Everything with read-modify-write by multiple machines across hosts:
- a worktree being edited;
- `node_modules` being installed;
- a SQLite or Postgres data directory;
- a Docker data root;
- build output.

These are **single-writer branches**, integrated by merge.

So the shared layer ends exactly where the data stops being either immutable or mergeable by a known rule.

**How this relates to `shared-fs-10k.md`.** That design makes `/work` itself a log-ordered multi-writer filesystem across hosts. It rejected "territories" (exclusive worktrees plus snapshots) because other machines would see 60 s snapshots, which fails "10k agents on the same files." This design takes the opposite default for the *first* milestones:
- worktrees are single-writer branches, and integration is merge;
- live cross-host sharing is reserved for the classes above.

The reasons:
- §3 shows that live multi-writer POSIX at local speed is the one part nobody has solved;
- the measurements in §5 show that the single-writer path already performs at local-disk speed;
- fork-and-merge is useful at any scale, from 2 machines to 10,000.

If the "10k agents editing the same files live" workload proves real, `shared-fs-10k.md`'s cells and sequencer remain the path for it, on top of the same timeline.

### 7.9 Metadata scaling

The metadata plane is the true system of record; it is what failed on 2026-10-28.

**Load model** (*derived*):
- each machine commits 3 volumes about every 10 s while dirty;
- a typical machine is dirty perhaps 20% of the time;
- that is about 0.06 commits/s per machine, so **600 commits/s for 10,000 machines**;
- checkpoints add one row CAS per checkpoint;
- fork storms (`scale 100`) add 100 × (volumes + 1) metadata copies in a burst.

**Plan:**
1. **Shard by org from the start.** Every table above carries `org_id`. Heads move under per-row CAS, never a table lock. Postgres handles thousands of single-row CAS updates per second per node.
2. **Group commits per host.** One host-to-control-plane round trip carries the commits of every mount on the host (`shared-fs-10k.md` grafts "per-host batched commits"). This turns O(mounts) requests into O(hosts).
3. **Keep the chunk catalog off the commit path.** The commit is accepted when blocks and `image.json` are durable. Dedup accounting and the file index are asynchronous (`ptxp-v2.md`: "never blocked by the index").
4. **Make immutable metadata live in object storage, not Postgres.** Image maps, file indexes, checkpoint bodies and memory-image manifests are content-addressed objects. Postgres holds only heads, generations and small rows. S3 conditional writes (`If-Match`) can serve as a second CAS for low-rate heads if Postgres ever has to be bypassed.
5. **Move to a distributed transactional KV only when one sharded Postgres no longer holds the head rate.** FoundationDB is what Snowflake and 3FS use. `shared-fs-10k.md` estimates this as 70–90 engineer-weeks, so do not start there.

### 7.10 Failure model

| Failure | What is lost | What happens |
|---|---|---|
| Guest kernel panic or hang | Nothing committed; RAM | `ptxp restart` saves crash-consistently from the host and reboots (exists) |
| vold crash | Nothing (overlays and page cache survive; USER_RECOVERY reattaches) | Exists, hardened by #2650 |
| Host loss | RAM; for `async` volumes, writes since the last landed commit (bounded by §7.6); for `peer`, nothing acked | Machines cold-boot from their last checkpoint elsewhere; the generation is bumped so the dead host is fenced |
| Zombie host returns | Its unsaved writes, by design | Fenced (`mount_fenced`), alerted, retired (#1641). Must stay loud: this is data loss the user did not see |
| L2 node loss | Nothing (object storage is authoritative; `peer` journal replicated twice) | Reads fall through to object storage |
| Object storage regional outage | Nothing committed | Running machines keep running from L1/L2; commits queue; backpressure past the class target; no new cold starts |
| Control plane or Postgres outage | Nothing | Running machines run; commits queue on hosts; heads move when it returns. Needs: hosts tolerate it without freezing or wedging (backpressure, never EIO) |
| Network partition between host and control plane | Writes on the minority side after a re-point | Generation CAS ensures one writer wins; the other is fenced |
| Bad hardware: bit flips, bad SSD | Detected by hash on read | Read falls through; host quarantined (§6.3); non-ECC corruption before hashing is the residual risk |

### 7.11 Costs

- **Storage.** Volumes bill $0.0599 per GiB-month of compressed unique data (`docs/billing.md`). Forks cost only their divergence. Checkpoints cost the commits they reference, which exist anyway. Memory images cost their unique chunks: a forked or re-snapshotted image shares most pages with its parent, as CodeSandbox reports more than 90% reuse.
- **Requests.** Batching dirty blocks into 1 MiB blocks (format 1) or packs (format 2) keeps PUTs per commit small. WarpStream's lesson: never one object per small write.
- **Network.** Cold machines pull their working set once per host. L2 and peer fetch keep that in the DC.
- **Compute.** Any class (§6.5). The `peer` flush costs one extra in-DC round trip per fsync for the volumes that ask for it.
- **Engineering.** The phases below, reusing what exists: vold, forkVolume, fencing, the L2 spec, node share, the flush levels.

### 7.12 What "attach unlimited compute" means in practice

It means:

- Any number of machines can be **forked from one checkpoint** in seconds. Each is a full Linux machine with local-disk-speed storage, on any host class, anywhere the region's object storage and caches reach.
- They all **read** the same immutable base and shared layers through caches. Adding the 100th machine costs metadata and its own divergence, not a copy.
- They **write** their own branches, at local speed, with no coordination, and integrate by merge.
- They share live only what has a merge rule (home, caches, git objects), or POSIX among the machines on one host (node share).
- A single machine is still bounded by one host. A machine never spans hosts (`ptxp/CONTEXT.md`, roadmap item 5).

It does not mean:

- one process using the CPUs of many hosts;
- many machines editing the same file live at local speed;
- merging two machines' running memory.

**The practical limits** are:
- cold-start time (instant cold resume);
- per-host cache warmth;
- object-storage request rates;
- the metadata head rate (§7.9);
- the money the user is willing to spend.

## 8. Roadmap

Each milestone is useful on its own and is judged by a measurement, not by merged code. Estimates are rough; they reuse built pieces.

| # | Milestone | What ships | Done when | Depends on |
|---|---|---|---|---|
| **M0** | **Bounded RPO** (2–3 wk) | Crash-consistent cut as the default for cadence commits (freeze only for explicit/app-consistent); proportional backpressure from the class target; `unsaved_age_s` for every mount, alert at target; `flags.vol_rpo_enabled` on; scratch routing for package stores and build output on PTXP | The §5.3 storm benchmark (two parallel 1.3 GB checkouts) keeps p99 unsaved age ≤ 60 s and never freezes the guest; the fd-wedge drill (#2496) shows commits continuing with the guest channel dead | #2615 (done), #2493 (done) |
| **M1** | **One timeline: checkpoints** (3–4 wk) | `computers`, `branches`, `checkpoints` tables; vold's multi-device cut (every writable mount of one VM at one instant); `ptxp save`, `fork`, `scale` and `restore` work on checkpoints; a timeline view (list, diff, restore a checkpoint) | A fork's volumes are provably from one instant (a test writes a counter to `/`, `/work` and `/home` in one loop and checks the fork sees one value of it); restore of a checkpoint brings back all volumes together | M0 |
| **M2** | **Merge as a primitive** (4–6 wk) | `ptxp merge <fork>` and `POST /v1/branches/:id/merge`: git classes via push and git merge; other files via three-way merge on `index.bin` with union, `git merge-file`, keyed JSON merge, keep-both; a conflict report | 8 forks from one checkpoint each edit disjoint and overlapping files; merge-back loses nothing and reports every both-sides change | M1 |
| **M3** | **fsync-durable class** (3–4 wk) | `peer` flush level selectable per volume by the control plane; manifest replay on host loss (S2) | A kill-the-host drill loses zero acked fsyncs on `peer` volumes; fsync p50 overhead ≤ 1 ms in-DC | L2 cell (spec exists) |
| **M4** | **Memory in the timeline** (6–10 wk) | Memory images as CAS objects in object storage; checkpoints with memory; fork-with-processes; identity re-seed on resume (§7.7); CPU profiles | A fork of a running dev server answers on its new IP within the target (aim ≤ 3 s, CodeSandbox-class) with no duplicated machine-id, MAC or tokens | CH snapshot fixes (blocker today) |
| **M5** | **Any compute** (4–6 wk, parallel to M2–M4) | Host classes and SLOs in placement; automatic qualification pipeline (§6.3); per-host scoped credentials; client-side chunk encryption; peer chunk fetch; first RAM-rich class on non-standard hardware | One auction or Eco host qualifies, serves internal CI for a month, is killed by the chaos drill weekly, and loses nothing | M0, M3 for customer data |
| **M6** | **Shared live where it pays** (later) | Node share on for home and same-host `/work`; `shared-fs-10k.md` F-phases only if a workload needs live cross-host multi-writer | Decided by the workspace benchmark, not by default | M1–M2 |

### Prototype first

1. **The multi-device crash-consistent cut in vold** (M0/M1 core, about a week). Hold dispatch on every ublk device of one VM, switch epochs, release. Measure: pause duration under the storm workload, and fsck plus `git fsck` of 100 cuts taken mid-storm. This one prototype answers the two riskiest questions: can cadence saves be guest-independent, and is a whole-machine cut consistent enough to branch from.
2. **Merge on `index.bin`** (M2 core, about a week), offline against two real forked volumes, to see how often non-git files conflict in practice (`~/.claude.json`, shell history, editor state).
3. **Qualification on one real cheap server** (M5, a few days), to replace the purchase rule with data.

### Risks

| Risk | Why | Mitigation |
|---|---|---|
| Crash-consistent cuts expose app bugs | Apps that skip fsync lose recent writes on restore from a cut, exactly as on power loss | It is the same guarantee as a laptop losing power; offer app-consistent checkpoints for `save`, planned moves and on request; keep the freeze path with #2615's bounds |
| Metadata plane is the new single point of failure | Every checkpoint, fork and merge goes through it (the 2026-10-28 stall) | Org sharding, per-host batching, immutable metadata in object storage, hosts that keep running and backpressure (never EIO) while it is down |
| Merge semantics surprise users | "Keep both" files and conflict lists are unfamiliar outside git | Merge is explicit, previews a diff and reports; git stays git; nothing auto-merges silently into a running machine |
| Memory fork leaks identity or secrets | Duplicated randomness, tokens, keys (Firecracker's warning) | Re-seed and re-lease checklist with tests; fork-with-memory off by default for customer orgs until M4 passes |
| CH snapshot bugs block M4 | Every snapshot is disk-only today because of them | M1–M3 and M5 do not need memory; cold boot from a checkpoint is correct, only slower |
| Cheap hardware cheap in hidden ways | Flaky NICs, slow SATA, no ECC, provider support | Qualification gates, classes and prices, trust tiers, continuous re-qualification and automatic quarantine; under I1–I4 a bad host costs only capacity |
| Write storms still outrun uploads | A 4 vCPU guest can dirty GB/s; object storage takes less | Scratch routing removes most of the bytes; proportional backpressure bounds the rest; the RPO target is a class property users choose |

## Appendix: the benchmark harness

The harness ran from a scratch directory and is reproduced here so the numbers can be re-measured. It is three pieces:

1. **A box helper.** It creates `e2e-fsbench-<hex>` with `ptxp up <name> --fresh --cpu 4 --ram 8g` under a temporary `HOME`, with `PT_HOME_VOLUME=home-e2e-fsbench-<hex>`, `PTXP_WORK_SHARE=0` and `PT_LINK=0`. It runs scripts with `POST /v1/sandboxes/:id/exec`, then cleans up with `ptxp rm <name> --yes` plus `DELETE /v1/volumes/<home>`. The key is read in-process from `~/.config/platinum/credentials` and passed only through the environment and the `Authorization` header, never argv or output (the pattern of `verify/experience/hang/run.py`). Long runs are started detached (`setsid nohup … & disown`, then a short wait), because an exec's children are cleaned up when it returns.
2. **`bench.sh <label> <dir> full|light`.** It drops caches, then runs, in order:
   - the micro tests;
   - `npm install --prefer-offline` from a cache warmed once in `/var/tmp`;
   - `pnpm install --offline` from a store warmed on the same filesystem;
   - `git clone -q --no-hardlinks` from a local bare depth-1 Linux clone;
   - cold and warm `git status --porcelain`;
   - `rm -rf drivers/gpu && git checkout -- drivers/gpu`;
   - `CARGO_TARGET_DIR=<dir>/rgt cargo build --offline -j4` of ripgrep 14.1.1.

   Each step is timed with `date +%s.%N`, and each result is one JSON line.
3. **`smallfile.py <dir> meta|fsync`.**
   - `meta`: 20,000 × 4 KiB files in 200 directories (create, `sync`, cold `stat`, warm `stat`, unlink).
   - `fsync`: 1,000 × 4 KiB write+fsync on one file (p50, p99), 500 atomic saves (write, fsync, rename, fsync dir), and 1,000 SQLite commits in WAL mode with `synchronous=full`.

   Run as `python3 smallfile.py <dir> meta` (or `fsync`). The storm adds `probe.py` (a 4 KiB write+fsync every 50 ms, reporting p50, p99, max and stalls) and an outside poller of `GET /v1/sandboxes/:id` for `root_disk.unsaved_bytes` and `unsaved_age_s`.

The `package.json` used:
- `next@15.5.4`, `react@19.1.1`, `react-dom@19.1.1`, `typescript@5.9.3`, `eslint@9.37.0`;
- `@types/node@22.18.8`, `@types/react@19.2.0`;
- `tailwindcss@4.1.14`, `vitest@3.2.4`, `prettier@3.6.2`.

It installs 12,324 files.

The JuiceFS setup inside the box:

```bash
juicefs format --storage file --bucket /var/tmp/jfsbucket/ redis://127.0.0.1:6379/1 jfsbench
juicefs mount -d redis://127.0.0.1:6379/1 /mnt/jfs --cache-dir /var/tmp/jfscache
```

Redis ran locally with `appendfsync everysec`.

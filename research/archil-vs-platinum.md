# Archil vs Platinum storage

Status: research, 2026-11-04. Read against `origin/main` at `7a95ed7d6` (#2674). Platinum facts come from the code and docs on `main`, from `research/stateful-scalable-compute.md` (PR #2659, called "#2659" below), from `docs/internal/north-star.md` (PR #2660), and from the M0 branch (PR #2670, `docs/internal/vol-rpo.md`). Archil facts come only from Archil's own public material and are cited inline. Anything not stated by a source is marked *inferred*.

## Executive summary

Archil (YC F24, $18M raised, founded by an ex-Amazon EFS engineer) turns a bucket into a POSIX disk that any Linux machine can mount. The client is a Rust FUSE filesystem, which is a filesystem implemented in user space. Behind it sits a shared, multi-AZ SSD tier that Archil runs. An `fsync` is durable once the SSD tier has it, and files are copied to S3, GCS or R2 about 15 s after their last write. Writers share a disk through path-level *delegations*, which are exclusive leases on a subtree, plus a "conditional" mode for everyone else. Disks have constant-time checkpoints (13 ms) and copy-on-write branches (33 ms), but no merge. On small files it is about 1.2–1.3x slower than local EBS by its own numbers. That is far better than the 3–40x we measured for JuiceFS, but still slower than Platinum's volumes, which matched or beat local NVMe. Archil is ahead of us on three things: **portability** (mount from E2B, Modal, Daytona, Kubernetes or a Mac), **live multi-writer sharing** across machines, and **acknowledged-fsync durability** (zero loss on host failure, where we lose up to 60 s after M0). We are ahead on **hot-path speed**, on **automatic history** (a commit every 5–10 s, with restore and fork at any commit), on **price for hot data** ($0.06 against $0.20 + $0.025 per GiB-month), on **whole-machine semantics**, and on owning the metal. Archil now also sells Firecracker sandboxes, so it is a competitor as much as a possible supplier. It cannot be our shared layer as a hosted service, because it runs only in AWS and GCP and every metadata round trip from Scaleway would cross clouds. What we should take is its **design**: subtree delegations as the way to share one volume between writers, an fsync that is durable on a quorum (move M3 up to sit right after M0), per-checkpoint latency as a published number, a native-format export of a volume to a bucket, and an "active vs archive" storage price.

No benchmark of Archil was run. Every way in, the Free plan included, requires creating an account, and the brief forbids that. All Archil numbers below are Archil's own published figures, labelled as such.

**Terms used throughout.**
- **POSIX:** the standard Unix file API (`open`, `rename`, `fsync`, locks).
- **FUSE:** a Linux interface that lets a user-space program serve a filesystem. Each operation the kernel cannot answer from cache crosses into that program.
- **Block device:** a disk that exposes numbered blocks, with no files. The filesystem (ext4 here) runs on top, inside the guest.
- **Close-to-open:** another machine sees a file's contents once the writer has closed it and the reader opens it.
- **RPO** (recovery point objective): how much recent work a failure can lose.
- **Delegation** (Archil's term): an exclusive, recursive write lease on a path. The holder caches and writes as if the disk were local.
- **Checkpoint / branch** (Archil): an immutable snapshot of a disk, and a writable copy-on-write fork from one.
- **Commit** (Platinum): an immutable version of one volume. **Fork** is a new volume from a commit, made by copying metadata only.

## 1. What Archil is

| | Fact | Source |
|---|---|---|
| Company | Formerly Regatta Storage; renamed Archil on 2025-03-31. Now calls itself "the serverless runtime for intelligence": disks plus sandboxes | [introducing-archil](https://archil.com/post/introducing-archil), [home](https://archil.com/) |
| Founder | Hunter Leath, CEO and sole founder per YC. About 8 years on Amazon EFS, then Netflix cloud storage | [YC jobs](https://www.ycombinator.com/companies/archil/jobs), [Launch HN](https://news.ycombinator.com/item?id=42174204) |
| Team | 19 people on the About page (YC still says 11; *inferred* to be stale). Hiring "Distributed Systems Engineer" in SF | [about](https://archil.com/about), [jobs](https://jobs.ashbyhq.com/archil) |
| Funding | $6.7M seed (Felicis, YC), then an $11M Series A (Standard Capital, 2026-04-20); $18M in total. Angels include Erik Bernhardsson (Modal), Richard Artoul and Ryan Worl (WarpStream) | [seed](https://archil.com/post/archil-file-system-to-data-company), [Series A](https://archil.com/post/series-a), [about](https://archil.com/about) |
| Customers | "Clay, Gamma, Gumloop, Depot, and microAGI"; claims "&gt;4 million disks mounted per week" | [about](https://archil.com/about) |
| Use cases | AI agents and sandboxes first; then CI/CD, ML training data, analytics, RL environments | [home](https://archil.com/), [llms.txt](https://docs.archil.com/llms.txt) |

The direction of travel matters. Archil launched (Oct 2024) as "S3 as an infinite local file system" over NFSv3 ([YC launch](https://www.ycombinator.com/launches/M8T-archil-transform-s3-into-an-infinite-local-file-system), [changelog](https://docs.archil.com/reference/changelog)). It now sells Firecracker sandboxes with pause, resume and fork, a serverless `exec` against a disk, and a SQLite package ([sandboxes](https://docs.archil.com/compute/sandboxes/introduction), [serverless exec](https://docs.archil.com/compute/serverless-execution)). Its homepage pitch, "your agent's workspace survives the VM", is Platinum's pitch. We already treat its 704-sandbox swarm demo as a benchmark: `verify/good-volumes/e2e/swarm/city.ts` recreates it on node share.

## 2. How Archil works

### 2.1 Architecture

Archil has three parts: a client on each machine, a server-side "Archil storage system" that is a shared, durable SSD cache, and a bucket behind it. The bucket is Archil-managed by default, or the customer's own ("BYOB") ([architecture](https://docs.archil.com/details/architecture)).

```text
 any Linux machine / Mac                      Archil region (AWS or GCP)                   bucket
 ┌──────────────────────────┐   TLS, own     ┌───────────────────────────────────┐       ┌────────────────────┐
 │ app → kernel VFS → FUSE  │   protocol     │ mount endpoint (:8100)            │       │ S3 / GCS / R2 /    │
 │ archil client (Rust)     │◀─────────────▶ │ file servers (:32050), many in    │──────▶│ S3-compatible /    │
 │  RAM cache ≤ 2 GiB       │  parallel to   │   parallel; multi-AZ SSD tier;    │ 15 s  │ Azure (BYOC)       │
 │  write buffer ~1 s       │  many servers  │   POSIX metadata; delegations     │ idle  │ native or flat-    │
 └──────────────────────────┘                └───────────────────────────────────┘       │ block format       │
                                                                                         └────────────────────┘
```

- **Client.** On Linux it is FUSE. It needs `/dev/fuse` and root, and "does not use NFS or SMB" ([Linux](https://docs.archil.com/mounting/linux)). On macOS it is an FSKit extension in a menu-bar app, macOS 26+ on Apple Silicon only ([macOS](https://docs.archil.com/mounting/macos)). A kernel-mode client is promised: "soon to be kernel-mode" ([last WAL on S3](https://archil.com/post/building-the-last-wal-on-s3), Aug 2026). The 2024 launch ran over NFSv3, and the founder then said they meant to "place [it] in the Linux kernel" ([Launch HN](https://news.ycombinator.com/item?id=42174204)).
- **Wire.** Outbound only: TCP 8100 to a regional mount endpoint, TCP 32050 to file servers, both over TLS ([Linux](https://docs.archil.com/mounting/linux)). A client talks to several servers at once ("Lustre-like"), which avoids the roughly 3 GiB/s single-IP ceiling of NFS ([comparison](https://docs.archil.com/details/comparison)).
- **Implementation (*inferred*).** The published `@archildata/native` npm addon "speaks the Archil filesystem protocol directly (no mount, no FUSE, no kernel)" ([npm](https://www.npmjs.com/package/@archildata/native)). Source paths embedded in its binary show a Rust client with modules named `delegation`, `leaderless`, `background_uploads`, `cache/coherency`, `tx/manager` and `server_rpc/handler`, the last of which means the server can call the client (for revocations, *inferred*).
- **Metadata.** POSIX metadata (mode, owner, xattrs) lives inside Archil, not in the bucket ([data sources](https://docs.archil.com/concepts/data-sources)). In 2024 the founder said metadata sits in the durable cache tier ([Launch HN](https://news.ycombinator.com/item?id=42174204)). The metadata store's design (database, sharding) is not published.
- **Caching.**
  - Server tier: a multi-AZ SSD layer, "sub-millisecond", shared by all clients. Data stays "active" until an hour after its last access ([caching](https://docs.archil.com/details/caching), [metering](https://docs.archil.com/concepts/metering)).
  - Client tier: RAM only, by default min(25% of RAM, 2 GiB), with 4 MiB read-ahead. There is no local-disk cache ([caching](https://docs.archil.com/details/caching), [CLI](https://docs.archil.com/reference/archil-cli)).
  - A miss in the SSD tier goes to the bucket at about 10–30 ms ([caching](https://docs.archil.com/details/caching)).

### 2.2 Writes: write-back, and when bytes reach the bucket

Archil's write path has three steps, from [consistency](https://docs.archil.com/details/consistency):

1. **Client buffer.** Writes collect in client memory and are sent to the SSD tier in the background, about once per second.
2. **Durable in the SSD tier.** A write is durable once `fsync`/`fdatasync`, `archil sync`, `archil checkin` or `archil unmount` has returned for it. On a conditional mount, a `close` also counts. A plain `umount` does not flush; the docs say to always use `archil unmount` ([CLI](https://docs.archil.com/reference/archil-cli)).
3. **In the bucket.** A file is copied once it has gone **15 s without a write**. A file that keeps changing is copied no later than **10 minutes** after its first write that is not yet in the bucket. Several writes become one `PutObject` ([data sources](https://docs.archil.com/concepts/data-sources)). The copy cannot be forced or watched.

If the bucket cannot be reached, writes buffer in a fixed-size SSD area, and the disk stops accepting writes when that fills ([data sources](https://docs.archil.com/concepts/data-sources)).

So Archil's source of truth for recent data is **its SSD tier, not object storage**. Object storage is truth only for data that has been idle for 15 s. That is the Neon pattern, a small durable quorum in front of a big cheap store (#2659 §2.1), and it is the opposite of the north star's "object storage is the only truth" for the bytes written in the last minutes.

### 2.3 Bucket format and lock-in

- **Native format** (BYOB on the Developer and Team plans): one ordinary object per file, at its path, readable by any S3 tool. A symlink is a text object holding its target, and a hard link is a full copy ([data ownership](https://docs.archil.com/reference/data-ownership), [data sources](https://docs.archil.com/concepts/data-sources)).
- **Flat-block format**: internal and not readable directly. Archil-managed disks use it, and checkpoints and branches need it. Flat-block on a customer's own bucket is Enterprise only ([branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints), [data ownership](https://docs.archil.com/reference/data-ownership)).
- **Bucket-side changes**: objects written straight to the bucket appear after a re-list. A directory listing older than 5 minutes is re-listed in the background when it is read ([consistency](https://docs.archil.com/details/consistency)). Writing one file both through the bucket and through the filesystem "may result in undefined behavior including data loss or corruption" ([data sources](https://docs.archil.com/concepts/data-sources)).
- **A directory rename** in native format becomes a copy of every object, and its partial results show while it runs ([data sources](https://docs.archil.com/concepts/data-sources), [Launch HN](https://news.ycombinator.com/item?id=42174204)). Paths are limited to 1,024 bytes of UTF-8 ([support](https://docs.archil.com/details/support)).

The trade-off: the format with no lock-in has no versioning, and the format with versioning is proprietary.

### 2.4 Consistency, multi-writer and locks

**Consistency** ([consistency](https://docs.archil.com/details/consistency)):
- The disk, and its S3 API, are strongly read-after-write consistent at the server. Renames are atomic.
- `open` re-validates against the server, so clients get close-to-open behaviour (client v0.8.29+).
- Clients cache attributes for up to 30 s and directory listings for up to 5 minutes. Archil's own Mountpoint comparison shows a second client takes **30 s** to notice a new file under the defaults ([vs Mountpoint](https://archil.com/compare/mountpoint-for-amazon-s3)). `archil set-cache-expiry` and `archil invalidate-cache` change this.

**Three mount modes** ([sharing disks](https://docs.archil.com/concepts/sharing-disks)):

| Mode | Who can write | Speed |
|---|---|---|
| Exclusive (default) | One writer for the whole disk; others mount read-only | Local-like |
| `--shared` | Only a client holding a **delegation** on the path. `archil checkout <path>` takes one; in shared mode, creating a file or opening one for writing takes one automatically | Local-like under a delegation |
| `--conditional` | Anyone, outside paths that someone else has checked out. Last writer wins | Every create, rename and delete waits for a round trip to the server; under a checkout they run at local speed |

- Archil says conditional is meant to become the default, and that "in the fullness of time, Archil will dynamically assign and manage delegations"; "today, users must manually manage these delegations" ([sharing disks](https://docs.archil.com/concepts/sharing-disks)).
- Up to **5,000 clients per disk** ([limits](https://docs.archil.com/reference/limits)).
- A crashed client keeps its delegations until someone revokes them. `--force` revokes them and discards the holder's unsent writes, whose later fsyncs return `EIO` ([consistency](https://docs.archil.com/details/consistency)). There is no lease timeout in the docs.

**Locks.** `flock` and `fcntl` work within one client and are **not shared between clients** ([support](https://docs.archil.com/details/support)). OFD locks came in client v0.10.0, also kernel-local ([release notes](https://docs.archil.com/reference/client-release-notes)).

**POSIX coverage** ([support](https://docs.archil.com/details/support)):
- Supported: random writes, appends, symlinks, hard links, atomic file and directory renames, unlink-while-open, modes and owners, and xattrs (behind `--enable-xattrs`, off by default since v0.4.0).
- Not supported: POSIX ACLs and `renameat2` flags (they return `EINVAL`), so an Archil disk cannot be an overlayfs upper directory, and Docker's overlay2 cannot sit on it. mmap is not documented.
- Tested with a fork of xfstests driven by Antithesis ([xfstests-dev](https://github.com/archil-data/xfstests-dev)).

This is the same design that #2659 found in every fast shared filesystem: the CephFS "loner" capability and Weka's adaptive caching. **One owner of a path caches like a local disk; real sharing pays a round trip per metadata operation.** Archil has not beaten that physics. It has made the owner unit a path instead of a whole file or disk, and productised it.

### 2.5 Durability and RPO

- **An acknowledged write is durable once `fsync` returns.** At that point it is "committed redundantly across multiple Availability Zones". The design target is **99.999% durability** before the data reaches the bucket, and 99.99% availability ([architecture](https://docs.archil.com/details/architecture)).
- **Losing a server or an AZ:** "no data lost, no action required" ([architecture](https://docs.archil.com/details/architecture)). The number of copies and the coding scheme are not published. A founder post discusses 3x replication, 11:5 erasure coding and copysets without saying which Archil uses ([how to store data safely](https://archil.com/post/how-to-store-data-safely)). In Nov 2024 the cache replicated within one AZ ([Launch HN](https://news.ycombinator.com/item?id=42174204)), so multi-AZ is newer.
- **What a client crash loses:** the unsent client buffer, meaning about 1 s of writes, or anything not fsynced ([consistency](https://docs.archil.com/details/consistency)). For fsynced data the RPO is **zero**.
- **Configurable quorums** ("acknowledge without doing any writes", "local + cross-AZ") are described as possible ([last WAL on S3](https://archil.com/post/building-the-last-wal-on-s3)), not as shipped.
- **SLA:** only on Enterprise ([security](https://docs.archil.com/details/security)).

### 2.6 Performance (Archil's published numbers, not measured by us)

Latency on a c7gn.2xlarge in us-east-1, measured 2026-10-27; the script is published ([performance](https://docs.archil.com/details/performance), [latency benchmark](https://docs.archil.com/reference/benchmarks/latency)):

| Operation | p50 | p95 |
|---|---|---|
| Mount | 50 ms | 58 ms |
| 4 KiB read, client-cache miss | 0.50 ms | 0.75 ms |
| 4 KiB write, `O_SYNC` (durable, multi-AZ) | 2.0 ms | 8.2 ms |
| Create disk | 9.3 ms | 11 ms |
| Checkpoint | 13 ms | 19 ms |
| Branch | 33 ms | 36 ms |

Small-file workloads, timed until the data is durable, client 0.10.1 ([vs JuiceFS](https://archil.com/compare/juicefs), [vs S3 Files](https://archil.com/compare/amazon-s3-files)):

| Workload | Archil | JuiceFS (writeback) | S3 Files | Local EBS gp3 | Archil ÷ local |
|---|---|---|---|---|---|
| `npm ci`, 18,602 files | 12.4 s | 53.8 s | 71.4 s | 10.7 s | **1.16x** |
| `git clone` Django | 19.8 s | 29.2 s | 107.5 s | 15.5 s | **1.28x** |

Against Amazon EFS, medians of 3, 2026-10-15 ([comparison](https://docs.archil.com/details/comparison)): `git clone` react 9.8 s against 81.5 s, `npm ci` 7.6 s against 86.3 s, `rm -rf node_modules` 1.5 s against 83.3 s, and 10k SQLite `FULL` transactions 23.9 s (2.4 ms each) against 523 s. EFS **won** on sequential write (590 against 194 MB/s) and 4 KiB random write (2,976 against 953 IOPS).

Limits ([limits](https://docs.archil.com/reference/limits)): writes are capped at 1 GB/s per disk (620 MB/s is the most seen in production), reads have no cap (5.9 GB/s seen).

### 2.7 Versioning, snapshots, forks

From [branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints):
- **Checkpoints** are immutable and named. **Branches** are writable copy-on-write forks from a checkpoint. Branches form a tree and can be mounted on different machines at once. Both take constant time, "about 15 ms" and "about 35 ms".
- They became generally available in the AWS regions in Jun 2026 ([changelog](https://docs.archil.com/reference/changelog)), and they need flat-block disks.
- **Limits:** branches and checkpoints cannot yet be deleted one at a time. A branch "is not a security boundary": a credential covers the disk and all its branches. "A sandbox with mounted disks must be stopped before forking."
- **History is manual.** A checkpoint is taken on request. There is no automatic version every few seconds.
- The S3 API can read a file as of a checkpoint with `versionId=<checkpoint>` ([changelog](https://docs.archil.com/reference/changelog)).
- **Merge** is future work ([file system transactions for agents](https://archil.com/post/building-file-system-transactions-for-agents)).

### 2.8 Deployment and clients

- **Regions** ([regions](https://docs.archil.com/reference/regions)):
  - generally available: AWS us-east-1, us-west-2 and eu-west-1, and GCP us-central1;
  - in preview: AWS us-east-2, GCP us-west1 and europe-west4;
  - Azure only through BYOC;
  - sandboxes and exec only in the AWS regions.
- **BYOB:** S3, GCS (HMAC keys), R2, S3-compatible stores (MinIO, Wasabi, B2, Spaces, Tigris), and Azure Blob through Terraform. S3 access is a bucket policy that grants Archil's per-region IAM role ([S3 data source](https://docs.archil.com/data-sources/s3-object-storage)). One data source per disk.
- **Clients:**
  - Linux x86-64 and arm64 (deb, rpm, Alpine), installed with `curl -s https://archil.com/install | sh`, signed with an OpenPGP manifest ([Linux](https://docs.archil.com/mounting/linux), [verify](https://docs.archil.com/reference/verify-linux-downloads));
  - Docker with `--privileged` or `/dev/fuse` plus `CAP_SYS_ADMIN` ([containers](https://docs.archil.com/mounting/containers));
  - a Kubernetes CSI driver supporting RWO and RWX, shipped as a Helm chart ([CSI](https://docs.archil.com/reference/csi-driver));
  - macOS through FSKit;
  - no Windows client.
- **Where mounting works** ([Linux](https://docs.archil.com/mounting/linux)): E2B, Daytona, Vercel Sandbox, Modal VM sandboxes, Cloud Run gen2, Cloudflare Containers, Fly Sprites and Lambda MicroVMs. Lambda functions and Fargate cannot mount and must use exec, the SDKs or the per-disk S3 API ([S3 API](https://docs.archil.com/protocols/s3-api)).
- **BYOC** (Enterprise): runs on any Kubernetes cluster with egress-only access, on AWS, GCP, Azure or bare metal, operated remotely by Archil ([BYOC](https://docs.archil.com/reference/byoc)).

### 2.9 Security and isolation

- **Encryption:** AES-256 at rest with keys Archil manages (no customer-managed keys), and TLS 1.2+ in transit ([security](https://docs.archil.com/details/security)).
- **Credentials:**
  - disk tokens, scoped to one disk, with a TTL or one-time use, stored hashed, and passed through `ARCHIL_MOUNT_TOKEN` so they stay out of `ps`;
  - AWS IAM/STS authentication;
  - per-disk SigV4 keys for the S3 API;
  - account API keys with full access to the account.

  Sources: [authorization](https://docs.archil.com/concepts/authorization), [security](https://docs.archil.com/details/security).
- **Tenancy:** a mount credential grants the whole disk. POSIX permissions are "not an isolation boundary", and Archil recommends one disk per tenant ([authorization](https://docs.archil.com/concepts/authorization)). Customer data is "logically isolated" ([legal/security](https://archil.com/legal/security)).
- **Compliance:** "ongoing SOC 2 Type II audits"; HIPAA BAA and DPA on Enterprise; monthly pentests ([security](https://docs.archil.com/details/security)).
- **A recent advisory:** clients v0.9.3 and older trusted compromised eMudhra CA keys. Clients older than v0.10.0 will be refused from 2026-11-20 ([ARCHIL-SA-2026-001](https://archil.com/security/advisories/2026-10-emudhra)). A FUSE client inside customer machines is a supply-chain surface that Archil has to keep current.

### 2.10 Pricing

From [pricing](https://archil.com/pricing.md) and [billing](https://docs.archil.com/administration/billing):

| Item | Archil |
|---|---|
| Plans | Free ($0, no card: 5 disks of up to 10 GB, no BYOB, no external mounts); Developer ($10/month minimum); Team ($500/month minimum); Enterprise |
| **Active storage** (the SSD tier: data touched or flushed in the last hour, sampled each minute) | **$0.20 per GiB-month** |
| Archive storage (Archil-managed bucket) | $0.025 per GB-month; with BYOB you pay your own cloud |
| Metadata | reads free; each metadata write counts as 32 KiB active until it is synced ([metering](https://docs.archil.com/concepts/metering)) |
| Egress out of Archil, external mounts included | $0.07 per GB; transfer inside Archil is free |
| Requests | none listed |
| Sandboxes | $0.055 per vCPU-hour, $0.020 per GiB-hour |

Archil's own example: a 100 GB managed disk with 5 GiB active costs $2.50 + $1.00 = **$3.50 a month** ([metering](https://docs.archil.com/concepts/metering)).

### 2.11 Reliability record

The public status feed lists 15 incidents from Oct 2025 to Nov 2026 ([history.rss](https://status.archil.com/history.rss)). The largest:
- 2026-10-27, us-east-1: disk latency degraded for **11 h 14 min**.
- 2026-05-14, all regions: 2 h 36 min. A load spike got Archil "throttled by several critical AWS services".
- 2026-02-06, us-east-1: 4 h 45 min.

None mentions data loss. The May incident is the dependency risk of a storage product built on a hyperscaler's control-plane services.

### 2.12 Could we measure it?

No. There is no public demo mount and no anonymous tier. Every path, including the Free plan and the latency script, needs an account and a key ([llms.txt](https://archil.com/llms.txt), [latency benchmark](https://docs.archil.com/reference/benchmarks/latency)). The founder said at launch that they had chosen not to allow trying it without an account ([Launch HN](https://news.ycombinator.com/item?id=42174204)). Following the brief, no account was created. To measure it, someone with authority would create a Free account (no card) and run #2659's harness (appendix there) from an AWS us-east-1 or eu-west-1 VM. The 10 GB free disk is enough for the Linux clone. A cross-cloud run from a Scaleway box would also be worth having, because it answers the partnering question (§4.3) directly.

## 3. Side by side

Platinum's columns describe `main` today, with M0 (#2670, open) shown where it changes the answer.

### 3.1 The abstraction

| | Archil | Platinum |
|---|---|---|
| Unit | A **shared POSIX filesystem** over a bucket, served per file over FUSE | A **block volume per VM**: ext4 in the guest, on a virtio-blk disk served by vold over ublk on the host, as 1 MiB SHA-256 blocks in object storage (`hosts/host-agent/internal/vold`, `internal/volimg/format.go`) |
| Who interprets files | Archil's servers and client | The guest kernel. The host sees only blocks; an `index.bin` file index is built per commit for merges and the files API |
| Inside one machine | FUSE semantics: no cross-client locks, no ACLs, no `renameat2` flags, attribute caching | A real local ext4: every POSIX feature, `flock`, mmap, inotify, overlayfs, Docker |
| Across machines | One live namespace, up to 5,000 clients | Each mount is a private copy-on-write working copy. Commit and pull move changes; concurrent commits merge per file, last writer wins (`docs/volumes.md`) |

The two products start from opposite ends of the same trade-off. Archil starts shared and buys back speed with delegations. Platinum starts local and plans to add sharing with checkpoints and merge (#2659 §7).

### 3.2 Consistency

| | Archil | Platinum |
|---|---|---|
| One machine | Read-after-write | Read-after-write (one kernel) |
| Another machine | Close-to-open on `open`; attributes up to 30 s and listings up to 5 min stale by default | Sees a change after the writer's commit (about 5 s by default) and its own `pull`, never under a running program. Home: per-file convergence in 1–3 s through the drive log |
| Unit of atomicity | A file write; atomic rename | A commit: a crash-consistent image of the whole volume |

### 3.3 Multi-writer

| | Archil | Platinum |
|---|---|---|
| Model | Exclusive, delegation (path lease) or conditional (last writer wins; metadata ops cost a round trip) | Single fenced writer per mount generation (`commits.ts`, `409 mount_fenced`). Merge per file, last writer wins, with `overwritten`/`resurrected`/`skipped` reported |
| Cross-machine locks | None (`flock` is client-local) | None across hosts. Node share gives POSIX with `flock` among guests on one host, but it is flagged off in production (`apps/api/src/vol/nodeShare.ts`) |
| Failure of a writer | Delegations stay until `--force`; the holder's unsent writes are discarded | The generation is bumped when the mount moves; a zombie host's commits are refused and alerted (#1641) |

Archil is ahead here. It ships live cross-host sharing that is fast for whoever owns a subtree. Platinum's cross-host sharing is commit and pull, plus a per-file merge.

### 3.4 Small-file performance

Platinum figures are from #2659 §5.2, measured on prod. Archil figures are Archil's own. The machines, package sets and repositories differ, so only the ratios to each side's own local disk are comparable, and even those only roughly.

| Workload | Archil (published) | Archil ÷ its local EBS | Platinum root (measured) | Platinum ÷ local ext4 (M4 NVMe) | JuiceFS best case ÷ local (measured) |
|---|---|---|---|---|---|
| `npm` install, warm | 12.4 s (`npm ci`, 18.6k files) | 1.16x | 9.6 s (12.3k files) | 0.76x | 1.96x |
| `git clone` | 19.8 s (Django) | 1.28x | 20.2 s (Linux, 97k files) | 0.69x | 5.7x |
| 4 KiB write + fsync p50 | 2.0 ms, durable across AZs | – | 0.51–0.54 ms, **not** host-loss durable | 0.9x | 0.9x |
| SQLite, synchronous `FULL`, per commit | 2.4 ms (10k transactions) | – | 0.55 ms | 0.7x | 2.8x |
| Cold `git status`, Linux | not published | – | 0.70–0.88 s | ≈1x | 12x |
| 20k small files | not published | – | create 0.6 s, cold stat 0.2 s, unlink 0.44 s | 2.8x / – / 4.4x | 109x / – / 107x |

What this says:
1. **Archil is the best shared filesystem with published numbers**, at roughly 1.2–1.3x local. That is much closer than JuiceFS (2–6x on our best case, 1.9–5x on Archil's numbers) and EFS (about 10x). #2659's conclusion that "a FUSE filesystem with a metadata database is 3–40x slower" is true of JuiceFS's design, which uploads and commits metadata at `close`. **It is not a law of FUSE.** Archil gets close to local by holding the data on a nearby SSD tier and letting a delegated client write without a round trip.
2. **Platinum's hot path is still faster.** It matches or beats local disk because the guest's own ext4 does all metadata work in RAM and writes blocks to the host's NVMe. No other process is asked anything.
3. **The fsync comparison flatters us.** Our 0.5 ms fsync is fast because it stops at the host overlay. Archil's 2.0 ms reaches several AZs. M3's `peer` level is estimated at +0.5–1 ms in one DC (`vol-rpo.md`), about 1–1.5 ms, which would be at par or better while still durable. That is the number to prove.
4. To settle the open rows, run #2659's harness on an Archil disk (§2.12).

### 3.5 Durability and RPO

| | Archil | Platinum today (`main`) | Platinum with M0 (#2670) | Platinum with M3 (planned) |
|---|---|---|---|---|
| An acknowledged `fsync` survives losing the machine or host | **Yes**: multi-AZ SSD quorum | No: it is in the host overlay; a commit is only *scheduled* (`vold/flushdur.go`) | No: at most 60 s old when lost | Yes (`peer`: blocks plus a flush manifest on the regional L2 before the ack) |
| Writes never fsynced | Lost if the client dies (about 1 s buffer) | Lost back to the last landed commit | Same, bounded at 60 s | Same as M0 for unsynced writes |
| Bound under a write storm | Writes capped at 1 GB/s per disk; the SSD tier absorbs the burst | 5–10 s when healthy; about 5 min worst case by design, 9 min frozen measured (#2615) | **≤ 60 s under any write rate**, never freezing the guest (proportional backpressure) | Zero for acked fsyncs |
| Where truth lives for recent writes | Archil's SSD cluster, then the bucket 15 s to 10 min later | Host NVMe, then object storage by commit | Object storage within 60 s | L2 journal in-DC, then object storage |
| Losing a cache server | Nothing lost (claimed) | L2 loss: nothing; object storage is authoritative | Same | `peer` journal replicated twice (design) |

Archil is ahead for applications that fsync: git, SQLite, Postgres and package managers all do. M0 gives Platinum an honest, enforced bound. It does not give "fsync means durable", which a storage product sold to developers is expected to mean. Archil reaches the bucket *later* than Platinum's commits do (15 s idle, up to 10 min), but it does not need to, because its SSD tier is itself durable. The north star's "object storage is the only truth" is a stronger and simpler invariant. Archil shows that the market accepts a durable SSD quorum as truth for the last minutes. M3's `peer` level is exactly that quorum.

### 3.6 Versioning, fork and branch

| | Archil | Platinum |
|---|---|---|
| History | Manual checkpoints only | **Automatic**: every commit (about every 5–10 s while dirty) is a version, kept as the newest 50 plus 7 days, thinned to 1 per 10 min after an hour. Tags pin versions (`docs/volumes.md`) |
| Snapshot latency | 13 ms p50 (published) | A commit is a cut in milliseconds plus the upload (not published as a latency figure) |
| Fork | Branch, 33 ms, constant time; needs flat-block disks | `forkVolume`: metadata only, instant whatever the size (`apps/api/src/vol/service.ts`) |
| Restore | Mount a branch from a checkpoint | `restore` adds a new commit equal to an old one; nothing is lost |
| Fork a running sandbox | Their sandbox fork uses the root-disk branch, but "a sandbox with mounted disks must be stopped before forking" | `POST /v1/sandboxes/:id/fork` on a running box: commits, forks every volume, cold-boots the fork; 16.4 s to return, 20 s to first exec (#2659 §5.4). Memory is not carried |
| Whole-machine timeline | No (per disk) | Not yet; M1's multi-device cut and checkpoints |
| Merge | Future work | Per-file last-writer-wins on concurrent commits today; user-facing three-way merge in M2 |
| Branch as a security boundary | No | Each fork is its own volume with its own ACL in the org |

Even. Archil's branch and checkpoint are faster to create and better packaged. Platinum's history is automatic, and its fork works on a running machine with all its volumes. Neither has merge. Archil names it as future work, so M2 is a race.

### 3.7 Elasticity and any-compute portability

| | Archil | Platinum |
|---|---|---|
| Mount from | Any Linux machine with FUSE, Kubernetes (CSI, RWX), macOS 26, partner sandboxes (E2B, Modal, Daytona, Vercel, Cloud Run, Fly…) | Platinum sandboxes only. Outside a sandbox: the files API, `pt vol cp`, KDRIVE |
| Concurrent attachments | 5,000 clients per disk | 64 mounts per sandbox; one writer per mount; any number of forks |
| Compute | Their own Firecracker sandboxes in AWS regions, or anyone's | Platinum's own Cloud Hypervisor microVMs on Scaleway bare metal; hot resize; `ptxp scale N` by fork |
| Region | 4 GA + 3 preview regions across AWS and GCP | EU (default) and US (on grant); fixed at create (`docs/regions.md`) |

Archil is clearly ahead on portability. It is a storage product that any compute can attach to, which is the literal wording of the north star's "any compute, anywhere". Platinum's "any compute" (#2659 §6) means any *server we qualify* running *our* hypervisor. That is a different and narrower claim, and a customer will hear the two the same way.

### 3.8 Cost per GiB-month and egress

| | Archil | Platinum |
|---|---|---|
| Storage | $0.20/GiB-month for active (hot in the last hour) + $0.025/GB-month for everything stored in a managed bucket; with BYOB, your own cloud bill instead of the $0.025 | **$0.0599/GiB-month** for compressed unique data, history and forks counted once (`docs/billing.md`); no separate hot price |
| Egress | $0.07/GB out of Archil, including mounts from outside Archil | $0.04/GiB from a sandbox to the internet; volume traffic is not billed |
| Requests | none listed | none |

Worked examples (list prices; compression on our side ignored):

| Disk | Archil | Platinum |
|---|---|---|
| 100 GB, 5 GB hot (Archil's own example) | $3.50 | $5.99 |
| 100 GB, 50 GB hot (an agent workspace in a busy hour) | $12.50 | $5.99 |
| 100 GB, all of it hot (a build cache or dataset in use) | $22.50 | $5.99 |
| 1 TB dataset, read once a month by a fleet outside Archil | $25 stored + active charges while it is read + $70 egress | Not possible: the volume cannot be mounted outside Platinum |

Archil is cheaper for large, cold disks. Platinum is 2–4x cheaper for data that is in use, which is what an agent's workspace is while it works. Archil's model charges for the expensive tier (SSD) separately from the cheap one (bucket), which matches its costs. Ours charges one rate, which assumes most data is cold. *Inferred:* as volumes get hotter (swarms on one base), our flat rate is the exposed one.

### 3.9 Operational model

| | Archil | Platinum |
|---|---|---|
| Who runs it | Archil, as SaaS in AWS and GCP; BYOC on the customer's Kubernetes, operated remotely by Archil | Platinum, on our own Scaleway bare metal with Scaleway Object Storage (`docs/prod-rollout-scaleway.md`) |
| Dependencies | Hyperscaler services (throttling took all regions down for 2 h 36 min on 2026-05-14) | Our hosts and control plane (Postgres). Fd wedge (#2493), freeze storm (#2615) |
| Client on customer machines | A FUSE client and CA bundle the customer installs and updates (old clients cut off 2026-11-20) | Nothing to install: the guest sees a plain disk |

### 3.10 Lock-in

| | Archil | Platinum |
|---|---|---|
| Can a customer read their data without the vendor? | **Yes**, with native-format BYOB: plain objects in their own bucket. **No**, with flat-block (the only format with checkpoints) | **No**. Volumes are ext4 images over content-addressed blocks in our bucket. Export is through the files API (`vol.files`, `pt vol cp`) or by downloading files |
| Standard interfaces | POSIX, S3 API per disk, CSI, Terraform | Our REST API and SDKs; POSIX only inside our machines |

Archil offers a credible "your data stays in your bucket" story at the price of losing versioning. We offer none yet.

## 4. Conclusions

### 4.1 Where Archil is ahead

1. **Portability.** One disk mounted from any Linux machine, Kubernetes, macOS and a list of rival sandbox platforms, with an S3 API. This is the axis on which Archil differs most from us.
2. **Live multi-writer sharing.** Delegations give local speed to whoever owns a subtree, and conditional mode gives everyone else a correct (round-trip, last-writer-wins) path. Up to 5,000 clients.
3. **Durable fsync.** Zero RPO for acknowledged writes, across AZs, at 2 ms p50. Platinum's best is "at most 60 s" after M0.
4. **Packaging.** Published latency for every operation, with the script. Comparison pages against every alternative, written by someone who built EFS. A clear data-ownership story with BYOB.
5. **Hot/cold pricing** that follows the cost of the tiers.

### 4.2 Where Platinum is ahead

1. **Hot-path speed.** Local-disk class or better on every small-file workload we measured (`npm` 0.76x local, `git clone` 0.69x), against Archil's own 1.16–1.28x. The guest's ext4 never leaves the machine for metadata.
2. **Full POSIX inside the machine.** Locks, mmap, inotify, ACLs, overlayfs and Docker all work, because the guest has a real local filesystem. Archil cannot host overlay2 or share `flock` across clients.
3. **Automatic history.** A version every few seconds with no one asking, restore as a new commit, tags, and fork at any of them. Archil's history is whatever checkpoints someone took.
4. **Fork of a running machine with all its disks.** Archil requires stopping a sandbox that has disks mounted before forking it.
5. **Price for data in use.** $0.06 flat against $0.20 + $0.025 for hot data. Egress $0.04 against $0.07.
6. **The whole computer.** Root, work, home and scratch with per-class rules, and soon one timeline (M1). Archil versions disks, not machines.
7. **Our own metal.** No hyperscaler control-plane dependency, and the any-server economics of #2659 §6.5.

### 4.3 What to adopt, learn from or partner on

**Do not adopt Archil as our shared multi-writer layer as a hosted service.**
- It runs only in AWS and GCP. Our hosts are on Scaleway. A delegated client avoids round trips, but `open` re-validation, conditional-mode metadata, durable fsyncs and cache misses all cross clouds. *Inferred:* Scaleway Paris to AWS eu-west-1 is about 15–20 ms RTT, so a 2 ms fsync becomes about 20 ms, and every conditional create costs that much.
- It bills $0.07/GB to read from outside.
- It sells sandboxes to the same buyers.
- Its FUSE client in our guests reintroduces the "a shared filesystem in the guest" pattern that #1268 removed. The virtio-fs failures that killed it would not apply to FUSE over the network, but the support load would.

**BYOC is the only partner shape that could work.** It is Enterprise, on our Kubernetes and our metal, operated by Archil. That makes their reliability ours and their roadmap our roadmap for the hardest part of the north star. Revisit only if M6 (shared live where it pays) is needed before we can build it, and only after measuring an Archil disk from a Scaleway box (§2.12).

**Learn and adopt these designs:**

1. **Delegations as the sharing primitive for one volume.**
   - **What:** an exclusive, recursive lease on a subtree, held by one machine, which then caches and writes locally. Anyone else's write outside held subtrees goes through a coordinator.
   - **Why it fits:** it is our single-writer generation fence (I2 in #2659 §6.1) made finer, from a whole volume down to a path. It is the cleanest way to get from "one writer per volume" to "many agents on one tree". Each agent checks out the directory it works in at local speed, and the shared parts (`/home`, the git objects) stay coordinated.
   - **Where it goes:** into the M6 design, as an alternative to `shared-fs-10k.md`'s sequencer. Copy Archil's mistakes as lessons too: automatic delegation and a lease timeout, so a crashed holder does not lock a directory until someone runs `--force`.
2. **fsync durable on a quorum, as the default meaning of fsync.**
   - **What:** Archil's 2 ms p50 durable `O_SYNC` write is the market's bar. Our `peer` flush level is the same idea (blocks plus a manifest on the regional L2 before the ack).
   - **Do:** make it a target: durable fsync at ≤ 2 ms p50 in one DC.
   - **Roadmap:** move M3 to right after M0 (§4.4).
3. **Publish latency for every storage operation, with the script.** Commit (the cut), fork, restore, mount, cold-boot-to-first-exec, and fsync at each flush level, in the shape of Archil's latency table. Our numbers are good and nobody outside can see them.
4. **A native-format view of a volume in a customer's bucket.**
   - **What:** a one-way, commit-pinned export (or continuous mirror) of a volume's files as ordinary objects in a customer bucket. Versioning stays in our format; the export answers lock-in and "my data in my bucket". We already have `index.bin` and the files API, so this is a projection, not a new store.
   - **The other direction too:** a read-only mount of a customer's bucket as an immutable shared layer (datasets, model weights). That matches #2659 §7.8's "shared, immutable, versioned".
5. **A per-volume S3 API** with `versionId=<commit>`, so tools outside Platinum (Lambda, a laptop, a CI runner) can read and write a volume. That is a cheap step towards the portability gap. A FUSE or NFS mount of a Platinum volume from outside is a larger step (a single writer at a commit, or read-only), worth scoping later.
6. **Active vs stored pricing.** Consider a price for hot L1/L2 residency separate from object-storage bytes, before swarms on hot shared bases make the flat $0.06 a loss. This is a pricing decision for the founder, not engineering.

**Learn from what Archil gave up:**
- No cross-client locks.
- Directory renames are not atomic in native format.
- The versioned format is proprietary.
- A second client takes 30 s to see a new file under the defaults.
- Their recent-write truth is an SSD cluster, not object storage.

Each is a place where our block-volume-plus-merge design gives a cleaner guarantee, and the comparison should say so.

### 4.4 What it means for the roadmap (M0–M2 in #2659)

- **M0 (bounded RPO, #2670).** Still first, and right. Archil's existence sharpens the gap M0 leaves: "your last 60 s can be lost" is weaker than Archil's "every fsync is durable". Ship M0 as it is, and say plainly in `vol-rpo.md` and the docs that fsync is not durable until M3.
- **M3 (fsync-durable class) moves up to right after M0**, in parallel with M1. It needs the S2 manifest replay and an L2 in each region. Acceptance: zero acked fsyncs lost in the host-kill drill, and fsync p50 ≤ 2 ms (Archil's published bar), with `npm install` and `git clone` within 10% of today. Without it, every head-to-head comparison against Archil leads with durability.
- **M1 (one timeline, checkpoints).** This is a differentiator Archil does not have: Archil checkpoints one disk, and M1 checkpoints a whole machine at one instant. Add a published checkpoint latency (cut plus metadata, excluding upload) to the done-when, and aim at Archil's 13 ms for the cut.
- **M2 (merge).** Archil names merge as future work, so this is a race on the feature agent swarms need most after fork. Keep the per-class design (#2659 §7.5). Add one case to M2's acceptance test: two forks editing disjoint subtrees of one directory merge with no conflicts. That is the workload Archil's delegations serve live.
- **M6 (shared live where it pays).** Write the delegation-based design (§4.3, item 1) as the first option, before the sequencer, and measure it against the swarm-city benchmark (`verify/good-volumes/e2e/swarm/city.ts`, Archil's own demo). Decide BYOC partner against build after that measurement.
- **New and small, outside M0–M6:** the latency page (§4.3, item 3), a per-volume S3 API (item 5) and a native-format export (item 4). Together they close most of the portability and lock-in gap for little engineering.
- **Measurement debt:** run #2659's harness against an Archil Free disk, from AWS and from a Scaleway box, once someone authorised creates the account (§2.12).

## Sources

All Archil sources were fetched on 2026-11-04 without logging in.

- **Site:** [archil.com](https://archil.com/) · [pricing](https://archil.com/pricing.md) · [about](https://archil.com/about) · [llms.txt](https://archil.com/llms.txt) · [legal/security](https://archil.com/legal/security) · [advisory 2026-10](https://archil.com/security/advisories/2026-10-emudhra)
- **Compare pages:** [JuiceFS](https://archil.com/compare/juicefs) · [S3 Files](https://archil.com/compare/amazon-s3-files) · [Mountpoint](https://archil.com/compare/mountpoint-for-amazon-s3)
- **Blog:** [introducing Archil](https://archil.com/post/introducing-archil) · [Series A](https://archil.com/post/series-a) · [seed](https://archil.com/post/archil-file-system-to-data-company) · [the last WAL on S3](https://archil.com/post/building-the-last-wal-on-s3) · [how to store data safely](https://archil.com/post/how-to-store-data-safely) · [file system transactions for agents](https://archil.com/post/building-file-system-transactions-for-agents)
- **Docs: concepts:** [architecture](https://docs.archil.com/details/architecture) · [consistency](https://docs.archil.com/details/consistency) · [support](https://docs.archil.com/details/support) · [caching](https://docs.archil.com/details/caching) · [performance](https://docs.archil.com/details/performance) · [comparison](https://docs.archil.com/details/comparison) · [security](https://docs.archil.com/details/security) · [sharing disks](https://docs.archil.com/concepts/sharing-disks) · [branches and checkpoints](https://docs.archil.com/concepts/branches-and-checkpoints) · [data sources](https://docs.archil.com/concepts/data-sources) · [metering](https://docs.archil.com/concepts/metering) · [authorization](https://docs.archil.com/concepts/authorization)
- **Docs: reference:** [limits](https://docs.archil.com/reference/limits) · [regions](https://docs.archil.com/reference/regions) · [BYOC](https://docs.archil.com/reference/byoc) · [data ownership](https://docs.archil.com/reference/data-ownership) · [changelog](https://docs.archil.com/reference/changelog) · [client release notes](https://docs.archil.com/reference/client-release-notes) · [CLI](https://docs.archil.com/reference/archil-cli) · [CSI](https://docs.archil.com/reference/csi-driver) · [latency benchmark](https://docs.archil.com/reference/benchmarks/latency) · [verify downloads](https://docs.archil.com/reference/verify-linux-downloads) · [billing](https://docs.archil.com/administration/billing)
- **Docs: using it:** [Linux](https://docs.archil.com/mounting/linux) · [macOS](https://docs.archil.com/mounting/macos) · [containers](https://docs.archil.com/mounting/containers) · [S3 API](https://docs.archil.com/protocols/s3-api) · [S3 data source](https://docs.archil.com/data-sources/s3-object-storage) · [sandboxes](https://docs.archil.com/compute/sandboxes/introduction) · [serverless exec](https://docs.archil.com/compute/serverless-execution)
- **Elsewhere:** [status history](https://status.archil.com/history.rss) · [GitHub archil-data](https://github.com/archil-data) · [xfstests fork](https://github.com/archil-data/xfstests-dev) · [npm @archildata/native](https://www.npmjs.com/package/@archildata/native) · [Launch HN](https://news.ycombinator.com/item?id=42174204) · [YC launch](https://www.ycombinator.com/launches/M8T-archil-transform-s3-into-an-infinite-local-file-system) · [YC jobs](https://www.ycombinator.com/companies/archil/jobs) · [Ashby jobs](https://jobs.ashbyhq.com/archil)
- **Platinum:**
  - PRs: #2659 (`research/stateful-scalable-compute.md`) · #2660 (`docs/internal/north-star.md`) · #2670 (`docs/internal/vol-rpo.md`)
  - Docs: `docs/volumes.md` · `docs/snapshots.md` · `docs/billing.md` · `docs/regions.md` · `docs/prod-rollout-scaleway.md`
  - Code: `hosts/host-agent/internal/vold/` · `apps/api/src/vol/` · `verify/good-volumes/e2e/swarm/city.ts`

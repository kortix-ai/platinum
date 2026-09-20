# RED-TEAM-001: attack on ADR-001 (Unified Volumes, Platinum-built store agent)

Date: 2026-09-19. Target: `reports/ADR-001-architecture.md`. Facts base: `reports/ARCH-CONTEXT.md`,
`reports/lix-readiness.md`, the live-rig facts relayed by the coordinator (managed Postgres metadata at
`rw-56c0104c-...rdb.fr-par.scw.cloud:5350`, objects in Scaleway S3 `platinum-storage-bench-disposable/platinum-dev-juicefs`,
`PT_JUICEFS_CACHE_SIZE_MIB=4096`, `--writeback` off), and upstream source read on 2026-09-19:
`juicedata/juicefs@main` (`pkg/object/s3.go`, `pkg/chunk/cached_store.go`, `pkg/vfs/reader.go`, `pkg/meta/base.go`,
`pkg/fuse/fuse.go`, `pkg/object/checksum.go`, `cmd/gc.go`, `cmd/fsck.go`, `cmd/format.go`, `go.mod`),
`juicedata/go-fuse@master` (`fuse/opcode.go`), `torvalds/linux` (`fs/fuse/inode.c`), `libfuse` (`fuse_kernel.h`),
nfs(5), the JuiceFS "Create NFS Shares" doc, Garage/versitygw/s3proxy/SeaweedFS/RGW docs, rclone `serve s3` docs.
Platinum code read: `hosts/host-agent/cmd/host-agent/{cell_s3_gateway.go,cell_s3_forward.go,shared_volume_write_gateway.go}`,
`infra/scripts/{juicefs-mount.sh,juicefs-bootstrap.sh,apply-host-juicefs-env.sh,install-juicefs-runtime.sh}`.

Anything below marked **UNMEASURED** is a number nobody has measured on this fleet.

---

## 0. The decisive fact, first

**As deployed today, a complete and unrecoverable loss of midday-hot-storage loses zero bytes.** Midday holds no
authoritative state. JuiceFS metadata is on Scaleway managed Postgres (independent of every host, provider-replicated).
Object data is on Scaleway S3 (provider-replicated). The mount runs with `--writeback` off
(`infra/scripts/juicefs-mount.sh:47-52` passes no `--writeback`), so every acknowledged `close()`/`fsync()` is already
what ADR-001 calls `s3-durable` (D3), and it is reached *synchronously*, before the ack.

ADR-001 moves the first landing of every object onto one non-replicated node, acknowledges after a local fsync, and ships
to S3 later. Read plainly, it:

1. **Creates a single point of permanent data loss that does not exist today.** The lost set on node loss is "every
   acknowledged write not yet shipped", bounded not by the 5 s target but by `store.ship_lag_hard_s` = 120 s of ingest
   (section 1, F-4).
2. **Downgrades the guarantee of an acknowledged write** for every new Volume from D3 (`s3-durable`) to D1
   (`node-durable`), and makes D1 the *product default* (`durability_class='node-writeback'` in ADR 4.1).
3. Pays for that with a latency gain that **nobody has measured** (ADR 1.2 "1-3 ms vs 50-150 ms", "minutes to seconds":
   both UNMEASURED) on a workload whose cost may be dominated by the metadata path the ADR leaves untouched (ADR 9.7).

Can a latency gain justify that trade on one non-replicated node? **No.** Not under the stated constraints ("no silent
guarantee changes", "do not call anything production-ready while durability questions are open"). A write-back tier is a
legitimate product *only* when (a) the gain is measured at equal durability and (b) the tier has N>=2 so `node-durable`
actually survives a node. Neither holds. The ADR itself admits (9.1) that the rung that would make this honest,
`replica-durable`, cannot be built on the available hardware.

The rest of this document shows that even taken on its own terms the design has correctness holes, and that the smaller
design (section 9) delivers the customer-visible product without spending durability.

**Verdict: DO NOT BUILD AS PROPOSED. PROPOSE THIS INSTEAD (section 9).**

---

## 1. Findings, ordered by severity

Severity: S0 = invalidates the decision; S1 = data loss / corruption / wrong receipt; S2 = availability or capacity
defect the ADR's mitigation does not cover; S3 = operational.

### F-1 (S0) The design converts a zero-loss event into a permanent-loss event, and calls the result "durable"

Sequence: guest `close()` -> JuiceFS PUT -> forwarder -> store agent fsync -> 200 -> JuiceFS commits slice to Postgres ->
guest sees success. t+0..120 s: midday's `/dev/md1` is lost (both NVMe, a controller, a Scaleway EM reinstall, the
NVRAM/rescue footgun already recorded in `scaleway-em-boot-nvram-grub.md`), or simply a wiped node after an admin
"promotes" (ADR 5.4(b)).

What breaks: Postgres now references block keys that exist nowhere. Every read of those ranges returns `EIO` forever
(`pkg/vfs/reader.go`: missing block -> retries exhausted -> `syscall.EIO`). There is no repair: `juicefs fsck --repair`
fixes directory attributes/nlink, it does not truncate slices to drop unresolvable blocks. The customer's only remedy is
to delete the file.

Why the mitigation does not cover it: RAID1 covers *one* NVMe, not the node; the barrier tells the customer *after the
fact* that they were not durable; "node-durable" reads to a customer as "durable". The honest name for D1 is
**`staged`** (or `node-staged`): bytes are on one machine awaiting durability. "Durable" should be reserved for the
first rung that survives loss of the machine that acknowledged the write.

Smallest change: do not make `node-writeback` the default class for any Volume until N>=2 exists; keep D3-on-ack (today's
behaviour) as the default and the only class shipped in v1. (Section 9.)

### F-2 (S0) The latency premise is unmeasured and structurally bounded by the untouched metadata path

Every number in ADR 1.2 row 1 is UNMEASURED. What is known: metadata RTT to managed Postgres is ~1.4 ms from the hosts
(coordinator), and a JuiceFS file create+write+close on the SQL meta engine is several transactions (lookup, mknod,
write-slice commit, setattr), i.e. ~5-10 ms of metadata per small file before any object I/O. The ADR removes only the
object PUT from the `close()` path. For `npm install`-class workloads (tens of thousands of KiB-sized files) the object
PUT per file is a *small* object PUT (**UNMEASURED**, plausibly 10-30 ms in-region, not "50-150 ms" which is a 4 MiB
figure), issued with `--max-uploads` parallelism. The gain ceiling is therefore "small-object PUT latency minus LAN PUT
latency" per file, in parallel, on top of an unchanged 5-10 ms serial metadata cost. It could be a 2x win or a 1.1x win.
Nobody knows. ADR 9.7 concedes "metadata scalability is unchanged".

Also invalid: comparing an *asynchronous local ack* against a *synchronous S3-durable write* (ADR 1.2). The like-for-like
comparison is time-to-`s3-durable`, which the store agent does not improve at all (it adds a hop).

Smallest change: run the benchmark in section 7 **before** any data-plane work. JuiceFS's own `--writeback` on a test
mount is a zero-code upper bound on what the store agent could ever gain.

### F-3 (S1) "Keys are immutable" is false after a metadata restore; the design then serves wrong bytes silently

The fencing story (ADR 5.3, 8.3) rests on "JuiceFS keys are immutable content; a recovered old primary can never
overwrite a newer object with older bytes." Keys are `chunks/{id/1e6}/{id/1e3}/{id}_{idx}_{size}` where `id` comes
from the metadata counter `nextChunk`. The counter regresses whenever metadata is restored from a `--backup-meta` dump or
a Postgres PITR to an earlier point.

Sequence: t0 hourly dump D. t0+30 min: slice id 5000 written; object K=`.../5000_0_4194304` lands on the node, ships to S3.
t0+40 min: metadata incident; ops `juicefs load` D (counter back to ~4000). New writes allocate id 5000 again -> new
bytes K' at the *same key*. PUT goes to the node (overwrites local file, ledger `put(seq2,K)`). Shipper is behind, or the
node dies, or K gets evicted after ship of seq1 but before seq2 ships: a GET for K falls through to S3 and returns the
**old** 4 MiB for a slice the metadata says is the **new** file. Size matches (same key), crc32c metadata (if
round-tripped) matches the old object. No error. Silent corruption.

Why the mitigation does not cover it: every fencing rule assumes key uniqueness. Same-key-different-bytes also defeats
"idempotent by construction" shipping and the merged LIST.

Smallest change: (a) any metadata restore must be followed by a full node wipe + S3 prefix quarantine for the affected
cell (runbook, not code); (b) the ledger must record `sha256` and the GET path must refuse an S3 fall-through whose
`ETag`/checksum differs from the ledger's for that key. Or, simpler: do not have two tiers that can disagree (section 9).

### F-4 (S1) RPO is not "<5 s"; it is up to 120 s of ingest, and the lost set cannot be enumerated

The ledger lives only on the node. After node loss the CP does not know *which* keys were unshipped; ADR 5.4(b) says
"CP runs `juicefs fsck` per affected volume". `fsck --path` HEADs every block of every file (`cmd/fsck.go`) through the
forwarder, which falls through to S3 for each miss. A volume with 200k small files is 200k HEADs to S3
(**UNMEASURED**, ~10-30 ms each): ~1-2 h per volume, days per full cell. Until it finishes the customer sees random
`EIO`s with no list.

The window: ingest is bounded by 10 GbE / NVMe (~1 GB/s class); the ship rate is bounded by Scaleway S3 PUT throughput
per bucket (**UNMEASURED**). Under sustained multi-sandbox write load the backlog grows until `ship_lag_hard_s` (120 s)
flips the cell to write-through. The exposed set at node loss is therefore up to 120 s x ingest rate, i.e. tens of GiB,
not "<5 s". ADR 8.2's 8 GiB alert is an alert, not a bound.

Smallest change: ship the ledger before the data (append each `put` key to a small S3 "unshipped manifest" object per
N seconds, or stream `put(key)` to the CP on the 5 s heartbeat) so the lost set is enumerable without fsck. And cap
`unshipped_bytes` hard (flip to write-through at e.g. 8 GiB, not at 120 s of lag).

### F-5 (S1) Store restart / epoch delivery ordering causes a fleet-wide PUT outage; grant replay re-arms a demoted node

Store rejects epochs both older and newer (ADR 5.3). Sequence A: CP bumps epoch e->e+1 (admin re-enrol, or promotion back
to the same node after a transient). Forwarders learn e+1 from the *host* heartbeat; the store learns it from its *own*
heartbeat/grant renewal. If a forwarder learns first, every PUT gets `epoch_stale`-newer, the forwarder "re-fetches
routing" (still e+1), loops. JuiceFS's write path retries with `try^2` s sleeps
(`cached_store.go: upload(): sync := s != nil; max = MaxRetries+1 = 11`), so a 5 s ordering gap costs every in-flight
`close()` 5-14 s; a 30 s gap costs 30-55 s.

Sequence B: node demoted at epoch e (grant valid for up to 30 s more). Store agent restarts and, per ADR, persists no
epoch state. Anything that re-delivers the still-valid epoch-e grant (a cached heartbeat reply, a replayed message, an
agent that reloads its last grant from disk) re-arms it for PUT/DELETE for up to 30 s. Stale forwarders (<=5 s behind)
still stamp e. Now two primaries accept writes for the same cell. Objects are unique keys so no overwrite (modulo F-3),
but the *DELETE* path is the hazard: the demoted node still has `delete_requires_epoch=current` satisfied from its own
point of view and issues S3 DELETEs for keys the new primary may have just re-referenced via compaction-in-flight.

Smallest change: the store persists `max_epoch_seen` (fsynced) and refuses any grant with epoch < that; the CP delivers
the new grant to the store and waits for its ack *before* publishing the new epoch to hosts; DELETE to S3 requires an
online grant check with the CP, never a cached grant.

### F-6 (S1) PUT durability holes on the node itself

1. `objects/tmp` -> fsync(file) -> rename -> ledger append -> fsync(ledger) -> 200 (ADR 1.3). **No fsync of the
   directory** after rename. On ext4 a crash after the ledger fsync can leave the ledger saying `put(K)` while the
   directory entry for K is not durable. Shipper reads K -> ENOENT -> either wedges (oldest-first) or skips: an acked
   write is gone and `shipped_through` either stalls forever or lies. Fix: `fsync(dirfd)` after rename (or write
   objects into the ledger's own segment files).
2. `RAID1 resync was in progress` (ARCH-CONTEXT C) at survey time. Until resync completes, a single-NVMe failure loses
   unmirrored regions: D1's own "survives a single NVMe failure" is false during resync. Fix: refuse `ready` state while
   `/proc/mdstat` shows resync/degraded.
3. Consumer/OEM NVMe volatile write cache honouring FLUSH is assumed, not verified. Fix: `nvme id-ctrl` check + a
   power-cut test on the actual hardware before calling anything durable; or just do not make ack depend on it (section 9).
4. Ledger/data disagreement after crash in the other direction (object renamed, ledger append lost): the client never
   got the 200, JuiceFS retries the PUT, fine; but the orphan file is invisible to LIST/eviction forever unless a scrub
   reconciles files against the ledger. Fix: scrub reconciles both ways.

### F-7 (S2) "Writes never stall" is false; and per-forwarder health splits a healthy cell

JuiceFS's real retry budget on PUT failure: 11 tries, sleeps `0,1,4,9,16,...` s (cumulative 0/1/5/14/30/55 s), 60 s
`PutTimeout` per try (`cached_store.go`). The forwarder flips to write-through after "3 failed probes / 10 s". So during
a store outage every in-flight `close()`/`fsync()` stalls 5-14 s (not 0), and if the forwarder does not fail fast
(<1 s) but lets the request hang, each try burns up to 60 s: a `close()` can take minutes before the flip is observed.

Worse: health is decided *per forwarder*. Sequence: host A's path to midday flaps; A flips to write-through; host B is
fine. A guest on B closes file F (blocks on the node, unshipped). A guest on A opens F (close-to-open, metadata says
blocks exist) -> A's forwarder is "degraded", GET goes to S3 -> 404 -> `EIO` in A's guest. The cell is healthy, the
volume is fine, one host's network blip breaks cross-host visibility for exactly the freshest data. ADR 5.4 only
describes this for node loss.

Smallest change: forwarder in degraded mode still tries the store on GET/HEAD with a short timeout before S3; PUT
failover is *per request* (try store, on failure PUT to S3 within the same request, then 200) so JuiceFS never sees an
error; the forwarder fails fast.

### F-8 (S2) Eviction plus S3 hiccup = `EIO`, and sustained load turns the product into "S3 with extra steps"

`cachedStore.load()` is single-shot (no retry). `sliceReader` retries non-ENOENT errors with `(n-1)*300 ms` backoff up
to `maxRetries` (10, ~13.5 s total) then `EIO`. An ENOENT-class error is immediate `EIO`. After LRU eviction every read of
that block is an S3 round trip through the forwarder; a Scaleway 503/throttle burst longer than ~13 s = `EIO` in the
guest for a block that was "fast local storage" a minute earlier. The compute-host cache is 4 GiB, so nothing else
absorbs it.

Under sustained write load the node is `unshipped` + `hot shipped`. If ship throughput < ingest, `unshipped` (never
evictable) grows to the 95% line, PUT returns 507, the cell flips to write-through, and reads of the hot set now come
from S3 because the node has no room to fill. The product silently becomes slower than today (extra hop) until the
backlog drains.

Smallest change: forwarder retries S3 GET with backoff on 5xx/429 (never surfaces a transient 5xx to JuiceFS, because
`RetryMaxAttempts = 1` in `pkg/object/s3.go`); hard cap on `unshipped_bytes` (F-4).

### F-9 (S2) Capacity accounting has three uncounted consumers and one race

1. **Trash.** `juicefs format` defaults `--trash-days 1` and Platinum's bootstrap keeps it configurable
   (`juicefs-bootstrap.sh:174-177`, validator allows 0-30). Deleted files' blocks are retained a day and are *outside*
   the `/live` directory quota. `rm -rf node_modules && npm install` x10/day on a 5 GiB volume parks ~10 GiB/day on the
   node (unevictable until shipped) and in S3. Admission (`sum(quotas) <= logical_capacity`) never sees it.
2. **Snapshot clones.** Metadata-only until the live file diverges; after divergence the old blocks are held by the
   snapshot. Counted in `logicalBytes` for the org, not in the *cell* admission. Fine for S3, wrong for the node.
3. **Compaction leftovers.** JuiceFS compacts fragmented chunks (writes new slice, delayed-deletes old): transient 2x of
   the fragmented set on the node, all unshipped.
4. **Admission race.** `sum(...) + size <= logical_capacity_gib` without a row lock: two concurrent creates both pass.
   Fix: `SELECT ... FOR UPDATE` on `volume_cells`.
5. The "88 GiB ship spool" reserve is not a separate pool: unshipped objects *are* the data budget. Either cap
   `unshipped_bytes` separately or delete the line.
6. The ADR says compute-host cache is "lowered to 32 GiB (from today's larger value)". Today's value is **4 GiB** and the
   env validator refuses anything above 4096 (`apply-host-juicefs-env.sh:54`). 32 GiB is an 8x *raise*.

What the customer sees when the pool is full but their quota says room: nothing (507 -> write-through), just slower.
That part is fine. The problem is the node fills from bytes no tenant is charged for.

### F-10 (S2) The S3 subset is small but the subtle parts are exactly the ones a from-scratch store gets wrong

What JuiceFS CE actually needs (verified against `pkg/object/s3.go`, `cmd/format.go`, `cmd/gc.go`, `cmd/fsck.go`):

| Op | Used by | Exact semantics JuiceFS relies on | Blast radius if wrong |
|---|---|---|---|
| PutObject | every block flush | `X-Amz-Content-Sha256: UNSIGNED-PAYLOAD`; optional user metadata with a crc32c (`pkg/object/checksum.go`); SDK retries **1** attempt (`RetryMaxAttempts = 1`); JuiceFS retries above it (F-7) | A 5xx or a slow ack = stalled `close()`; a lost-but-acked PUT = permanent `EIO` |
| GetObject (+Range) | every block read, partial reads (`loadRange` when `boff>0 && len<=blockSize/4`) | Range semantics `bytes=a-b`; user metadata **must round-trip** or `verifyChecksum` silently skips (empty checksum = no verification); full-object crc32c verified only on full reads | Dropped `x-amz-meta-*` = silent loss of end-to-end block checksums; wrong Range = wrong bytes, no error |
| HeadObject | `fsck`, `format` test | NotFound must map to 404 (`errors.As(&notFound)` -> `os.ErrNotExist`); a 403 is *not* a miss and `fsck` will log it as a check error, not a lost block | 403-for-404 = fsck cannot see loss; 404-for-403 = false "lost" reports |
| DeleteObject | slice removal, compaction, gc | `NoSuchKey` -> success (string match on the error text) | Any other error string on a missing key = delete loop retries forever |
| ListObjectsV2 | `format` (non-empty check), `gc`, `fsck` (no `--path`), `sync` | Continuation tokens, `max-keys<=1000`, `Delimiter` + `CommonPrefixes` (gc walks prefixes), **correct `Size` and `LastModified`** (gc skips objects with mtime < 1 h old; fsck compares sizes) | Merged ledger∪S3 view with wrong mtime = gc deletes a live block (mtime too old) or fsck false-alarms; a dropped key = fsck reports loss |
| CreateBucket / HeadBucket / GetBucketLocation | `format` (`test()`: Put `testing/<rand>`, on failure `Create`, Get, Delete) | Must exist or `format` fails | Setup-only |
| CopyObject, multipart (Create/UploadPart/Complete/Abort/ListMultipartUploads), UploadPartCopy, RestoreObject | `juicefs sync`, storage-class tiering, ops | Not on the data path | Ops-only |

The three that are easy to get subtly wrong: (1) the **merged LIST** (two paginated sources with different token formats,
delimiter/CommonPrefixes, sizes and mtimes that must be truthful because `gc` deletes on mtime); (2) **user metadata
round-trip** on PUT->GET and on ship (the checksum is silently optional); (3) **never returning a transient 5xx**
(SDK retries are off). None of these is in the "already-owned" code: `cell_s3_forward.go` is a prefix-rewriting
translation proxy to *one* upstream and explicitly handles only ListObjects v1 pagination (line 544); the write gateway
serves rclone with a virtual-multipart spool. Neither is a two-upstream merged-namespace router.

Is there a safer non-custom alternative? Evaluated in section 3. Short answer: every existing S3 server needs the same
Platinum-written shipper/ledger/fencing to deliver the ADR's semantics, so it removes the S3-server risk (about half the
new code) but none of F-1..F-8. The only alternative that removes *all* of it is not having a second authoritative tier.

### F-11 (S3) Ops tooling breaks once the meta says `--bucket http://127.0.0.1:18048/...`

`juicefs config META --bucket` re-points the filesystem for *every* client. `juicefs fsck/gc/info/sync/destroy` from any
machine without a running forwarder (the Mac CP, an ops box, a rescue boot) hits a dead loopback. Also the private-network
prerequisite (ADR 9.4) is unmet on all three machines and, per prior notes, the installer never writes the PN netplan.

Smallest change: keep the meta bucket pointing at the real S3 endpoint; make the forwarder a transparent HTTP proxy
selected by host `env` (`PT_JUICEFS_S3_ENDPOINT` override), so ops tools without the override still work.

### F-12 (S3) Degraded-mode DELETE tombstones live in the forwarder's memory

"DELETE -> Scaleway S3 directly and a tombstone is queued for the node" (ADR 1.3). The queue is on the compute host. Host
restart = queue gone = the node keeps the object; `gc` eventually collects it via the merged LIST. Leak only, not loss,
but the design should say "best-effort" rather than "queued". Ship-after-delete (node returns with an unshipped K that
S3 already deleted) resurrects an orphan in S3; `gc` collects after the 1 h mtime window. Leak only.

---

## 2. NFS re-export of a JuiceFS mount (reopened, evaluated as a first-class option)

Correction accepted: JuiceFS CE has no built-in NFS *server*, but the JuiceFS docs ("Create NFS Shares",
juicefs.com/docs/community/deployment/nfs) document exporting the FUSE mount with kernel nfsd. Verified below what that
actually rests on.

**Does the FUSE layer support it correctly?** Yes, structurally:
- The kernel resolves an NFS file handle by `nodeid:generation`; if the inode is not cached it needs
  `fc->export_support` or returns `ESTALE` (`fs/fuse/inode.c: fuse_get_dentry`). `FUSE_EXPORT_SUPPORT` means "filesystem
  handles lookups of `.` and `..`" (`fuse_kernel.h`).
- JuiceFS's go-fuse fork (`go.mod` replace -> `juicedata/go-fuse v2.1.1-0.20260819084346`) advertises
  `CAP_EXPORT_SUPPORT` in `doInit` (upstream hanwen/go-fuse does not). JuiceFS `meta.Lookup` handles `.` and `..`
  (`pkg/meta/base.go`). Inode numbers are never recycled (`nextInode` only increments) and `out.Generation = 1` is fixed
  (`pkg/fuse/fuse.go`), so `nodeid:1` is unique for the filesystem's lifetime. File handles are therefore stable across
  nfsd restarts, inode-cache eviction, *and* JuiceFS daemon restarts (as long as `fsid=` is unchanged).

**Required `/etc/exports` options and what breaks without them:**
- `fsid=N` (N>0, unique per export): mandatory. FUSE has no filesystem UUID; without it nfsd cannot encode handles and
  `exportfs` refuses the export.
- `no_subtree_check`: mandatory. `subtree_check` embeds parent information in handles and breaks on rename
  (ESTALE on files renamed across directories).
- `no_root_squash`: required in Platinum's topology. virtiofsd on the compute host runs as root and creates files owned
  by arbitrary guest uids; with root squash every chown/create-as-uid fails. Every compute host root is then root on the
  export (hosts are already trusted; note it).
- `crossmnt`/`nohide`: needed only if bind mounts sit *under* the exported directory on the server. Platinum's per-
  attachment bind of `/orgs/<org>/volumes/<vol>/live` would move to the client side (bind the NFS mount), so not needed
  if one export per cell root is used.
- `sync` vs `async`: the JuiceFS doc "strongly" recommends `async`. `async` means nfsd acknowledges WRITE/COMMIT before
  the data reaches FUSE: a midday crash loses acknowledged writes *even with `--writeback` off*. That is the same
  durability-for-latency trade as the store agent, in different clothes. For honest semantics the export must be
  `sync`, and then each client `close()` -> COMMIT -> FUSE flush -> JuiceFS -> synchronous S3 PUT: no write-latency win.

**NFSv3 vs v4.x:** v3 is stateless (no lease/grace; server restart is invisible beyond retries) but needs rpcbind/lockd/
statd sidebands. v4.1/4.2 is one port, sessions, but a server restart triggers a ~90 s grace period during which all
*new* opens/locks stall while clients reclaim state; delegations are useless here. Use v4.1 with `nconnect=8` (up to 16)
for throughput, or v3 for simplest restart behaviour. `nconnect` only multiplies TCP connections; it does not change
semantics.

**Server restart / JuiceFS daemon restart:** nfsd keeps `struct file`s open on the FUSE inodes. When the JuiceFS daemon
restarts, the FUSE connection is aborted, "the kernel queues error replies to pending requests" (fuse.txt), and every
open NFS file on every client returns `EIO`/`ESTALE` on its next op; new lookups work again after remount +
`exportfs -r`. Today a JuiceFS restart affects one compute host's attachments; under NFS it affects **every attachment
in the fleet** at once. This is the blast-radius argument against NFS, independent of durability.

**Locking:** JuiceFS mounts with `EnableLocks: true` and implements POSIX/flock in the metadata engine; nfsd calls
`vfs_lock_file` -> FUSE -> JuiceFS, so NFSv4 locks *would* be consistent across compute hosts. Irrelevant for the
product: the virtio-fs re-export into the guest drops advisory locks (verified, shipped limitation). No help.

**Failure semantics:** `hard` (default) retries forever: with midday gone, every virtiofsd on every host blocks in D
state, every guest process touching the volume blocks in D state, and the host-agent's own detach/quiesce/unmount paths
block (the existing "virtio-fs guest mutex wedge" note describes exactly this failure class). `soft` returns `EIO` after
`timeo*retrans` and nfs(5) warns it "can cause silent data corruption"; `softerr`/`softreval` are variants of the same.
An object-store fall-through is strictly better on availability: hosts keep the local JuiceFS client and keep working
against S3. NFS has no equivalent: the storage node is a hard SPOF for all I/O.

**Performance shape:** every metadata op becomes NFS RPC (LAN, ~0.1-0.3 ms UNMEASURED) + FUSE + Postgres (1.4 ms). NFS
client attribute caching (`acregmin`..`acdirmax`, 3-60 s) is *longer* than JuiceFS's own 1 s, so repeated `stat` may get
cheaper while close-to-open gets a GETATTR on every open and a flush+COMMIT on every close. Small-file create =
LOOKUP+CREATE+WRITE+COMMIT(+CLOSE on v4) ~ 4-6 RPCs. Comparable to today, not better. **UNMEASURED.**

**Where the metadata lives is unchanged by NFS**: only the JuiceFS *client* moves from the compute hosts to midday.
Postgres stays managed. Objects stay in S3 unless `--writeback` is turned on at the midday mount, which is the one
interesting property of this option: with **one** JuiceFS client, client `--writeback` no longer has the "invisible to
other hosts" caveat, so NFS + `--writeback` gives the ADR's write-back semantics with *zero* new storage code, at the
cost of the SPOF and the fleet-wide blast radius above, and the same D1-not-D3 downgrade. It is the cheapest way to
*measure* what write-back would buy (section 7), not a production shape.

**Host-agent impact:** ADR 7's "~60% of host-agent volume code assumes a local client" stands (confinement, quota
recovery, join/owner, control socket, `platinum-control` flush). That code would need a remote-client variant.

**NFS verdict:** viable as a lab configuration and as a benchmark harness; not a production shape for this product
(hard SPOF, fleet-wide restart blast radius, `async` needed for any write win, host-agent rewrite).

---

## 3. Head-to-head: every candidate on the same axes

Scale 1 (bad) - 5 (good). "New Platinum code" = data-plane code Platinum must write and own (CP product work is common to
all options and excluded). "Midday disposable" = total loss of midday loses zero acknowledged bytes.

| Option | Maturity / maintenance | JuiceFS S3-compat fit | Durability of an acked `close()` | Replication story | Ops complexity | Failure behaviour on midday loss | New Platinum code | Midday disposable |
|---|---|---|---|---|---|---|---|---|
| **A. Scaleway S3 authoritative, compute cache bounded (today)** | 5 provider-run | 5 (it *is* S3) | **5** D3 synchronous | 5 provider | 5 | n/a, midday unused | 0 | yes (trivially) |
| **A+. A plus midday as GET-only read accelerator (no authoritative state; PUT passes through synchronously to S3)** | 4 (small proxy, or nginx `proxy_cache`+`slice`) | 5 (transparent) | **5** D3 synchronous | 5 provider | 4 | forwarder bypasses; zero loss | ~500-1500 lines (re-signing GET cache, or config for an off-the-shelf cache) | **yes** |
| **B. Custom store agent (ADR-001)** | 1 (new, unproven, single author) | 3 (subset; F-10 traps) | **2** D1 on one node; D3 async | 1 designed-not-built | 2 (new agent, forwarder, ledger, shipper, eviction, grants, PN, mTLS CA) | degraded write-through; unshipped set lost, not enumerable (F-4) | ~8-15k lines | **no** |
| C. Garage (RF=1) + Platinum shipper/ledger/fencing | 4 (Deuxfleurs, active) but RF=1 is "test deployments only", `data_fsync`/`metadata_fsync` default **false** | 5 (ListObjectsV2, multipart, range, no versioning needed) | 2 D1 (with fsync on) | 1 (no external-S3 replication, no change feed: shipper must LIST or read JuiceFS meta) | 2 | same as B | ~5-8k (everything in B minus the S3 server) | no |
| D. versitygw (posix backend) + Platinum shipper | 4 (Versity, active, Apache-2) | 5 | 2 D1 (fsync behaviour undocumented; verify) | 1 (no tiering/replication) | 2 | same as B | ~5-8k | no |
| E. SeaweedFS (master+volume+filer+s3) with cloud tier / remote sync | 3 (large, active) | 4 | 2 | 2: cloud tier moves whole 1 GB volumes read-only; `filer.remote.sync` had a silent never-uploads data-loss bug closed 2026-09-03 (#11139) | 1 (four daemons) | node loss = untiered volumes lost | ~2-4k (integration) but the ship path is theirs | no |
| F. Ceph RGW + cloud-sync module | 5 core / 2 cloud-sync ("no way to preserve mtime and ETag", multisite-only) | 5 | 3-4 if OSDs replicated, but one node = one OSD host | 2 (needs multisite zone; one-directional) | 1 (MON/MGR/OSD/RGW on one box) | node loss = cluster loss | ~1-2k | no |
| G. s3proxy (Java, filesystem backend) | 3 | 4 | 2 | 1 (none) | 3 | same as B | shipper still ours | no |
| H. rclone `serve s3` + VFS write-back cache fronting Scaleway | 2: **"Experimental, use with care"**; **no `ListObjectsV2`** (JuiceFS uses V2: `format`/`gc`/`fsck` break) | **2** | 2 (page-cache staged, no fsync) | 3 (built-in async upload with resume) | 4 | pending uploads lost | ~0 + forwarder | no |
| I. JuiceFS mount on midday re-exported over kernel NFS (section 2) | 4 (kernel nfsd; JuiceFS documents it) | n/a (no S3 change) | `sync`+writeback off: **5** D3; `async` or `--writeback`: 2 D1 | 1 (SPOF) | 3 | **hard SPOF**: all attachments hang (hard) or `EIO` (soft); daemon restart = fleet-wide `EIO` | ~3-5k (remote-client variants of confinement/quota/flush) | only with writeback off |

**Ranking for v1 (constraints: no weakened guarantees, provable recovery, one storage node):**

1. **A+ / A.** Keep Scaleway S3 authoritative. Midday is at most a read accelerator that holds nothing authoritative.
   Zero durability change, zero new failure domain, trivially provable recovery. Build the customer-visible product on
   top (section 9).
2. **I (NFS + `--writeback`) as a lab harness only**, to measure the write-back ceiling with zero storage code.
3. **C or D + Platinum shipper**, *only* if (a) the section 7 benchmark shows the object-PUT share of `close()` latency
   is the dominant, customer-felt cost and (b) a second storage node exists so the tier can be N>=2. Prefer versitygw or
   Garage over writing an S3 server; the shipper/ledger/fencing are still Platinum's and carry F-3..F-8.
4. **B (custom store agent)**: last. It is C/D plus a from-scratch S3 server, with the same durability downgrade.
5. E, F, G, H: not suitable (bugs in exactly the async path, wrong deployment shape, experimental, or missing V2 LIST).

"Do not build a custom object server" is the answer.

---

## 4. Write and flush guarantees, exactly (for the recommended design: A/A+ plus `barrier()`)

Failure domains: G = guest VM; H = compute host; M = midday (accelerator, if deployed); P = Scaleway managed Postgres
(provider-replicated); S = Scaleway S3 (provider-replicated). "Lost at" lists what is lost if that domain fails at that
instant.

| Event | Bytes are in | Independent domains | Lost at |
|---|---|---|---|
| `write()` returns in the guest | guest page cache (virtio-fs `cache=auto`) | 0 (G only) | G crash, VM kill, H crash: this write |
| `close()` / `fsync()` returns in the guest | host JuiceFS client uploaded every dirty block of the file to S3 synchronously (`--writeback` off; `upload()` returns only after `store.storage.Put` succeeded), then committed the slice to P, then FUSE returned | 2 (S for data, P for metadata) | Nothing on G/H/M loss. Provider-level S or P disaster only. |
| `barrier()` (D3 receipt) returns `s3-durable` | for every file with an open writer under `/live` on every RW host: the above has completed (`flush-subtree`); plus any block a client had uploaded but not yet committed is now committed | 2 (S + P) | Same as above; the receipt states the `operation_id` and the set of hosts flushed |
| What a barrier does NOT include | bytes still in guest page cache (never `close`d/`fsync`ed); writes acknowledged on a host *after* that host's flush returned | | Stated verbatim in docs |
| Volume snapshot (`juicefs clone`) taken after a barrier | metadata copy in P referencing S objects | 2 | App-consistent w.r.t. closed/fsynced files only |

Read accelerator (A+) adds no rung: a GET served from M is a cache hit of an S object; M loss = cache miss.

There is exactly one durability class, `s3-sync` (D3 on ack). `replica-durable` and `node-durable` do not appear in
the API. `volume.barrier()` returns `{level:'s3-durable', path:'sync', hosts_flushed:[...]}`. This is honest and it is
what ships today; it just is not *labelled* today.

---

## 5. Recovery from complete, unrecoverable loss of midday, both halves

**Under A / A+ (recommended):**
- Metadata: unaffected (P). Objects: unaffected (S). Procedure: none for data. If A+ is deployed, set the forwarder's
  accelerator endpoint to "none" (or it auto-bypasses on probe failure) and continue. Lost: **nothing** acknowledged.
  Provable in one step: `mdadm --fail` / power off midday during a running write workload, then `juicefs fsck` over the
  cell reports 0 lost objects.

**Under I (NFS) with `sync` export and `--writeback` off:** metadata P unaffected; objects S unaffected; procedure:
mount JuiceFS on any host (or a new midday), re-export, remount clients. Lost: NFS WRITEs not yet COMMITted (never
acknowledged to the guest as `close()`). With `async` or `--writeback`: lost = staged-but-not-uploaded blocks whose
slices *are already committed in P*; enumerate with `juicefs fsck` (HEAD per block), no repair exists; customers learn
via the per-volume fsck report; those files must be deleted or truncated by the customer.

**Under B (ADR-001):** metadata P unaffected. Objects: everything shipped is in S; everything unshipped is gone.
Procedure: (1) CP marks cell degraded, forwarders are already write-through; (2) `juicefs config META --bucket` to the
real S3 endpoint (or a new node once it exists) and rolling remount; (3) for every volume in the cell run
`juicefs fsck --path /orgs/<org>/volumes/<vol>` (HEAD per block; hours per large volume, F-4) and attach the `integrity`
list; (4) nothing repairs the metadata: files referencing lost blocks return `EIO` on those ranges until the customer
deletes them. **Exactly which acknowledged writes are lost:** every PUT the store acked (ledger `put`) without a
`shipped` entry, i.e. the last 0-120 s of ingest (F-4), plus anything referenced by an in-flight compaction. How the
customer learns: only from the fsck report, which is only complete after the O(blocks) HEAD sweep. The ledger that knew
the exact set died with the node. This cannot be made provable on the available hardware without first fixing F-4.

Metadata loss (P) is the *other* half and is common to all options: managed Postgres backups/PITR plus JuiceFS
`--backup-meta` hourly dumps in S3 (`meta/dump-*.json.gz`), restored with `juicefs load`. After such a restore the
slice counter regresses (F-3): under A this only creates orphans that `gc` collects (S3 overwrite makes the newest bytes
win); under B it can serve wrong bytes. So the recovery story of the current design survives a metadata restore; the
ADR's does not.

---

## 6. Latency claims: what is struck, and the benchmark that would substantiate anything

Struck as UNMEASURED: "LAN PUT ~1-3 ms per 4 MiB block", "50-150 ms to S3", "`npm install`-class workloads go from
minutes to seconds", "RPO target <5 s", "ship lag under 5 s", "cold read latency 5 (LAN)", every row of ADR 1.2 row 1-2,
and section F-2/F-4 numbers of this document that are labelled as such.

Benchmark (all on em-trusting-jang, which already has JuiceFS mounted and 482 G free; a *separate* test filesystem in
`platinum-storage-bench-disposable`; each run 5x, report p50/p99 and wall time):

1. Workloads: (a) `npm install` of a fixed lockfile (~40k files); (b) `git clone` + `git checkout` of a fixed repo;
   (c) fio: 4 KiB and 128 KiB `write+fsync` per file, 1/8/32 jobs; (d) 4 MiB sequential write, 1 GiB.
2. Configurations, identical mount flags otherwise (`--writeback` off, cache 4 GiB, attr/entry 1 s):
   - C0: today (objects -> Scaleway S3).
   - C1: same filesystem with `--storage file --bucket /nvme/bench` (objects on local NVMe). This isolates the
     metadata cost: C1 is the *floor* any object tier can reach.
   - C2: C0 + `--writeback` (staged on NVMe, upload async). Zero-code upper bound of the store agent's ack-latency gain.
   - C3 (optional): `--storage s3` pointing at a local Garage/versitygw on the same host. The custom store agent
     cannot beat this.
3. Equal-durability comparison: for C2/C3 also measure **time-to-`s3-durable`** = time until the last staged/local
   block is confirmed in S3 (`juicefs_staging_blocks == 0` metric for C2; a HEAD sweep for C3). Report it next to C0's
   `close()` time. If C2's ack time is 5x better but its time-to-durable equals C0, the "win" is an accounting change.
4. Raw S3 numbers from the same host: PUT/GET/HEAD latency for 4 KiB, 128 KiB, 4 MiB objects, 1/16/64-way parallel, and
   sustained PUT throughput for 10 min (this bounds the ship rate in F-4).
5. Decision rule: proceed with any write-back tier only if (C0 - C2) on workloads (a)/(b) is > 40% of C0 wall time
   *and* C1 shows the metadata floor is below half of C0. Otherwise the money is in the metadata path, not the object
   path, and no object tier will be felt by customers.

---

## 7. Compute-host caches stay bounded under every option

Bound today: `PT_JUICEFS_CACHE_SIZE_MIB=4096` per host, enforced by the JuiceFS client's own LRU on `--cache-size`, plus
`--free-space-ratio 0.1` (JuiceFS stops caching and evicts when host free space drops below 10%). The env validator
refuses values above 4096 (`apply-host-juicefs-env.sh:54`), so the bound cannot drift upward by accident. This
requirement is **already satisfied** and is not an argument for any new tier.

Per option: A/A+/B/C/D: unchanged (4 GiB, same enforcement); the ADR's 32 GiB is a raise and should be struck.
I (NFS): no JuiceFS cache on compute hosts at all; the bound is the kernel page cache (RAM, reclaimable) unless
`fsc`/cachefilesd is enabled, in which case `brun/bcull/bstop` in `cachefilesd.conf` bound it.
H (rclone): unchanged on compute hosts; the cache on midday is `--vfs-cache-max-size`.

---

## 8. Horizontal scalability: the only acceptable proof is a runnable sequence

Under A/A+ the storage node is a cache: "add a node" = point forwarders at it; "kill it" = nothing happens. Compute
scale-out is already proven in production (five prod hosts). Provable today with the existing hardware:
kill midday under load -> zero `EIO`s, zero lost objects (`fsck`).

Under B/C/D the claim "add cells" requires this sequence, which needs **two** storage nodes; the only candidate for
the second is jang, which is a compute host, the regional L2 cache node, and serves another rig. So it is demonstrable
only by borrowing jang and disrupting the other rig, and the result is a 2-node test of a 1-node production. Sequence:

1. Enrol node N1 (midday) as cell-a primary; enrol N2 (jang) as cell-b primary. Create 20 volumes with placement
   balanced by fill ratio; assert `volumes.cell_id` split and both nodes report `head_seq` advancing.
2. Run the section 6 workload on 10 sandboxes across both cells for 10 min; record `unshipped_bytes`, `ship_lag_s`.
3. Drain N1 (`draining`): assert forwarders flip cell-a to write-through within 10 s, `unshipped_bytes` monotonically
   falls to 0, promotion to N2 at epoch+1 succeeds, N1 goes `disabled`. Assert no `EIO` in any guest during drain.
4. Kill N2 (power off) while cell-b has a non-zero unshipped set. Assert: forwarders flip within 10 s; barriers in
   flight fail `store_epoch_changed`; the `integrity` list produced by fsck equals the ledger's unshipped set
   captured just before the kill (this is the F-4 test; it fails as designed today because the ledger is gone).
5. Bring N2 back with disks intact: assert the grant is re-issued at the same epoch, the shipper drains, the `EIO`s
   heal, and no object in S3 was overwritten (compare ETags before/after).
6. Duplicate-ownership test: pause N2's heartbeat for 40 s (grant expiry), promote N3 (a third node, which does not
   exist), resume N2: assert N2 refuses PUT/DELETE at the old epoch and never issues an S3 DELETE. **Cannot be run on the
   available hardware.**

If steps 4-6 cannot be run, horizontal scalability and fencing may not be claimed. Under A/A+ nothing in this list is
needed because nothing is owned.

---

## 9. The smaller design: same customer-visible product, no new failure domain

Customer sees exactly what ADR 4 promises: ONE "Volume" (name + capacity GiB, default 5, admin-editable, audited),
`kind` badges for legacy local/object volumes, an explicit opt-in verified reversible migration from local, and
`volume.barrier()` with an honest receipt. Nothing in the data path changes.

**Phase 0 (1-2 days): measure.** Section 6 benchmark. Publish the numbers in `reports/`.

**Phase 1 (the product; CP + patched runtime only):**
- Migration 0103 (expand-only): `volumes.durability_class` (nullable, backfilled `'s3-sync'` for juicefs,
  `'host-local'` for local), `volume_barriers`. No `storage_nodes`, no `volume_cells`, no `cell_id`.
- `limits.volume_capacity_default_gib` = 5 in `app_config` via the existing `PUT /internal/admin/config/:key` pattern;
  enforcement at create and resize-up only (ADR 6.3 verbatim, it is correct as written).
- `POST /v1/volumes` unified default behind `Platinum-Version: 2026-10` + `volumes.unified_default_after` (ADR 4.2
   verbatim). Dashboard modal: Name + GiB.
- `POST /v1/volumes/:id/barriers`: step 1 of ADR 3.2 only (`flush-subtree` via `juicefs platinum-control` on every RW
  host, through the existing async operation model). Because `--writeback` is off, when every flush returns the volume
  is `s3-durable`; the receipt says `{level:'s3-durable', path:'sync'}`. No watermark, no epoch, no ledger. The new
  runtime op is the *only* data-plane code in Phase 1.
- `POST /v1/volumes/:id/migrate` for local -> Volume: ADR 4.3 verbatim (loop-mount RO, rsync, SHA-256 manifest,
  barrier, reversible). Runs on the pinned host with existing machinery.
- `volumeAttachmentConsistency()` gains `durability:{class:'s3-sync', barrier_supported:true}`; docs get ADR 3.3
  verbatim (it is correct and already true).
- Public read model `kind` / `placement` / `capacity` (ADR 4.1 verbatim).

**Phase 1b (optional, disposable, only if Phase 0 shows cold reads matter): midday as a GET-only accelerator.**
A read-through cache for `GetObject`/`HeadObject` keyed by `(bucket, key, range)`, populated from Scaleway on miss, LRU
by size, bound at 600 GiB, on the private network with mTLS. PUT/DELETE/LIST pass through *synchronously* to Scaleway
(the accelerator invalidates on DELETE and never acks a PUT before Scaleway does). Compute hosts reach it via a
forwarder that is a plain two-upstream HTTP proxy: GET -> accelerator (probe-gated, fail-fast) else S3; everything else
-> S3. Since it holds no authoritative state: no ledger, no epochs, no grants, no eviction rules beyond LRU, no
`fsck` involvement. Kill-test: power off midday under load, zero `EIO`, zero lost objects. Estimated code: the GET path
of `cell_s3_forward.go` plus an on-disk LRU (`internal/cas/materialize.go` shape), ~1-1.5k lines; or nginx
`proxy_cache` + `slice` with a re-signing sidecar and ~0 Go.

**Phase 2 gate (not v1):** a write-back tier is reconsidered only when all three hold: Phase 0 shows the object PUT is
the customer-felt cost; a second storage node exists so `replica-durable` is real; and the tier is an existing S3 server
(versitygw or Garage with fsync on) plus a Platinum shipper whose ledger is shipped *before* the data (F-4) and whose
fencing persists `max_epoch_seen` (F-5). Even then it ships as an *opt-in* class, never the default.

What this gives up versus ADR-001: nothing customer-visible in v1 except a write-latency improvement that has not been
shown to exist. What it keeps: midday loss = zero data loss, one durability class that is true, the entire recovery
subsystem unchanged, and about 8-15k lines of unwritten agent/forwarder/ledger/shipper/fencing code.

---

## 10. Verdict

**DO NOT BUILD (ADR-001 as proposed). PROPOSE THIS INSTEAD: section 9.**

Reasons, in order: (1) it introduces a single point of permanent data loss where today there is none, and makes the
weaker guarantee the product default (F-1); (2) the gain it buys is unmeasured and structurally capped by the untouched
metadata path (F-2); (3) its fencing premise (immutable keys) is false after any metadata restore, producing silent wrong
bytes (F-3); (4) the lost set after node loss is neither bounded to 5 s nor enumerable without the node (F-4); (5) the
rung that would make "durable" honest (`replica-durable`) cannot be built or tested on the available hardware (section
8). If a write-back tier is ever justified by measurement and a second node, use an existing S3 server plus a
Platinum shipper (section 3, rank 3), never a from-scratch object store, and never as the default class.

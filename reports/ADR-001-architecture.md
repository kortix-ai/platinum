# ADR-001: Unified Volumes architecture

Status: DECIDED (lead architect, 2026-09-19). Ground truth: `reports/ARCH-CONTEXT.md`, `reports/lix-readiness.md`.
Verification of JuiceFS CE 1.4 claims below was done against juicefs.com/docs/community (cache, command reference,
object-storage reference, io_processing), juicefs.com/en/pricing (edition comparison) and github.com/juicedata/juicefs
releases on 2026-09-19. MinIO status verified against its archived GitHub repository and 2026 coverage.

## 0. The decision in one paragraph

Platinum keeps **JuiceFS CE 1.4.1 (the already-patched Platinum runtime)** as the filesystem, the metadata engine (managed
Postgres, in-region) and the entire ~80k-line CP + host-agent volume implementation. What changes is **where the object
bytes land first**: each JuiceFS filesystem ("cell") gets its object endpoint moved from Scaleway S3 to a Platinum-owned
**Store agent** running on a dedicated storage node, which acks a PUT after an `fsync` on its RAID1 NVMe, keeps an
append-only **ship ledger**, and ships every object to Scaleway S3 asynchronously. Compute hosts talk to it through a
**loopback S3 forwarder inside the host-agent** (the write-gateway pattern) that adds epoch-fenced routing and a
degraded-mode fall-through straight to S3. Compute hosts keep only a bounded JuiceFS block cache. **Lix has no role in
v1.** History, checkpoints, branches and merges come from what already ships: JuiceFS git workspaces and metadata-only
volume snapshots (`juicefs clone`). The customer sees ONE "Volume" (name + capacity, GiB) and one new primitive,
**`volume.barrier()`**, which returns a receipt naming exactly which durability rung the volume's acknowledged writes
have reached.

---

## 1. The data path (DECISION: option (a), Platinum-owned object tier; MinIO rejected)

### 1.1 Verified JuiceFS CE facts the decision rests on

| Claim | Verdict | Evidence |
|---|---|---|
| Distributed cache / `--cache-group` in CE | **Enterprise/Cloud only.** | juicefs.com/en/pricing comparison table: "Distributed Data Cache" and "Independent Cache Cluster" are Cloud Service + Enterprise only; the CE cache guide never mentions cache groups; the only `--cache-group` doc is under `/docs/cloud/`. |
| Multiple object stores per filesystem in CE | **No.** One `--storage`/`--bucket`. `--shards 0..256` hashes objects by name across `bucket-%d` of the *same* store, is **fixed at format time**, cannot be changed, no rebalancing. | CE "How to set up object storage": "set at the time of creation and cannot be modified after creation". |
| Re-pointing the object store after format | **Yes**, `juicefs config META --storage/--bucket/--access-key/--secret-key`; clients pick it up on remount. | CE command reference. |
| Client write-back | `--writeback` exists (default off) but staged data is invisible to other clients until uploaded and is **lost if the client cache dir is lost**. | CE cache guide. Platinum's mount script (`infra/scripts/juicefs-mount.sh`) deliberately does NOT pass `--writeback`. |
| Write path | 64 MiB chunk / slice / 4 MiB block; blocks are uploaded on close, fsync, slice-full or buffer age; **metadata is committed after the upload succeeds**. Objects are immutable once written (new slices get new ids). | CE internals/io_processing. |
| Consistency | Close-to-open; `--attr-cache/--entry-cache/--dir-entry-cache` default 1 s; `--open-cache` 0. Platinum mounts with exactly those. | CE cache guide (metadata cache). |
| `juicefs clone` | Metadata-only copy of a subtree, "extremely fast". | CE command reference. |
| NFS export command in CE | **None.** Only `juicefs gateway` (S3) and `juicefs webdav`. | CE command reference. |
| 1.4.0 additions | Storage classes/tiers (single store), user/group quotas, resumable `sync`, `--writeback-threshold-size`, `--max-downloads`, batch clone. Nothing that adds a second store or a CE cache cluster. | GitHub release v1.4.0 (2024-07-06). |
| MinIO community edition | Source-only since Oct 2025, "no longer maintained" and **repository archived Feb 2026**, no security patches. | github.com/minio/minio; 2026 coverage. |

### 1.2 Scoring

Scale: 1 (bad) to 5 (good). "Code survives" = fraction of the existing ~20.7k CP TS + ~61k host-agent Go volume code that is untouched.

| | (a) JuiceFS + object tier on storage nodes, S3 async | (b) JuiceFS + shared chunk-cache tier | (c) Storage node runs JuiceFS, NFSv4.2 to hosts, virtio-fs re-export | (d) Replace JuiceFS (CephFS / SeaweedFS mount / NFS-only Ganesha) |
|---|---|---|---|---|
| Write latency (close/fsync) | **5** LAN PUT ~1-3 ms per 4 MiB block vs 50-150 ms to S3; `npm install`-class workloads go from minutes to seconds | 2 write-through keeps S3 in the sync path; no write win. Write-back in a "cache" is option (a) by another name | 2 two hops (NFS RPC + JuiceFS meta), every metadata op crosses the LAN | 3-4 CephFS good, but needs 3+ nodes we do not have; Ganesha single node |
| Cold read latency | 5 LAN | 5 LAN | 3 | 4 |
| Compute-host disk pressure | **5** bounded block cache (32 GiB target), nothing else | 5 | 5 (NFS client page cache only) | 4-5 |
| Failure domains | 3 storage node loss = unshipped window lost (RPO = ship lag, target <5 s) + degraded write-through mode keeps writes flowing; RAID1 covers disk loss | 4 node loss = cache loss only | 1 storage node = SPOF for every attachment's I/O path; no degraded mode | 2-3 |
| Horizontal scale | 4 add cells (filesystem + storage node); no cross-node rebalancing inside a cell (CE limit, stated in section 5) | 4 | 2 one FUSE daemon on the storage node funnels all cells' traffic | 3 |
| Operational complexity | 3 one new Go agent (Store agent) built from existing CAS/write-gateway code; no third-party object server | 3 same agent minus ledger | 2 kernel nfsd over FUSE is unsupported by JuiceFS, fragile file handles, re-homes the whole recovery subsystem | 1 |
| Existing code survives | **~100%** CP untouched; host-agent gains a forwarder; infra gains a mount flag and a cell concept | ~100% | ~40% (all host-local confinement/recovery/quota code assumes a local JuiceFS client) | <5% |
| Meets the brief's goal (hot working set off compute disks, fast) | **Yes** | Reads only | Partly | Maybe, at rewrite cost |

**Decision: (a).** The single largest sandbox pain (write-heavy dev workloads paying S3 round trips on every `close()`)
is only fixed by putting a durable LAN tier in the object write path, and write-back belongs in the *store*, not in the
JuiceFS client, because (i) client `--writeback` staging is invisible to other hosts and dies with the host, and (ii) a
store-side ledger is what makes an honest durability receipt possible.

**Why not MinIO/SeaweedFS/Garage as that tier.** MinIO is archived (no security patches; a new production dependency
on it is indefensible). Garage has no bucket versioning and no replication to an external S3, so the S3 tier would be a
second home-grown shipper anyway. SeaweedFS is four daemons (master/volume/filer/s3) whose remote-sync is designed for
"mounted remote buckets" and has an open correctness issue (#11139) in exactly the async-to-S3 path we would rely on.
Against that, Platinum already owns production code for every piece of a narrow S3-subset store: a SigV4-verifying
loopback S3 reverse proxy (`shared_volume_write_gateway.go`), an on-disk chunk store with S3 upload and manifests
(`internal/cas/upload.go`, `materialize.go`, `warmer.go`), and a node enrollment/heartbeat/grant blueprint
(`cache_nodes`, `cmd/cache-agent`, `cacheConfinement.ts`). The Store agent is a recombination of those, not new
territory. JuiceFS needs only 8 S3 operations: HeadBucket, PutObject, GetObject (with Range), HeadObject,
DeleteObject/DeleteObjects, ListObjectsV2, and multipart (Create/Upload/Complete) for `juicefs sync`.

### 1.3 The path, end to end

```
guest  write()/close()/fsync()  ── virtio-fs (cache=auto, --xattr) ──▶ virtiofsd (per attachment, chroot sandbox)
  ──▶ bind export of /orgs/<org>/volumes/<vol>/live (fd-pinned)
  ──▶ host JuiceFS client (patched runtime, --writeback OFF, cache-size 32 GiB, attr/entry 1 s, open-cache 0)
        ├── metadata: managed Postgres (in-region), unchanged
        └── objects:  http://127.0.0.1:18048/<cell-bucket>   ◀── NEW: loopback "object forwarder" in host-agent
                         │  routes by cell → {storage node endpoint, epoch}; mTLS; degraded fall-through
                         ▼
               Store agent on storage node (private network, mTLS, bound to private IP only)
                  ├── objects/<fanout>/<key>  (fsync before 200 OK; RAID1 NVMe)
                  ├── ledger (append-only, seq-numbered: put/delete/shipped)
                  └── shipper → Scaleway S3 bucket/prefix of the cell (PUT, ETag-verified, idempotent)
```

Mount changes on compute hosts (all via `infra/scripts/juicefs-mount.sh` + `env.sh`; nothing in the CP):
`juicefs config META --bucket http://127.0.0.1:18048/<bucket>` once per cell (object store type stays `s3`, so no
data migration: objects that only exist in Scaleway are fetched through the forwarder's fall-through and filled into
the node), `PT_JUICEFS_CACHE_SIZE_MIB` lowered to 32 GiB (`--free-space-ratio` unchanged). Remount is rolling per
host using the existing attachment relocation machinery (`juicefsAttachmentRelocationSafety.ts`).

Forwarder rules (host-agent, `cmd/host-agent/juicefs_object_forwarder.go`, new):
- PUT → primary store agent of the cell; on 2xx return 2xx. If the store is unhealthy (3 failed probes / 10 s) or
  returns 507 (fill ceiling), the forwarder enters **degraded write-through**: PUT goes straight to Scaleway S3 and is
  acked only after S3 acks. Writes never stall on a dead storage node; they only get slower.
- GET/HEAD → store agent; on miss (404) or unhealthy → Scaleway S3, and (when healthy) an async fill to the node.
- DELETE → store agent (which ledgers it and forwards to S3 after any pending ship of that key is cancelled); when
  degraded → Scaleway S3 directly and a tombstone is queued for the node.
- LIST → merged view: store ledger keys ∪ S3 listing (needed by `juicefs gc/fsck/destroy`, which are ops-only).
- Every request carries `X-Pt-Cell-Epoch`; the store agent rejects an epoch newer than its grant (it has been fenced)
  and the forwarder treats an `epoch_stale` reply as "re-fetch routing from the CP".

Store agent (`hosts/store-agent`, new Go binary, mirrors `cmd/cache-agent` enrollment):
- PUT: write to `objects/tmp`, `fsync`, rename into place, append `put(seq,key,size,sha256)` to the ledger, `fsync`
  ledger, then 200. Store-side SHA-256 is compared to the shipper's ETag/checksum on upload; mismatch = alert + re-read.
- Shipper: N workers (default 16), oldest-seq first, PUT to `s3://<bucket>/<prefix>/<key>`; on 200 with matching
  checksum append `shipped(seq)`. Idempotent by construction (JuiceFS keys are immutable content).
- `shipped_through`: the highest seq such that every put with seq ≤ it is shipped. This is the durability watermark
  the barrier reads.
- Eviction: only `shipped` objects are evictable (LRU by last read), triggered above 80% of the data budget; hard stop
  (507 to PUT) at 95%. Unshipped bytes are never evicted.
- No JuiceFS metadata lives on the node. `--backup-meta` dumps (hourly) are just objects and get shipped like any other.

Client cache: stays exactly as today's semantics (`--writeback` off). Cross-host readers of a freshly closed file read
the block from the store agent (node-durable), never from another host's staging dir, so the CE writeback caveat
("reads from other nodes result in I/O error until upload") does not apply.

---

## 2. Lix (DECISION: no role in v1)

Lix is not used anywhere in v1: not as a filesystem (Role A blocker), not as the durable tier (Role C blocker), and not
as a history sidecar (Role B), because Role B's one hard requirement for this product, a durable-capture receipt, does
not exist ("A partial replica has no public API to await server confirmation"), and its LWW / "may discard" conflict
rule contradicts the durability contract in section 3.

What provides the brief's asks instead, all already shipped:

| Ask | Provided by | Notes |
|---|---|---|
| Checkpoints of a volume | `POST /v1/volumes/:id/snapshots` (JuiceFS `clone`, metadata-only, immutable generation, `logicalBytes` accounted) | Crash-consistent point-in-time. Made app-consistent by calling `barrier()` first (section 3). |
| Restore | `POST .../snapshots/:id/restore` (fork-only today) | Unchanged. |
| Branches / merges / history for repos | JuiceFS git workspaces (`/v1/volumes/:id/git/workspaces`, `checkpoints`, `restore`, `merge`, `log`, `diff`, `branches`) | Real git semantics, real conflict handling, no LWW. |
| Row-level diff of structured files | **Not provided in v1.** | The only credible future Lix slot. Re-evaluate when Lix has (1) a public server-ack API, (2) a wire protocol stable for ≥2 quarters, (3) an HTTP/Go surface we can gate behind our own tenancy. The adapter would then be a read-only `FilesystemStorage` mirror of a *snapshot generation* (never of `/live`) on the storage node, with Platinum's snapshot id as the generation marker. |

---

## 3. Consistency and durability contract

### 3.1 The ladder (names are customer-observable; each state implies the ones above it)

| # | State name | Meaning | Survives |
|---|---|---|---|
| D0 | `guest-cached` | `write()` returned inside the sandbox; bytes are in the guest page cache (virtio-fs `cache=auto`). | Nothing. Lost on guest crash, VM kill, or host crash. |
| D1 | `node-durable` | The guest closed/fsynced the file; the host JuiceFS client uploaded the 4 MiB blocks to the cell's store agent, which fsynced them to RAID1 NVMe, and committed the metadata to Postgres. **This is the state every acknowledged `close()`/`fsync()` reaches.** | Guest crash, compute-host crash, a single NVMe failure on the storage node. NOT storage-node loss. |
| D2 | `replica-durable` | Blocks present on N≥2 storage nodes of the cell. | Storage node loss. **Not available in v1 (N=1); reported as `unavailable`, never faked.** |
| D3 | `s3-durable` | The store agent's ledger has `shipped` for every object referenced by the volume's metadata as of the barrier; metadata is in managed Postgres. | Storage node loss, region-internal disasters covered by Scaleway S3's durability. |
| V1 | `visible-in-other-sandboxes` | Close-to-open: any sandbox on any host that `open()`s the file after the writer's `close()` sees the new content, subject to ≤1 s kernel attr/entry cache. Implied by D1 (+ ≤1 s). | |
| V2 | `visible-to-api` | `GET /v1/volumes/:id/files/...` and downloads read through a JuiceFS client and therefore see exactly V1. | |

Hard statements that go into the docs verbatim:
- Every acknowledged close/fsync is `node-durable`. Nothing is `s3-durable` until a barrier (or the ship lag, target
  under 5 s, bounded by `store.ship_max_lag_s`) says so.
- A **repository commit receipt (git workspace checkpoint) is NOT capture of every filesystem write.** It captures the
  tracked tree of that workspace at that commit. Untracked files, files outside the workspace, and open unflushed writes
  are not in it. Only `barrier()` speaks about the whole volume.
- A volume snapshot is crash-consistent unless a barrier was acknowledged first.

### 3.2 The barrier primitive

`POST /v1/volumes/:id/barriers` → `202 {barrier_id, operation_id, state: 'flushing'}`; `GET /v1/volumes/:id/barriers/:barrier_id`.
SDK: `volume.barrier(level='s3-durable', timeout=...)`.

What it waits for, in order:
1. **Flush.** The CP issues a host command to every host holding a live RW attachment of the volume (existing
   `juicefs_volume_operations` async model, 202 + `operation_id` + caller `idempotency-key`). The host-agent calls the
   patched runtime's control socket (already exists: `juicefs platinum-control`) with a new op `flush-subtree(path)`
   that flushes and fsyncs every open writer under `/orgs/<org>/volumes/<vol>/live` and returns after their metadata
   commits. Guests are NOT asked to do anything: bytes still only in a guest page cache are D0 by definition and are
   out of scope; the docs say "call `fsync` or close the file before a barrier if you need it included".
2. **Watermark.** After all flushes return, the CP reads `shipped_through` and `head_seq` from the cell's store agent.
   Every object of the barrier has `seq ≤ head_seq` (JuiceFS commits metadata only after the upload returned, and the
   store acks only after ledgering). The barrier records `target_seq = head_seq` and `store_epoch`.
3. **Ship.** State becomes `node-durable` immediately after step 1; `s3-durable` when `shipped_through ≥ target_seq`
   under the same `store_epoch`. If the cell is in degraded write-through mode, step 3 is trivially satisfied for the
   flushed writes and the barrier states so (`path: 'write-through'`).

Identity and idempotency: barrier ids are `bar_<ulid>`; the caller's `idempotency-key` maps to one barrier for 24 h;
`target_seq` is monotonic per cell, so any later barrier that reaches `s3-durable` implies every earlier one did.
The barrier row is durable in the CP before 202 is returned and is re-driven by the existing operation recovery
(`juicefsOperationRecovery.ts`) across CP restarts; a host restart re-runs step 1 (flush is idempotent).

Other writers: writes that were acknowledged before step 1 returned on their host are covered; writes after are not,
and may or may not be included. The barrier never blocks other writers (no write lock is taken; `write_locked` and the
snapshot barrier stay separate primitives).

Failure: if the cell's `store_epoch` changes before `s3-durable`, the barrier ends `failed{reason:'store_epoch_changed'}`
and the volume gets an `integrity` warning listing files whose blocks are unresolvable (`juicefs fsck --path`), because
those bytes are genuinely gone. It never reports success it cannot prove.

### 3.3 What the product must NOT claim (goes into `volumeAttachmentConsistency()` and the docs)

- No advisory locks across sandboxes (`flock`/`fcntl` are dropped at the virtio-fs re-export; verified, documented).
  Therefore **no PostgreSQL, MySQL, SQLite-in-WAL-mode, LevelDB/RocksDB, or any lockfile-protected data directory on a
  shared Volume with more than one attachment**, and no "safe" single-writer claim either unless the customer enforces
  one attachment. Legacy Local Volumes (virtio-blk ext4) remain the answer for databases and are labelled as such.
- No atomic append, no byte-range write atomicity, no `mmap` coherence between sandboxes, no O_DIRECT semantics.
- No read-your-writes across sandboxes inside the 1 s metadata cache window.
- No synchronous S3 durability on `close()` (D1 ≠ D3). No `replica-durable` in v1.
- No app-consistent snapshots without a barrier; no volume bytes inside sandbox snapshots/backups (unchanged).
- No cross-cell volume moves without an explicit copy operation (section 5).

---

## 4. One customer-facing "Volume"

### 4.1 Public model

`POST /v1/volumes {name, size_gb?}` creates a Volume: `type='shared'`, `driver='juicefs'`, `cell_id=<default cell>`,
`durability_class='node-writeback'`. The dashboard create modal has two fields: Name and Capacity (GiB, default 5,
max = effective org max). No type card, no backend selector, no placement selector (hard constraint D).

Public read model gains (expand-only, additive JSON):
```
kind:        'volume' | 'local-legacy' | 'shared-object-legacy'
placement:   { pinned: bool, host_id?: string }         // true only for local-legacy
durability:  { class: 'node-writeback'|'s3-sync'|'host-local', barrier_supported: bool }
capacity:    { gib: number, bytes: number }
```

### 4.2 Not changing anything silently (the compatibility model)

| Existing thing | What happens | Guarantee preserved by |
|---|---|---|
| `volumes.type` / `driver` columns and CHECKs | Untouched. New columns: `cell_id`, `durability_class` (nullable, backfilled by kind), added in migration 0103 via drizzle-kit, expand-only. | Cardinal rules 3-5. |
| API `type` parameter | Still accepted. Omitted `type` keeps today's default (`local`) for any request **without** the new `Platinum-Version: 2026-10` header; requests carrying the header (new SDK/CLI/dashboard) get a unified Volume. The old default is deprecated with a dated flip announced in the changelog, controlled by `volumes.unified_default_after` (app_config). | No existing script changes behaviour on deploy day. |
| Legacy Local Volumes | Keep virtio-blk ext4, host pin, no resize/files/usage. Listed in the same list with a "Pinned to host" badge and `kind:'local-legacy'`. Creation stays API-only (`type:'local'`) and admin-toggleable (`volumes.local_create_enabled`, default true). | Existing `sandboxes.ts:3037` pin logic untouched. |
| Legacy shared `object_fuse` | Read-only badge, same migrate path. | Unchanged. |
| Existing JuiceFS shared volumes | Stay in the legacy cell whose durability class is `s3-sync` (forwarder runs in write-through for that cell: same durability as today, faster cold reads). They do not become write-back unless migrated. | No durability change without opt-in. |
| `volumeAttachmentConsistency()` | Same object for `juicefs`, plus `durability` block. | Additive. |

Placement pinning is handled by the existing scheduler outcome: attaching a `local-legacy` volume from a sandbox on
another host returns today's error, now with `hint: 'migrate'` and a dashboard action.

### 4.3 Migration story (explicit, opt-in, reversible)

`POST /v1/volumes/:id/migrate {target_kind:'volume', name?}` → `202 {migration_id}`. Preconditions: source has no
live attachment (or `force_detach:true`, which detaches with the existing checkpoint quiesce). Steps, all resumable
through the operation model:
1. Create target Volume in the default cell with `size_gb = max(source.size_gb, default)`; source becomes
   `write_locked` (existing column) with `migration_id` recorded.
2. Host-agent on the pinned host loop-mounts the ext4 image read-only (existing `mount -o loop,nosuid,nodev,noexec`
   path) and copies into the target's `/live` (rsync -aHAX, xattrs on, symlinks preserved); for `object_fuse` sources
   the rclone RO mount is the source.
3. Verify: file count, byte total, and a full SHA-256 manifest written to the target as `.platinum/migration-<id>.json`;
   any mismatch → `failed`, target deleted, source unlocked.
4. `barrier(level='s3-durable')` on the target; only then `state='ready'`. Source stays read-only and intact.
5. Reversible: `POST /v1/migrations/:id/rollback` (any time before the customer deletes the source) unlocks the source
   and deletes the target. Nothing is automatic; the source is never deleted by the migration.

Sandboxes attached to the old volume are not rewired; the customer attaches the new Volume (mount path can be the same).

---

## 5. Storage-node placement, replication, fencing

### 5.1 Cells (the unit of placement)

A **cell** = one JuiceFS filesystem (uuid, meta database) + one primary storage node (+ replica nodes in v2) + one
Scaleway bucket/prefix + a durability class. Tables (migration 0103, expand-only):
`storage_nodes` (mirror of `cache_nodes`: id, label, region, private endpoint, state `registering|ready|draining|disabled`,
capacity_bytes, used_bytes, unshipped_bytes, head_seq, shipped_through, last_heartbeat, agent_version),
`storage_node_bootstrap_tokens` (`stok_`, discovery → inventory → admin disk plan → install → register, exactly the
cache-node flow), `volume_cells` (id, region, filesystem_uuid, bucket, prefix, durability_class, logical_capacity_gib,
state, primary_node_id, epoch), and `volumes.cell_id`.

- **A volume lives in exactly one cell and therefore on exactly one storage node. A volume never spans nodes.** This is
  a CE consequence: one object store per filesystem, `--shards` fixed at format with no rebalancing. Spreading a
  volume's blocks across nodes via `--shards` was rejected because every node loss would then wound every volume.
- Placement at create: cells in the org's region with `state='ready'`, `sum(volume quotas + snapshot reservations) +
  size ≤ logical_capacity_gib`, primary node not `draining`; choose the lowest fill ratio. `cell_id` is immutable
  except through an explicit cross-cell copy (`juicefs sync` between filesystems, offline, same shape as 4.3).
- Hosts mount every cell of their region under `PT_JUICEFS_MOUNT_ROOT/<cell>`; `hosts.juicefsConfigFingerprint` becomes
  a set (one fingerprint per mounted cell) and `hostSupportsJuicefs()` checks the volume's cell. With today's hardware
  there are exactly two cells: `legacy` (existing filesystem, `s3-sync`) and `cell-a` (new filesystem on
  midday-hot-storage, `node-writeback`).

### 5.2 Replication policy

- v1: **N=1** node per cell + RAID1 on the node + async ship to S3. RPO on node loss = ship lag (target <5 s; alert at
  `store.ship_max_lag_s`=30). RTO = time to promote (5.4).
- v2 (when a second EM node exists, e.g. jang temporarily): store-agent replica set; PUT acked after primary fsync AND
  one replica fsync (`replica-durable`); replica pulls the ledger stream. Designed for, not built.
- JuiceFS metadata is never on a storage node (managed Postgres with its own HA).

### 5.3 Ownership, leases, epochs, fencing

- The CP is the sole authority for `(cell → primary_node, epoch)`. The primary holds a **grant** (signed by the CP's
  grant signer, the same mechanism as cache-node grants) with `cell_id`, `epoch`, `valid_until` (30 s, renewed on the
  5 s heartbeat). A store agent without a valid grant serves nothing (503 `no_grant`); after grant expiry it stops
  accepting PUT/DELETE, keeps serving GET for 60 s (read-only grace), then stops.
- Forwarders learn `(endpoint, epoch)` from the host heartbeat response and stamp `X-Pt-Cell-Epoch`. The store agent
  rejects requests whose epoch is **newer** than its grant (it has been superseded) and the forwarder re-routes; it also
  rejects **older** epochs (stale forwarder) with `epoch_stale`.
- Stale-owner writes are structurally harmless at the object level because JuiceFS keys are immutable content: a
  recovered old primary can never overwrite a newer object with older bytes. The two things it must not do are
  fenced explicitly: it may drain its ship queue **PUT-only** to S3 (leaked orphans are collected by `juicefs gc`),
  and it may **never issue a DELETE to S3** without a fresh grant check (`delete_requires_epoch=current`).
- Epoch is incremented by every promotion, demotion, or admin re-enrol; barriers record it (3.2).

### 5.4 Drain, migration, removal, and node loss

- **Drain** (planned): admin sets node `draining`; forwarders switch the cell to degraded write-through (PUT → S3) so
  `unshipped_bytes` can only fall; when `shipped_through == head_seq`, the CP promotes the replacement (epoch+1), which
  starts cold and fills from S3 on demand; the old node goes `disabled` and can be wiped.
- **Unplanned loss**: health probe fails → forwarders enter degraded write-through within 10 s (writes continue at S3
  latency; reads of shipped objects fall through; reads of unshipped objects EIO for exactly those files). CP raises
  `cell.degraded`. Recovery paths: (a) node returns with intact disks → grant re-issued at the SAME epoch (ledger
  intact, shipper resumes), no data loss; (b) node is gone → admin promotes a new node (epoch+1), CP runs
  `juicefs fsck` per affected volume and attaches an `integrity` warning listing unresolvable files; barriers in flight
  fail with `store_epoch_changed`. The lost set is exactly `unshipped` at the time of loss and is reported in bytes.
- Volume deletion is unchanged (async tombstone; objects deleted through the forwarder reach both tiers).

---

## 6. Capacity accounting

### 6.1 Units: GiB, everywhere

Decision: **GiB (2^30) is the unit.** Reasons: `juicefs quota set --capacity` is GiB; the local ext4 images are sized in
GiB; the published docs already say "1–500 GiB"; and switching to decimal GB would shrink every existing volume by 7%,
a silent guarantee change. The legacy JSON field name `size_gb` is kept for compatibility, defined in the docs as GiB,
and every response adds `capacity: {gib, bytes}`. New UI copy says "GiB".

### 6.2 Quota vs real bytes

| Layer | Counted against | Multiplier |
|---|---|---|
| Logical volume quota (`size_gb`) | JuiceFS hard directory quota on `/live` (existing, host-enforced) and cell `logical_capacity_gib` admission | 1× |
| Snapshots (metadata-only clones) | Org snapshot quota (`juicefsSnapshotMaxTotalGiB`, existing `logicalBytes`/`reservedBytes`), not the volume quota | 1× logical; physically shared blocks until diverged |
| Git workspaces | Existing project quotas | 1× |
| Replication | v1 N=1 → 1×; v2 N=2 → 2× node bytes, 1× logical | |
| Node hot set | Not a quota. The node holds `unshipped + hot shipped` blocks; shipped blocks are evictable, so cell logical capacity may exceed node data budget by `store.logical_overcommit` (default 2.0) | |
| Compute-host cache | `PT_JUICEFS_CACHE_SIZE_MIB` = 32 GiB fixed cap per host (from today's larger value), plus `--free-space-ratio` 0.1 floor | not tenant-visible |
| S3 | Unbounded; billed as today via `usage_bytes` sampling | 1× |

### 6.3 The customer default and the admin maximum

- `limits.volume_capacity_default_gib` = **5** (new app_config key, `category:'limits'`, min 1, max 16384, audited via
  the existing `PUT /internal/admin/config/:key`): the create form default and the per-org cap when no org override
  exists. The existing per-org `juicefsVolumeMaxSizeGiB` (currently 8192 in the default limits) becomes the override
  and is reduced to `null` = inherit. Effective max = `org.juicefsVolumeMaxSizeGiB ?? cfg(limits.volume_capacity_default_gib)`.
- Enforcement in one call-site (the same pattern as `limits.local_volume_host_min_free_gib`): create and resize-up
  validate `size_gb ≤ effective max`; resize-down and existing rows are never touched. Lowering the setting therefore
  cannot shrink an existing volume (hard constraint D); it only rejects future growth.

### 6.4 The 883 GiB node

`df` on `/dev/md1`: 933 GiB filesystem, **883 GiB available** (ext4 root reserve already excluded).

```
usable_fs                         883 GiB
- OS / logs / agent / journals     20 GiB   (fixed reserve, store.reserve_os_gib)
- ship spool + tmp + recovery      88 GiB   (10 %, store.reserve_temp_ratio)
= data budget                     775 GiB
× hard fill ceiling 0.90          697 GiB   → store.node_data_budget_gib (PUT returns 507 above this)
× eviction trigger 0.80           558 GiB   → LRU eviction of shipped blocks starts here
cell logical_capacity_gib = 697 × 2.0 (overcommit) = 1394 GiB of admitted volume quota
```
At the 5 GiB default that is ~278 fully-used volumes per cell before overcommit pressure; the overcommit factor is
admin-editable and defaults conservatively because unshipped bytes can never be evicted. RAID1 stays intact (hard
constraint D); the pool is computed on the mirrored 883 GiB, not on 2× raw.

---

## 7. Rejected options

| Option | Rejected because |
|---|---|
| Lix as filesystem (Role A) | Not a filesystem: no mount surface, symlinks, modes, locks, partial writes, mmap, multi-process. Alpha. |
| Lix as durable S3 tier (Role C) | S3 only via SlateDB in a Rust server with "no authentication, authorization, tenancy"; 32 open repos/process; no ack API; live corruption bug in 0.17 line. |
| Lix as history sidecar (Role B) in v1 | No server-ack API for the receipt we promise; LWW / "may discard" conflicts; 11 minors in 110 days with breaking storage and protocol changes; one process per path. |
| (b) Shared chunk-cache tier as the *only* change | CE has no cache group (Enterprise only); a read cache does nothing for the dominating write-latency problem; "write-back cache" is (a) without a ledger. |
| (c) NFSv4.2 re-export from a JuiceFS storage node | No NFS export in CE; kernel nfsd over FUSE is unsupported and fragile; doubles metadata RTT; single FUSE daemon SPOF; ~60% of host-agent volume code (confinement, quota recovery, join/owner, control socket) assumes a local client. |
| (d) Replace JuiceFS (CephFS, SeaweedFS mount, Ganesha NFS, block-only Longhorn/Mayastor) | Discards ~80k lines of shipped, recovered-in-prod code; CephFS needs ≥3 nodes; block-only drivers have no multi-writer; none fixes the virtio-fs lock drop anyway. |
| MinIO as the storage-node object server | Repository archived Feb 2026, no security patches, source-only. |
| SeaweedFS as the object server | 4 daemons; remote-sync designed for mounted remote buckets with an open async-to-S3 correctness issue (#11139); no per-object ship receipt we control. |
| Garage as the object server | No versioning, no external-S3 replication, no change feed; the shipper would still be ours. |
| JuiceFS client `--writeback` on compute hosts | Staged data invisible to other hosts and lost with the host; contradicts "hot set off compute disks". |
| `--shards` to spread a volume across nodes | Fixed at format, no rebalancing, every node loss wounds every volume. |
| Hosting JuiceFS metadata on the storage node | Makes node loss = metadata loss; managed in-region Postgres already exists and has HA. |
| Decimal GB units | Would silently shrink existing volumes; contradicts `juicefs quota` and ext4 sizing. |
| Flipping the API default `type` on deploy day | Silent behaviour change for existing scripts; gated by a version header and a dated flag instead. |
| Automatic migration of Local Volumes | Hard constraint: no unsafe automatic migration; migration is opt-in, verified, reversible. |

---

## 8. Pre-mortem: "this fails in production because ..."

1. **... the home-grown Store agent corrupts or loses an object.** Mitigation: `fsync` + rename before ack; SHA-256 in
   the ledger at PUT time; shipper verifies checksum against S3's ETag/checksum; nightly `juicefs fsck --path` per
   cell with integrity warnings per volume; weekly scrub of the node comparing ledger hashes to bytes; the forwarder's
   degraded write-through path is exercised by a chaos job every day so it works when needed.
2. **... the storage node dies with a large unshipped backlog (Scaleway S3 slow, shipper wedged).** Mitigation:
   `unshipped_bytes` and `ship_lag_s` are heartbeat fields with a paging alert at 30 s / 8 GiB; when lag exceeds
   `store.ship_lag_hard_s` (120 s) the forwarder proactively switches the cell to write-through so the exposed window
   stops growing; barriers expose the truth to customers instead of hiding it.
3. **... a fenced old primary resurrects state.** Mitigation: immutable object keys (no older-bytes overwrite is even
   possible); DELETE to S3 requires a fresh grant check; forwarders stamp epoch; store rejects both older and newer
   epochs; barriers bind to epoch and fail loudly on change.
4. **... the loopback forwarder repeats the L2 cache defects (fill queue drops, grant-less window after restart).**
   Mitigation: fills are best-effort and never on the write path; the forwarder starts in degraded write-through and
   only leaves it after it holds current routing + the store answers a probe, so a restart can never lose a write;
   routing is persisted on disk so a CP outage does not blind the forwarder.
5. **... a customer runs Postgres/SQLite on a shared Volume and hits lock loss.** Mitigation: the contract in 3.3 is in
   the API (`advisory_locks:false`), the docs and the create modal ("For databases use a Local Volume"); the dashboard
   detects `postmaster.pid`/`*.db-wal` at the top of a shared Volume with >1 attachment and shows a warning; legacy
   Local Volumes remain available for exactly this.
6. **... the cell fills (unshipped bytes cannot be evicted) or the node data budget is mis-sized.** Mitigation: 507 at
   95% flips the cell to write-through instead of failing writes; eviction of shipped blocks at 80%; admission bounded
   by `logical_capacity_gib`; overcommit factor admin-editable; `used_bytes`/`unshipped_bytes` on the admin Storage
   nodes panel (the same panel shape as PR #1061's cache tiers).

---

## 9. Not achievable with the available hardware/time: production gaps to state openly

1. **No `replica-durable` rung (N=1).** One dedicated storage node exists. Node loss loses the unshipped window (target
   <5 s, worst case up to the write-through flip). The API reports `replica-durable: unavailable`; do not sell it.
2. **Cross-cell volume moves are offline copies**, not live migration. CE has no object-store rebalancing.
3. **Advisory locks remain dropped at virtio-fs.** No storage-side change fixes a guest-transport limitation; shared
   Volumes are not for databases. (virtio-fs lock passthrough would need a virtiofsd change and is out of scope.)
4. **The storage node has no private network and no Tailscale today.** Prerequisite work: attach a Scaleway Private
   Network to midday-hot-storage and both compute hosts (the installer never writes the PN netplan; do it by hand as on
   the prod hosts), store-agent bound to the private IP with mTLS from a CP-issued CA (the JuiceFS meta CA pattern),
   ufw deny on the public interface. Until then the node cannot carry tenant bytes at all.
5. **Both compute hosts currently poll another session's rig CP.** A test rig means re-pointing them (reversible but
   disruptive) or standing up a third compute host.
6. **Remount is required to re-point a cell's object endpoint** (`juicefs config --bucket` + rolling remount through
   attachment relocation). It is a maintenance action, not zero-touch, and it bounces attachments on the host being
   rolled.
7. **Metadata scalability is unchanged** (Postgres meta engine, 1 s client heartbeat). This ADR does not improve
   metadata-heavy workloads; it improves data-path latency.
8. **The barrier does not reach into guest page caches.** Bytes not yet closed/fsynced by the guest are D0 and outside
   any receipt; the docs say so.
9. **Legacy `object_fuse` shared volumes and the `s3-sync` legacy cell keep their old latency.** Only migrated or new
   Volumes get the write-back path.
10. **`--shards`-style intra-cell striping, JuiceFS Enterprise cache groups, and a second cell are not in v1.**

---

## 10. Implementation surface (what actually gets built, for planning)

| Area | New / changed | Reuses |
|---|---|---|
| `hosts/store-agent` (new binary) | S3-subset server (8 ops, SigV4 + mTLS), ledger, shipper, eviction, heartbeat, grant check | `internal/cas` chunk store + uploader, write-gateway SigV4 code, cache-agent enrollment |
| `hosts/host-agent` | `juicefs_object_forwarder.go` (loopback S3 router, epoch, degraded modes, fills); `flush-subtree` control op in the patched runtime | write-gateway loopback proxy, `platinum-control` socket |
| `apps/api` | migration 0103: `storage_nodes`, `storage_node_bootstrap_tokens`, `volume_cells`, `volumes.cell_id`, `volumes.durability_class`, `volume_barriers`; routes `/v1/volumes/:id/barriers`, `/migrate`, admin storage-node panel; config keys `limits.volume_capacity_default_gib`, `store.*`; `hostSupportsJuicefs` per cell | operation model, recovery, quota, snapshots, git workspaces, cache-node routes as template |
| `apps/web` | Create modal (name + GiB), badges, migrate action, admin Storage nodes panel | storage-vocabulary mapping |
| `infra` | `install-store-node.sh` (copy of `install-cache-node.sh`), mount script cell loop + 32 GiB cache, `juicefs config --bucket` runbook, Private Network netplan runbook | existing juicefs runtime build |

# Unified Volumes — architecture context brief (facts, verified 2026-09-18/19)

## A. What already exists in Platinum (verified by code survey)

THREE volume drivers, not two products:

| `type` | `driver` | Backing | Guest transport | Multi-attach |
|---|---|---|---|---|
| `local` | `local` | sparse ext4 image `$DATA_ROOT/volumes/<id>.ext4` | CH `add-disk` → virtio-**blk** `/dev/vdX` | 1 RW, **host-pinned** |
| `shared` | `object_fuse` | S3 via **rclone** mount on host | per-attachment virtiofsd → virtio-fs | many RO, 1 RW (legacy; retired from create UI) |
| `shared` | `juicefs` | **JuiceFS CE 1.4.1**, Postgres meta + S3 object store | host-wide FUSE mount → bind-mount of `/orgs/<org>/volumes/<vol>/live` → per-attachment virtiofsd → virtio-fs | many RW, **cross-host** |

Key existing facts:
- `volumes.type` is ALREADY the customer axis; `volumes.driver` is ALREADY internal-only. `apps/web/lib/storage-vocabulary.ts` maps every `juicefs_*` error code to tenant language. Dashboard create modal offers exactly 2 cards (Local, Shared=juicefs).
- JuiceFS already provides: cross-host POSIX multi-writer, hard `juicefs quota` on the `live` dir, snapshots/checkpoints, restore (fork-only), **git workspaces with branches/merges/checkpoints**, usage accounting, and a very large recovery subsystem (~120 CP source files).
- **Documented JuiceFS consistency gap**: `volumeApiModels.volumeAttachmentConsistency()` emits `{model:'close-to-open', atomic_append:false, advisory_locks:false, shared_file_writes:'unsafe'}`. flock/fcntl work on the host JuiceFS mount but are **dropped at the virtio-fs re-export**. This is a real, known, shipped limitation.
- Local volumes PIN sandbox placement (`apps/api/src/api/sandboxes.ts:3037`); a cross-host local attach is refused. Shared volumes never pin — they only gate on host capability fingerprint.
- Local has NO resize, NO usage accounting, NO `/files` API, NO async operation model. JuiceFS returns 202 + `operation_id` + requires caller `idempotency-key`.
- Snapshots/backups of a sandbox NEVER include volume bytes — only a JSONB attachment manifest.
- Compute hosts each carry a JuiceFS local cache (`PT_JUICEFS_CACHE_DIR`, `PT_JUICEFS_CACHE_SIZE_MIB`) → this is the "disk pressure on compute hosts" the brief wants reduced.
- Admin config: `app_config` table + `config.ts` REGISTRY (~200 keys) + `K` constants + resolver fns + single enforcement call-site + audited `PUT /internal/admin/config/:key`. Worked example to copy: `limits.local_volume_host_min_free_gib`.
- Storage Nodes = GREENFIELD. Zero `storage_node` symbols. Cache Nodes (`cache_nodes`, `cache_node_bootstrap_tokens`, `ctok_`, discovery→inventory→admin disk-plan→install→register→heartbeat, `cacheConfinement.ts`, `install-cache-node.sh`, `cmd/cache-agent`) is the exact blueprint to mirror.

## B. Lix verdict (VERIFIED against v0.17.1, independently spot-checked)

- Lix is a **version control system over a SQL database** (Rust + DataFusion over a KV Storage trait). NOT a filesystem. README says **"Lix is in alpha."**
- `@lix-js/sdk` latest **0.17.1** (2026-09-16). **No `@lix-js/server` npm package** (404). Server is Rust, container-only, and its README says it "deliberately does not implement product authentication, authorization, tenancy, billing, or repository discovery."
- **Durability blocker (verbatim from https://lix.dev/docs/collaboration-and-sync, independently confirmed):**
  - "`await lix.execute(...)` confirms a local commit, not server receipt."
  - "**A partial replica has no public API to await server confirmation.**"
  - "A partial replica stops its background worker without waiting for network delivery."
  - Conflicts: "For overlapping values, the default is last write wins in server acceptance order."
- **Filesystem semantics absent**: symlinks, hard links, modes/ownership/xattrs, flock/fcntl, partial/append/truncate writes, mmap, multi-process access (exclusive storage lock).
- JS SDK cannot use SlateDB/S3/RocksDB — Memory/Filesystem/OPFS only. S3 only via SlateDB inside the Rust server.
- Protocol version moved 17→19 within one day (0.17.0→0.17.1); lockstep client/server upgrades. Breaking storage-format migrations in 0.16.0 and 0.17.0. A live storage-corruption bug (`immutable segment identity was assigned different bytes`) is documented in-repo.

## C. Hardware available (verified reachable 2026-09-18)

- **allen-metal** 51.159.203.248 / tailnet 100.85.91.114 — EM-B130E-NVMe, `/dev/md1` 933G, 639G free. 1 live VM. JuiceFS mounted. COMPUTE HOST.
- **em-trusting-jang** (alias `pt-jfs-b`) 51.159.110.98 / tailnet 100.84.113.65 — EM-B130E-NVMe, 933G, 482G free. 5 live JuiceFS volume attachments. Also runs the regional L2 cache-agent. COMPUTE HOST (+ may double as a storage node for scale testing, then revert).
- **midday-hot-storage** 51.159.203.252 — EM-B230E-NVMe, AMD EPYC 4345P 8c/16t, 60 GiB RAM, 2× ~1 TB NVMe **both already in RAID1** (md0=/boot, md1=/ ext4 933G, 883G free). RAID1 resync was in progress. 10 Gb/s NIC. **NO Tailscale, NO private network — public IP only.** DEDICATED STORAGE NODE.
- **scw-happy-kalam** 51.159.174.91 (root) — DEV1-L, 4 vCPU/7.7 GiB, `/mnt/bench-local` XFS 23G free, fio installed.
- **scw-distracted-carson** 151.115.149.209 (root) — BASIC3-X8C-16G, 8 vCPU/15 GiB, 85G root free, `/mnt/bench-file` virtiofs 94G (backend NOT verified as independent failure domain).
- Object storage (both visible to fleet creds): `platinum-local-storage` (396 GB, CAS prefix `local`, JuiceFS/object-volume prefix `dev-object-volumes`) and **`platinum-storage-bench-disposable`** (817 MB, disposable — use this for task-scoped namespaces).
- Both compute hosts currently poll ANOTHER session's rig CP at `100.90.243.126:3062`. Repointing is reversible but disruptive.

## D. Hard constraints
- Expand-only, migrate-before-deploy. Migrations via `db:migrate` only (latest is 0102; new work starts at 0103).
- Legacy volumes must keep working; NO unsafe automatic migration; no silent guarantee changes.
- Customer max volume capacity default **5 GB**, must be a persistent, admin-editable, server-enforced, audited `app_config` setting. Lowering must not shrink existing volumes.
- Use the storage node's real capacity (883 GB usable), with OS/fs/recovery/temp headroom reserved. Do NOT break RAID1 for capacity.
- Never expose Lix/JuiceFS/SlateDB/NFS/replica placement/backend selection in normal customer flows.
- Keep file-serving + admin ports off the public internet; authenticated private data path required.

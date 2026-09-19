# Lix readiness assessment for a multi-tenant persistent-volumes product

Date: 2026-09-19. Evidence pulled from lix.dev docs, `npm view`, crates.io, the GitHub API, and a
sparse clone of `opral/lix` at `83b47246dcfbe73a29b379f5e7cf6a181de043cf` (2026-09-18).
Quotes are verbatim from the docs in `docs/*.md` at that commit (which are the source of lix.dev).

## Bottom line

- **Role A (POSIX FS the sandbox mounts): blocker.** Lix is not a filesystem and does not try to be one. No symlinks, modes, locks, partial writes, mmap, or any mount/export path. One process per repository.
- **Role B (history/checkpoint layer beside a real FS): usable with an adapter, with hard caveats.** The `FilesystemStorage` mirror (inotify + 15 s poll, atomic replace, every write = commit) gives history/branches/restore, but there is **no API to await server acknowledgement** of uploads, the project is self-declared alpha, and it shipped 11 minor versions in 3.5 months with breaking storage-format and sync-protocol changes.
- **Role C (S3-backed durable tier): blocker.** S3 is reachable only through SlateDB inside the Rust reference server; the JS SDK cannot touch S3/SlateDB/RocksDB at all. The server is explicitly "no authentication, authorization, tenancy, billing", runs one SlateDB runtime per open repository (default cap 32, 60 s idle eviction), and a storage-corruption bug was reproduced in the maintainers' own live preview on 2026-09-13.

Overall: **no-go** as the versioned-state/sync layer for a production volumes product today. The only defensible use is an experiment in Role B where Lix runs as a sidecar history capturer and the product's durability story does not depend on it.

---

## 1. What Lix is, concretely

**Docs definition** (`docs/what-is-lix.md`):

> "Lix is a version control system for any file format. It runs in-process on pluggable storage. Files, application tables, and history are rows in one ACID database that you query with SQL."
> "Every tracked write becomes a commit automatically. You never run a commit command."
> "Unlike Git, Lix tracks the rows inside files, not lines of text."

**Data model.** It is a SQL database with version control on rows, not a filesystem and not a blob store:

- `lix_file`: "Its public columns are `id`, `path`, `directory_id`, `name`, and `content`, plus the standard `lixcol_*` bookkeeping columns. `path` is an absolute, literal UTF-8 path and `content` is the file's bytes." (`docs/surfaces.md`)
- `lix_directory` (with `parent_id`), `lix_branch`, `lix_commit`, `lix_change`, `lix_account`, `lix_key_value`, plus arbitrary application tables.
- File plugins parse file content into queryable rows (JSON/Markdown/CSV/xlsx/ProseMirror/Excalidraw). Unparsed files are "opaque" and atomic.
- History: `lix_history()`, `lix_diff()`, `lix_log()`, `lix_as_of()`; checkpoints compact automatic commits ("the automatic commits before it are compacted into that one retained commit", `docs/history.md`).
- Binary content: "Lix stores file bytes in a content-addressed store. Lix splits large files into chunks. It stores equal chunks once, even when they appear in several files or branches." (`docs/files-and-media.md`). Source constants (`packages/lix/src/binary_cas/chunking.rs`): `MAX_BINARY_CAS_CHUNK_BYTES = 4 MiB`, `MEDIA_CHUNK_BYTES = 1 MiB`, `MIN = 256 KiB`, single-chunk fast path `<= 64 KiB`. Chunk identity is BLAKE3.

**Engine.** Not SQLite. `packages/lix/Cargo.toml` depends on `datafusion = "53.0.0"` (Rust SQL engine) over a pluggable key-value `Storage` trait (`Storage`, `StorageRead`, `StorageWrite`; requires "Space isolation", "Coherent read views", "Ordered scans", "Atomic commits", "Durability"). The JS SDK is "the native Rust addon in Node.js and the same Rust SDK compiled to WebAssembly in browsers". The only place SQLite appears is the browser OPFS adapter, which uses `@sqlite.org/sqlite-wasm 3.53.0-build1` purely as a KV file.

**Git comparison** (`docs/comparison-to-git.md`): "Git ... assumes a local POSIX filesystem, tracks whole files ... Lix is a library you embed in a product."

## 2. Published packages and versions

npm (`npm view`, 2026-09-19):

| Package | Latest | Published | Notes |
|---|---|---|---|
| `@lix-js/sdk` | **0.17.1** | 2026-09-16T21:58Z | dist-tags `latest=0.17.1`, `preview=0.6.0-preview.5`. 117 MB unpacked (bundled WASM + binaryen + jco). |
| `@lix-js/sdk-linux-x64`, `-linux-arm64`, `-darwin-arm64`, `-win32-x64` | 0.17.1 | 2026-09-16 | Native addons. **No `darwin-x64`.** |
| `@lix-js/storage-filesystem` | 0.17.1 | 2026-09-16 | Node.js only; wraps RocksDB. |
| `@lix-js/storage-opfs` | 0.17.1 | 2026-09-16 | Browser only. |
| `@lix-js/server-protocol-schema` / `server-api-schema` | 0.1.1 | 2025-01 / 2025-03 | Stale. |
| `@lix-js/server`, `@lix-js/sync`, `@lix-js/cli`, `lix-server` | 404 | | **No npm server package exists.** |

crates.io: `lix`, `lix-storage-slatedb`, `lix-storage-rocksdb`, `lix-storage-filesystem` all **0.17.1** (2026-09-16). `lix-server` is `publish = false` in `packages/server/Cargo.toml`; the server ships only as the container `ghcr.io/opral/lix-server` (Rust, axum 0.8, SlateDB, `object_store` with the `aws` feature).

Release cadence: 0.6.0 (2026-05-29) to 0.17.1 (2026-09-16) is **11 minor versions in 110 days**, with 0.13 skipped. Nothing on npm is tagged alpha/beta, but the repo README line 76 says **"Lix is in alpha."** The hosting doc still shows `lix = { version = "0.11", features = ["server-protocol"] }`, i.e. docs lag the release by six minors.

## 3. Hosting and storage backends

`docs/hosting.md`: two hosting options, "lixray.com | The Lix team" and "Your own host | You". "The reference server uses SlateDB and S3-compatible object storage and is published as `ghcr.io/opral/lix-server`. ... Authentication, authorization, and resource-existence policy remain the responsibility of a trusted gateway." "The reference server is a supported example, not the protocol authority."

`packages/server/README.md`:

> "The binary deliberately does not implement product authentication, authorization, tenancy, billing, or repository discovery. Put it behind a trusted gateway that owns those policies."

Server runtime facts (`packages/server/src/config.rs`): `DEFAULT_MAX_OPEN_LIXS = 32`, `DEFAULT_IDLE_TIMEOUT_SECS = 60`, `DEFAULT_PROTOCOL_TIMEOUT_SECS = 60`, SlateDB disk cache default 2 GiB at `/tmp/lix-server-slatedb-cache`, and the comment "Each retained Lix owns an independent SlateDB runtime and in-memory cache allocation." Required env: `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `LIX_SERVER_INTERNAL_TOKEN`, `LIX_SERVER_PUBLIC_URL`; "`S3_PREFIX` is part of the persistent object layout."

Storage backends in the current release (`docs/persistence.md`):

| Backend | Environments | Notes |
|---|---|---|
| Memory (default) | JS, Rust | ephemeral |
| `FilesystemStorage` | Node.js, Rust | RocksDB under `<path>/.lix/.internal/rocksdb` + mirrored real files |
| `OpfsStorage` | browser | SQLite-wasm as KV |
| RocksDB | Rust only | local disk |
| SlateDB | Rust only | "S3-compatible object storage" |

The docs are explicit that the JS SDK cannot use SlateDB, S3, or RocksDB directly; only via a server. Durability: "Repositories on durable storage wait for the storage backend's durable boundary before acknowledging writes by default ... RocksDB synchronizes its WAL; SlateDB waits for the WAL upload; OPFS uses SQLite `synchronous=FULL`." And crucially: **"Durability covers repository storage, not completion of background filesystem exports or synchronization with a server."**

LixRay (lixray.com): no public pricing, SLA, region, or durability statement; self-serve "Create your repo for free" plus "Book a demo".

## 4. Sync semantics

**Transport** (`docs/server-protocol.md`): HTTP request/response under `/lix/v1/{lix_id}`: `/execute`, `/execute-batch`, `/sync/push` ("atomically uploads commits" with compare-and-swap branch refs), `/sync/pull`, `/sync/history`, `/sync/checkpoints`, `/sync/descriptor` (300 000 ms baseline lease), `PUT|GET /sync/chunk?chunkId=` (BLAKE3, "chunks are at most 4 MiB"), `/branch/{create,switch,merge,merge-preview}`. Headers `lix-server-protocol-version: 11` and `lix-sync-protocol-version: 19` are mandatory. Not a continuous stream; a background worker polls/pushes.

**Two client modes** (`docs/collaboration-and-sync.md`):

| | Remote | Partial replica |
|---|---|---|
| Reads/writes execute | On the server | On a local replica |
| Successful write | "Accepted by the server" | "Committed locally; may not yet be on the server" |
| Offline | No | "Covered reads and writes with resident dependencies" |

**Awaiting server acknowledgement (the key question): confirmed absent for partial replicas.**

Docs, verbatim:

> "`await lix.execute(...)` confirms a local commit, not server receipt. Uploads run in the background; no `sync()` call is needed."
> "Call `await lix.close()` for cleanup. Remote mode closes the server session. A partial replica stops its background worker without waiting for network delivery. Durable pending commits resume uploading on the next open."
> "**A partial replica has no public API to await server confirmation.** Use remote mode when each successful write requires server acknowledgment."
> "Resident reads and writes remain local; they do not wait for server confirmation."

Source verification at `83b4724`:

- `packages/lix/src/handle.rs:2544` `pub async fn close(&self)`: refuses if a transaction is active, then `self.session.close()`, `self.authority_history_session.close()`, `sync_lease.release()`. No drain of the outbound queue, no wait on the publication worker.
- `packages/js-sdk/src/lix.ts:426` `async close()`: closes observations, cancels snapshot exports, awaits in-flight *operations* (SQL calls), then `binding.close()`. Same: nothing waits for uploads.
- The only sync introspection is `syncHealth()` (`packages/lix/src/sync/health.rs`): `{ state: inactive|running|stalled|failed|stopped, applied_cursor, observed_cursor, failures: {descriptor|publication|upload|lease}, terminal_error }`. Both cursors are the *server repository cursor* as observed/applied locally (inbound). There is no "my commit X has been accepted" field, no outbound high-water mark, and no SQL-visible published/acknowledged column (grep for `lixcol_published|acknowledged|pending` over docs and `types.ts` returns nothing). The `0.17.0` changelog explicitly reduced receipts: "individual statements carry no receipt."
- `docs/partial-replica-on-demand-sync.md` states the design intent: "Do not add a separate public preparation API"; "Write with resident read/validation/publication dependencies | Commits after local durability; no authority acknowledgment required."

So the only way to get a server-acknowledged write is **remote mode**, where every operation is a network round trip and there is no local replica at all.

**Conflicts.** "The server orders accepted updates ... Changes to different rows or columns are preserved. For overlapping values, the default is last write wins in server acceptance order. Client timestamps and change identifiers do not decide the winner." Opaque (non-plugin) file content "is atomic", i.e. whole-file LWW. And a data-loss clause: **"When a pending local change cannot be reconciled under supported semantics, Lix may discard it and adopt the authoritative state."** (`docs/partial-replica-on-demand-sync.md`).

**In-flight instability.** The repo root contains `HANDOFF-convergence.md` (2026-09-13, an engineer/agent handoff), which records against the then-current revision:

> "A new disposable file in launch-q3 fails `/sync/push` with HTTP400: `LIX_STORAGE_ERROR: storage corruption: immutable segment identity was assigned different bytes`. Segment IDs previously hashed ordered keys and lengths, not values."
> "Frozen authority head prevents progress."
> "GLOBAL drift during a pending selected attempt remains explicitly unsupported."
> "Protocol hard cut unresolved ... verify old live tabs fail with an actionable reload/version mismatch instead of getting stranded."

At `83b4724` `packages/lix/src/storage/immutable.rs:247` derives identity with `"lix immutable segment identity v2"` (content-derived), and PR #1765 "fix: upgrade authorities without immutable segment collisions" merged 2026-09-12, so a fix is on `main`; it is not mentioned in any CHANGELOG entry, so whether 0.17.x carries it is unconfirmed. Sync protocol went 17 (0.17.0) to 19 (0.17.1) within eight hours on 2026-09-16; each bump says "Upgrade clients and servers together."

## 5. Filesystem semantics

`docs/surfaces.md`: "`lix_file` represents regular file contents only. ... Lix does not represent symbolic links, device nodes, sockets, or other non-regular filesystem entries as `lix_file` rows. Executable and other permission bits are not part of the file contract."

| Feature | Status | Evidence |
|---|---|---|
| Directories | Present | `lix_directory` view, `parent_id`/`directory_id` (`packages/lix/src/init.rs:536,545`) |
| Rename / move | Present (as `UPDATE lix_file SET path`) | 0.16.1 changelog: "Fixed file renames after switching branches or reopening a repository, and rename failures during synchronization" |
| Symlinks | **Absent** | quote above; mirror watcher `with_follow_symlinks(false)` (`storage-filesystem/src/filesystem.rs:674`) |
| Hard links | **Absent** | mirror "replaces the file identity: hard links and existing open handles retain the old file" |
| Permissions / modes / xattrs / ownership | **Absent from model** | "ownership, ACLs, and extended attributes are not copied"; mirror only preserves existing bits on replace, new files get umask |
| File locking (flock/fcntl) | **Absent** | no occurrence in source; the only lock is the repo-level RocksDB `LOCK`: "Only one process can own a repository path at a time ... `LIX_STORAGE_IN_USE`" |
| Partial / random writes, append, truncate | **Absent** | `content` is whole bytes per row; mirror is whole-file atomic replace |
| mmap | **Absent** | not a mount; mirror files are ordinary files but Lix never sees page-level writes |
| Streaming read/write | Absent in SQL API (row bytes); chunked only on the wire | `ENGINE_ROW_PAYLOAD_MAX_BYTES = 128 MiB` (`row_payload.rs:16`); the docs' "4.8 GB video" claim is not backed by a documented max-file-size, and I could not find a test exercising it |
| Change watching | Partial | `lix.observe(sql)` yields `{sequence, mutationSequence, result}` per SQL query; `FilesystemStorage` uses `notify-debouncer-full` (inotify/kqueue) with `FILESYSTEM_POLL_INTERVAL = 15 s` fallback |
| Mirror durability | None | "The mirror does not fsync file contents or directory entries." "Startup synchronization reads disk changes first, so after an interrupted synchronization an older complete mirror can be imported as a new repository change." |
| Multi-process access | **Absent** | "Applications with multiple processes must route repository access through the process that owns the storage, for example via IPC or a local API." |

## 6. Scale limits

No documented limits on file count, repository size, or history size. What is documented or in code:

- Snapshot container (`docs/snapshots.md`, `snapshot/format.rs`): "at most 10 million entries and 64 GiB of canonical payload, with individual keys limited to 16 MiB and values to 256 MiB ... Larger repositories need a future container version." A `.lixsnap` export is the only backup/restore artifact.
- Protocol (`docs/server-protocol.md`): pull/history responses capped at 64 MiB; 512 commits per push; 4 MiB chunks; "Branch metadata is the only unpaged bootstrap component; a repository whose branch catalog alone exceeds the response cap cannot bootstrap."
- Every tracked write is a commit; compaction happens only at checkpoints. Partial-replica GC is "a safety boundary, not an implemented partial collector" (`docs/partial-replica-gc-design.md`).
- Upgrades: "Budget roughly 2× the live repository size plus WAL, compaction, and temporary-write space."
- Server: one SlateDB runtime + cache per open repository, default 32 open, evicted after 60 s idle; cache budgets are split across that cap.
- Measured overhead in the maintainers' own QA (`docs/partial-replica-qa-1772.md`): partial-replica warm `SELECT` median 7.35 ms vs 1.25 ms for a full replica in the browser; native 1458 µs vs 235 µs. "This is a visible fixed overhead limitation, not performance parity."
- PR #1105 "Refactor immutable media storage for concurrent 1 TiB workloads" (2026-08-02) shows 1 TiB is a target, not a demonstrated deployment.

Implication for a ~1 TB multi-tenant store: the model is one repository per tenant, each its own SlateDB tree under a shared `S3_PREFIX`; CAS dedup is per repository ("several files or branches"), not cross-tenant; there is no cross-repo quota, GC, or inventory API. Since the engine is DataFusion over KV rather than SQLite, a single 1 TB SQLite file is not the concern; the concern is per-repo runtimes and caches on the server with no fleet-level scheduling.

## 7. Maturity signals

- GitHub `opral/lix`: 755 stars, 25 forks, 7 open issues, 6 open PRs, 21 contributors, created 2024-03-13, pushed 2026-09-18. **More than 400 commits in the last 30 days** (four full pages of 100 since 2026-08-19).
- README line 76: **"Lix is in alpha."** Docs: "Permissions (planned)". No production-readiness statement anywhere.
- CHANGELOG: 0.16.0 "breaking repository migration"; 0.17.0 storage format 81 + sync protocol 17; 0.17.1 sync protocol 19; 0.16.1 removed `@lix-js/sdk/server-protocol`; 0.17.0 renamed `server.mode: "sync"` and changed `executeBatch()` return shape.
- Repo root holds `HANDOFF-convergence.md` ("This branch is an unvalidated work-in-progress ... Do not deploy or merge yet") and `observations.md`, i.e. active agent-driven engineering on the sync core.
- Only JS and Rust SDKs; Python (#370) and Go (#373) are open issues from late 2025.
- npm maintainers: two (`inlangbot`, `samuelstroschein`). Native addon missing for `darwin-x64`.

## 8. Verdict per role

### Role A: the POSIX filesystem sandboxes mount — **(c) blocker**

Missing: any mount/export surface (no FUSE, NFS, 9p, virtio-fs, block device), symlinks, hard links, modes/ownership/xattrs, advisory locks, partial/append/truncate writes, mmap, multi-process access, fsync semantics on mirrored files. An adapter would have to be a full FUSE/virtio-fs server that translates every POSIX op into `lix_file` SQL, buffers partial writes and turns each `close()` into a whole-file `UPDATE` (= one commit per save, unbounded history until checkpoint), keeps a sidecar table for symlinks/modes/xattrs that Lix will never enforce, and still could not offer lock or mmap coherence. That is building a filesystem on top of a database that explicitly disclaims being one. Not viable.

### Role B: version/history/checkpoint layer beside a real FS — **(b) usable with an adapter, high risk**

What exists: `FilesystemStorage` already watches a directory (inotify + 15 s poll), imports edits as commits, mirrors Lix writes back atomically, and gives branches, `lix_history`, `lix_diff`, `lix_create_checkpoint`, `lix_restore`, `.lixsnap` export, and hosted upload via partial replica or `createLix({ from })`.

What an adapter must implement or accept:
1. **Durable-capture assertion.** There is no API to learn that a commit reached the server. Either run in remote mode (every op a round trip, no local replica) or treat the local RocksDB as the source of truth and ship `.lixsnap` exports / `createLix({from})` to the server as the checkpoint primitive, then verify server-side by reading `lix_commit` back over `/execute`.
2. One Lix process per volume path (exclusive RocksDB lock); route all access through it.
3. Sidecar metadata for symlinks, modes, xattrs, ownership; accept that these are invisible to Lix diffs and restores.
4. History growth control: schedule checkpoints (compaction only happens there), and accept that partial-replica GC does not exist.
5. Startup ambiguity: after an interrupted sync "an older complete mirror can be imported as a new repository change"; the adapter needs its own generation marker to avoid resurrecting stale bytes.
6. Fleet-wide version pinning of SDK + server + protocol (two protocol bumps in one day on 2026-09-16), plus a migration runbook for storage-format cutovers (0.16.0, 0.17.0).
7. Accept the documented conflict fallback that Lix "may discard" unreconcilable local changes.

### Role C: the S3-backed durable persistence tier — **(c) blocker**

Missing: any S3 access from the JS SDK (Rust server only, via SlateDB); tenancy, auth, quota, discovery, and inventory in the server ("deliberately does not implement"); a fleet model beyond 32 open repositories per server process with 60 s idle eviction and a per-repo SlateDB runtime; a general blob interface (bytes are reachable only through the Lix protocol/SQL, never as plain objects another system can read); documented repo-size limits above the 64 GiB snapshot container. Plus the 2026-09-13 live-preview storage-corruption finding whose fix is on `main` but unconfirmed in a tagged release. An adapter would amount to writing our own multi-tenant gateway, scheduler, and quota layer around a server whose storage engine is alpha and whose wire protocol changes weekly. The product's durability tier cannot be built on that.

---

### Sources

- https://lix.dev/docs (what-is-lix, persistence, hosting, collaboration-and-sync, server-protocol, files-and-media, surfaces, snapshots, history, js-api-reference, partial-replica-on-demand-sync, partial-replica-gc-design, partial-replica-qa-1772)
- https://github.com/opral/lix at `83b47246` (`README.md`, `CHANGELOG.md`, `HANDOFF-convergence.md`, `packages/lix/src/handle.rs`, `packages/lix/src/sync/health.rs`, `packages/lix/src/binary_cas/chunking.rs`, `packages/lix/src/row_payload.rs`, `packages/lix/src/snapshot/format.rs`, `packages/lix/src/storage/immutable.rs`, `packages/js-sdk/src/lix.ts`, `packages/server/README.md`, `packages/server/src/config.rs`, `packages/server/Cargo.toml`, `packages/storage-filesystem/README.md`, `packages/storage-filesystem/src/filesystem.rs`, `packages/storage-filesystem/src/atomic_write.rs`, `packages/storage-opfs/package.json`)
- `npm view @lix-js/sdk` / `npm search @lix-js`; crates.io API for `lix`, `lix-storage-*`, `lix-server`
- GitHub API: repo metadata, releases, issues, contributors, commit counts
- https://lixray.com

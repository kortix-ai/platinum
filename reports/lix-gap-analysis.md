# Lix gap analysis — what Lix does NOT provide, and what WE must build

Date: 2026-09-19. Pinned version: **`@lix-js/sdk@0.17.1`**, `@lix-js/storage-filesystem@0.17.1`
(npm `latest` on 2026-09-19, published 2026-09-16T21:58Z; `preview` dist-tag is `0.6.0-preview.5`).
Server: `ghcr.io/opral/lix-server` — **container only, and see finding V-1 below.**

Everything in §0 was re-verified by executing code against the pinned 0.17.1 native addon on
this machine, not read from documentation. Every row in §1–§4 names the component that owns it
in our implementation and the test that covers it.

> **Bottom line.** Lix supplies a versioned, content-addressed, branchable SQL store for whole
> files. It supplies none of the following, all of which we had to write: a filesystem, POSIX
> metadata, a synchronization authority, a proof of remote durability, tenancy, authorization,
> quota, and repository discovery. Where a guarantee the JuiceFS backend already meets cannot
> be met on Lix, it is stated here and in the PR body rather than quietly weakened.

---

## 0. Re-verification against the pinned version (not the earlier snapshot)

`reports/lix-readiness.md` assessed 0.17.1 from docs and a source clone. The pinned version is
still 0.17.1 (no newer release in the interval), so the re-verification below is an *execution*
check of the same version rather than a version bump.

### Confirmed by execution

| Claim | Result |
|---|---|
| `lix_file` public columns are `id, path, directory_id, name, content` | **Confirmed.** Full column list observed: `id, path, directory_id, name, content, lixcol_file_id, lixcol_global, lixcol_change_id, lixcol_created_at, lixcol_updated_at, lixcol_commit_id, lixcol_untracked, lixcol_metadata`. |
| Symlinks are not modelled | **Confirmed.** A `symlink()` inside a `FilesystemStorage` root is silently absent from `lix_file` after import; only the regular files appear. |
| Repository storage lock is process-exclusive | **Confirmed.** A second OS process opening the same `FilesystemStorage` path fails with `LIX_STORAGE_IN_USE` — *"failed to open filesystem RocksDB storage: storage is already open by another owner"*. |
| Multiple handles inside one process are coherent | **Confirmed.** Two `openLix()` handles on the same path in one process both read and write, and each observes the other's committed rows immediately. |
| `syncHealth()` carries no outbound acknowledgement | **Confirmed.** The type is exactly `{state, appliedCursor, observedCursor, failures, terminalError}`; both cursors are inbound server-repository cursors. There is no "my commit was accepted" field anywhere in the public API. |
| Conflicts / opaque files are whole-file, last-write-wins | Confirmed from the shipped contract; a file with no plugin is atomic and overlapping values resolve in server acceptance order. |
| `lix_commit` is not writable | **Confirmed.** `UPDATE lix_commit ...` → `LIX_ERROR_READ_ONLY`, *"DML cannot write read-only SQL table 'lix_commit'"*. |
| Sync protocol version | **Confirmed 19** (`ADMISSION_PROTOCOL_EPOCH = 19` in the shipped bundle). |

### New findings the earlier snapshot did not have

- **V-1 — the server has no release tag at all.** `ghcr.io/opral/lix-server:latest` **does not
  exist** (`manifests/latest` → HTTP 404; `docker pull` → *"not found"*). The tag list contains
  only `main` and per-commit `sha-…` / `content-…` tags. There is therefore **no way to pin a
  server build that corresponds to SDK 0.17.1**, while the docs simultaneously require
  *"Upgrade clients and servers together"* and make the protocol version a mandatory header.
  The only images are also **linux/amd64 only** — no arm64 manifest.
- **V-2 — `ExecuteResult` carries an exact commit span.** Every `lix.execute()` returns
  `commit: {before, after} | null`. This is undocumented as a durability primitive but it is
  the *only* stable client-side identifier of a specific write, and it is what our durability
  barrier proves against. Without it an honest barrier would be impossible.
- **V-3 — checkpoints are callable, restore is not.** `SELECT commit_id FROM lix_create_checkpoint()`
  works and must be spelled exactly that way (any other shape → `LIX_UNSUPPORTED_SQL`).
  `lix_restore` and `lix_revert` appear as strings inside the native addon but are **not
  registered table functions** — `SELECT * FROM lix_restore($1)` → `LIX_TABLE_NOT_FOUND`.
  Restore-to-a-commit is therefore **our code**, built on `lix_as_of('lix_file', '<commitId>')`
  (which does work) plus a write-back.
- **V-4 — `FilesystemStorage.syncDiskToLix()` is a synchronous capture boundary.** Measured at
  ~4 ms on a small tree. The docs only advertise inotify plus a 15 s poll; this explicit call is
  what makes a deterministic capture point possible at all.
- **V-5 — `lix_as_of` needs a commit id, not a branch id.** Passing a branch id yields
  `LIX_SYNC_HISTORY_REQUIRED` (*"1 commit require deferred history payloads"*), which reads like
  a sync error but is an argument-type error.
- **V-6 — a 140 MiB single-row value was accepted in memory storage**, above the documented
  128 MiB `ENGINE_ROW_PAYLOAD_MAX_BYTES`. The limit is not enforced where a caller would notice
  it, so a large-file cutoff is **our** responsibility, not the engine's.

---

## 1. Filesystem adapter — Lix is not a filesystem

Lix models a file as a row: `lix_file(id, path, directory_id, name, content)` where `content` is
the whole byte string. There is no mount, no export, no block device, no page cache, no inode.

### What we built

| Piece | Our component | Owner | Test |
|---|---|---|---|
| POSIX→row mapping (paths, directories, readdir) | `hosts/ptlixfs/fs` | ptlixfs | `hosts/ptlixfs` Go unit tests (path mapping) + `hosts/ptlixfs/test/posix-acceptance.sh` |
| FUSE server (Lookup/Getattr/Setattr/Create/Open/Read/Write/Flush/Release/Fsync/Unlink/Rename/Readdir/Mkdir/Rmdir/Statfs) | `hosts/ptlixfs` | ptlixfs | `posix-acceptance.sh` |
| Buffer-on-open, whole-file flush on `release()`/`fsync()` (the only way to express a partial write) | `hosts/ptlixfs/fs` | ptlixfs | Go write-buffer unit tests + acceptance `truncate`/`append` cases |
| Sidecar for everything Lix does not model — mode bits, uid/gid, symlink targets, hard-link groups, xattrs, mtime — stored as a tracked file so it travels with history | `hosts/ptlixfs` (`/.ptlixfs/meta.json`) | ptlixfs | Go sidecar codec tests + acceptance `chmod`/`symlink`/`link`/`xattr` cases |
| Repository ownership (one process per repo, because the storage lock is exclusive) | `hosts/lix-volume-daemon/src/repo.ts` | lixvold | `hosts/lix-volume-daemon/test` concurrency test |
| Atomic rename | `hosts/lix-volume-daemon/src/files.ts` (single `UPDATE lix_file SET path`) | lixvold | daemon `files` test |

### What it CANNOT provide, at any level of effort

These are properties of the storage model, not of our adapter. Each is refused with a clear
errno or error code; **none is silently faked.**

| POSIX guarantee | Status on Lix | Why |
|---|---|---|
| **Advisory locks (`flock`, `fcntl(F_SETLK)`)** | **Not provided.** Returns `ENOSYS`/`EOPNOTSUPP`. | Lix has no lock concept at any layer. A node-local lock would be a lie the moment a second host mounts the same volume. The JuiceFS backend already declares `advisory_locks:false` in its own consistency projection, so this matches the existing shipped contract rather than regressing it. |
| **`mmap(MAP_SHARED)` write coherence** | **Not provided.** | Lix never observes page-level writes; there is no shared page cache between the mount and the store. |
| **Atomic append** | **Not provided.** | `content` is whole bytes per row. An append is read-modify-write of the entire file. Two concurrent appenders lose one side's bytes. |
| **Partial / random writes at storage cost O(1)** | **Not provided.** | Every flush rewrites the whole file, so a 1-byte `pwrite` into a 1 GiB file costs a 1 GiB write. This is a *performance* consequence with a *correctness* edge: two writers touching disjoint byte ranges of the same file still clobber each other. |
| **Truncate as a storage operation** | Emulated only. | Implemented as a whole-file rewrite from the buffer. |
| **Multi-process / multi-host access to one repository** | **Not provided by Lix.** | `LIX_STORAGE_IN_USE` is process-exclusive. We work around it with a single owning daemon, which means *the daemon is a single point of failure per volume and a serialization point per volume*. |
| **`O_DIRECT`** | **Not provided.** | No block layer. |
| **Atomic directory rename** | **Not provided.** Emulated as a walk of single-file moves. | Lix 0.17.1 rejects a multi-row DML predicate other than equality or LIKE on `lix_file`, so there is no one-statement subtree move. A reader can observe the tree split across both names, and a failure partway leaves it split with no rollback. `-strict-rename` restores an honest `EOPNOTSUPP`. |
| **A volume larger than about 60 MiB** | **Not provided.** | The only durable storage backend the JS SDK can use refuses every write past roughly 60 MiB of cumulative content, including a four-byte one. Deleting content restores writability. A single object above ~48 MiB leaves a repository that can never be opened again; `ptlixfs` refuses those with `EFBIG` before a byte is sent, which is our guard, not Lix's. |
| **Ownership / modes / xattrs / symlinks / hard links enforced by the store** | **Not provided.** | Our sidecar records them, and Lix will happily diff, merge, branch and restore file content while ignoring every one of them. A restore that changes a file's content will not restore its mode unless our sidecar happens to be consistent at that commit. |

**Relative to JuiceFS, this is a strict reduction**: JuiceFS is a POSIX filesystem with real
inodes, real partial writes, real append, and real (if documented-unsafe) multi-writer
behaviour. Lix is not.

---

## 2. Synchronization authority — who wins, and how a remote change cannot clobber a live file

Lix does not answer this. `FilesystemStorage` mirrors both ways (inotify + a 15 s poll +
atomic replace) and the docs state plainly that after an interrupted synchronization *"an older
complete mirror can be imported as a new repository change"* — i.e. the mirror can resurrect
stale bytes on its own.

### What we built

| Piece | Our component | Owner | Test |
|---|---|---|---|
| **Single authority.** The mounted working tree is **not** a peer of the store. `lixvold` owns the repository; `ptlixfs` holds no authoritative bytes, only a write buffer keyed to an open handle. The disk mirror is never the source of truth and we never run the 15 s poll as a capture mechanism — capture is the explicit `syncDiskToLix()` (V-4) at a flush boundary. | `hosts/lix-volume-daemon/src/repo.ts` | lixvold | daemon concurrency test |
| **Per-volume serialization.** Every operation on a volume takes a per-volume async mutex inside the owning daemon, so a flush cannot interleave with an inbound apply. | `hosts/lix-volume-daemon/src/repo.ts` | lixvold | daemon concurrency test |
| **Generation marker.** A volume's registry row records the repository generation the daemon last opened, so an older mirror re-import is detected instead of adopted. | `hosts/lix-volume-daemon/src/tenancy.ts` | lixvold | daemon registry test |
| **SDK reads never lag the mount.** Because both go through the same owning daemon handle and the daemon commits before acknowledging a flush, a read issued after a successful flush observes at least that commit. | `hosts/lix-volume-daemon` | lixvold | daemon file round-trip test |

### What CANNOT be made safe

- **Proven destructive, not merely theoretical.** Two independent replicas in separate
  processes overwrote the same file concurrently; both commits were acknowledged locally,
  the server converged on one, and **the other replica's bytes are gone** with no merge, no
  conflict record and no event. Neither client was told it had lost; both saw only an error
  whose own message says the commit outcome is unknown.
- **An incoming remote change to a file that is currently open for write will still be lost or
  will lose the remote side.** Lix resolves overlapping values **last-write-wins in server
  acceptance order**; client timestamps and change ids do not decide the winner. Our daemon can
  serialize *locally*, but it cannot make a remote LWW resolution non-destructive.
- **Lix may discard our pending local change outright.** The documented contract is that *"when
  a pending local change cannot be reconciled under supported semantics, Lix may discard it and
  adopt the authoritative state."* There is no hook to veto that, and no event we can surface to
  a tenant at the moment it happens. We can only detect it after the fact by comparing the local
  head against the branch head.
- This is the single largest correctness gap versus JuiceFS, where an acknowledged `close()` is
  synchronously S3-durable and no background authority can retract it.

---

## 3. Remote durability — there is no ack API, so we built an out-of-band proof

Verbatim from the shipped docs:

> *"A partial replica has no public API to await server confirmation."*
> *"A partial replica stops its background worker without waiting for network delivery."*
> *"`await lix.execute(...)` confirms a local commit, not server receipt."*

`syncHealth()` cannot substitute: its two cursors are inbound, and neither moves as a function of
our own write reaching the server.

### What we built — `POST /v1/volumes/:id/sync/barrier`

1. Capture the exact commit id of the write (`ExecuteResult.commit.after`, finding V-2), or the
   current branch head when the caller names no commit.
2. Open a **separate `mode: "remote"` handle** to the same repository on the lix-server. A remote
   handle executes SQL *on the server* and holds no local replica, so what it returns is server
   state by construction.
3. Execute `SELECT id FROM lix_commit WHERE id = $1` against that handle — and, when the caller
   named a file, additionally read that file's length back — until the commit is observable or
   the timeout expires.
4. Record `lastProvenRemoteCommitId` / `lastProvenAt`, and report `unprovenCommits` as the number
   of local commits newer than the last proven one.

| Piece | Our component | Owner | Test |
|---|---|---|---|
| The barrier itself | `hosts/lix-volume-daemon/src/durability.ts` | lixvold | daemon durability tests (proven / unproven / no-server), now exercised against a real `lix-server`: proven on the first attempt in 904–1089 ms across five runs, each independently confirmed by a separate remote handle |
| Public route + 504 on failure | `apps/api/src/api/volumes.ts` (`POST /v1/volumes/:id/sync/barrier`) | control plane | `apps/api` barrier route test |
| SDK + CLI surfacing an unproven result as a **thrown error / non-zero exit**, never a success | `packages/sdk-ts`, `packages/sdk-py`, `packages/cli` | clients | SDK + CLI tests |

### The honesty rules, enforced in code

- **No sleep ever counts as a flush.** There is no `setTimeout`-and-return-success path.
- **No unrelated status ever counts as a proof.** `syncHealth().state === 'running'` is reported
  in `GET /sync` for operators, and is explicitly *not* an input to `proven`.
- **An unproven commit is a failure.** `proven:false` returns **HTTP 504** with
  `code: lix_durability_unproven`. A timeout is not success.
- **No server configured is a failure, not a pass.** `409 lix_no_remote_configured`.

### What this proof still cannot give us

- It proves the commit is **observable on the server we asked**, not that it is durable in the
  server's object store. The server's own durability boundary (SlateDB WAL upload to S3) is not
  exposed to any client API; we are trusting the server's read-back.
- It costs a network round trip per barrier and is therefore a *checkpoint* primitive, not a
  per-write one. JuiceFS gives S3 durability on **every** acknowledged `close()`/`fsync()` with
  `--writeback` off, at no extra call. **Lix cannot match that guarantee per write.**
- With no server release tag (finding V-1), the server half of this proof cannot be version
  pinned against the SDK we pinned.

---

## 4. Multi-tenancy, authorization, quota, repository discovery — all ours

The Lix server README states it *"deliberately does not implement product authentication,
authorization, tenancy, billing, or repository discovery. Put it behind a trusted gateway that
owns those policies."*

| Missing capability | Our component | Owner | Test |
|---|---|---|---|
| **Tenancy.** A registry mapping `volumeId → orgId`, persisted and fsync'd; every daemon route is `/orgs/:orgId/volumes/:volumeId/...` and a mismatch is refused as **404** (never a 403, which would leak existence). | `hosts/lix-volume-daemon/src/tenancy.ts` | lixvold | daemon tenancy test |
| **Authorization.** The daemon is bound to `127.0.0.1` and requires a bearer token; tenant-facing authorization stays where it already is — the control plane's existing `volumes:read` / `volumes:write` scopes and `orgScope()` row filter. No new tenant-facing trust boundary was introduced. | control plane + `src/tenancy.ts` | both | `apps/api` gate test |
| **Quota.** Byte and inode quota enforced **before** a write commits, returning `409 lix_quota_exceeded`. Lix has no quota, no per-repo size limit, and no cross-repo inventory. | `hosts/lix-volume-daemon/src/tenancy.ts` | lixvold | daemon quota test |
| **Repository discovery.** Volume → repository path and → `lix_id` resolution, held in our own registry and in the `volumes` row (`lix_repo_id`, `lix_branch_id`, `lix_head_commit_id`). | control plane + lixvold | both | `apps/api` schema/migration test |
| **Isolation guard.** The backend refuses to start against bucket `platinum-local-storage` or any prefix that does not begin `uvlix/`. | `apps/api` config | control plane | `apps/api` isolation-guard test |
| **Fleet scheduling.** *Not built, and not buildable from outside*: the server keeps one SlateDB runtime and cache per open repository, defaults to 32 open repositories, and evicts after 60 s idle. There is no fleet-level admission API. This caps a single server process at a small number of concurrently active volumes and we cannot raise it from our side. | — | — | **NOT MEASURED** |

---

## 5. Guarantees the JuiceFS backend meets that this backend does not

Stated here, in the evaluation report, and in the PR body — not silently weakened.

| Guarantee | JuiceFS backend | Lix backend |
|---|---|---|
| An acknowledged write is durable in object storage | Yes — `--writeback` is off, so `close()`/`fsync()` implies S3 acceptance | **No.** Local commit only. Remote durability requires an explicit barrier call and a round trip. |
| Loss of a compute host loses zero acknowledged bytes | Yes — no authoritative state on the host | **No.** Un-barriered commits live only in the host's RocksDB. |
| Partial / random writes | Yes, native | No — whole-file rewrite |
| Atomic append | No (already declared unsafe) | No |
| Advisory locks | No (already declared unsafe) | No |
| Multi-writer to one file | Unsafe, documented | **Destructive** — last-write-wins discards the loser's whole file |
| Multi-process access to the store | Yes | **No** — one owning process per volume |
| POSIX modes / ownership / symlinks / xattrs | Native | Sidecar only; invisible to Lix diff/merge/restore |
| A pinned, released server version | N/A (S3) | **No release tag exists** (finding V-1) |
| Version history, branches, merges, checkpoints | Not offered | **Yes — this is the one axis where Lix is strictly better** |

---

## 6. Where Lix is genuinely strong, and what we leaned on

`lix_history()`, `lix_as_of()`, `lix_log()`, `lix_create_checkpoint()`, `lix_branch`,
`createBranch`/`switchBranch`/`mergeBranch`/`mergeBranchPreview`, `undo()`/`redo()`, and
content-addressed chunked storage with cross-branch dedup are all real, all work on the pinned
version, and all are things the JuiceFS backend does not offer at all. A per-volume commit log
with branch + merge + checkpoint + restore is the defensible reason to keep this evaluation
alive, and it is what `GET /v1/volumes/:id/history`, `/branches`, `/branches/:id/merge`,
`POST /:id/restore` and the checkpoint-backed snapshot routes expose.

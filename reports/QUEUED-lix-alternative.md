# QUEUED: Lix-backed alternative backend (starts AFTER the JuiceFS implementation is complete)

Requested 2026-09-19. Separate worktree + feature branch + separate PR into `main`.
Must NOT merge, must NOT replace the existing backend automatically.

## Isolation requirements (hard)
- Separate worktree: `/Users/allenabraham999/pt-uv-lix`, branch `codex/unified-volumes-lix`
- Separate database (e.g. `pt_uv_lix`), separate CP port, separate web port
- Separate bucket prefix under `platinum-storage-bench-disposable` (`uvlix/<runid>/`)
- Separate storage directories on every host; never reuse the JuiceFS mount roots
- Preserve the working implementation and all unrelated workloads

## Step 1 — verify Lix capabilities FIRST (re-verify, do not trust the 0.17.1 snapshot)
Already established for v0.17.1 (see `lix-readiness.md`), to be re-confirmed against whatever version is pinned:
- Alpha. No `@lix-js/server` npm package; server is Rust, container-only.
- **No public API to await server confirmation** of durable remote delivery.
- Closing a partial replica does not wait for network delivery.
- Conflicts resolve last-write-wins in server acceptance order.
- Absent: symlinks, hard links, modes/ownership/xattrs, flock/fcntl, partial/append/truncate
  writes, mmap, multi-process access. JS SDK cannot use SlateDB/S3/RocksDB.

## Step 2 — explicitly enumerate what WE must implement (the deliverable the user asked for)
Name each of these as OUR code, with an owner and a test:
1. **Filesystem adapter** — a FUSE server mapping POSIX onto Lix's whole-file SQL model,
   plus a sidecar for the metadata Lix does not model (modes, ownership, symlinks, xattrs).
   Must state what it CANNOT provide (locks, mmap coherence, atomic append, partial writes).
2. **Synchronization** — how a working tree and Lix history stay coherent while a mounted
   filesystem is being written concurrently; who is the authority; how incoming remote
   changes are prevented from silently overwriting active working files.
3. **Remote durability** — since no ack API exists, an out-of-band mechanism to PROVE a
   change reached the server (e.g. remote mode, or read-back verification against the
   server). **Never fake a flush by sleeping or polling an unrelated status.**
4. Multi-tenancy, authz, quota, and repository discovery — the Lix server README says it
   deliberately implements none of these.

**Do not silently weaken the existing guarantees to make Lix fit.** Where Lix cannot meet a
guarantee the JuiceFS implementation meets, say so explicitly in the report and in the PR body.

## Step 3 — test matrix (sandboxes on allen-metal + jang, midday where appropriate)
Concurrent reads/writes; conflict handling; cross-host visibility; persistence after sandbox
shutdown; restart recovery; network interruption; disk exhaustion; complete storage-node loss.

## Step 4 — bounded, repeatable comparison vs the completed JuiceFS implementation
Cold/warm reads, write latency, remote-persistence latency, concurrency, throughput,
compute-host disk usage, CPU/RAM. Report p50/p95/p99. **Compare only equivalent guarantees**
(reuse `verify/unified-volumes-bench/` and its rung-mismatch refusal).

## Step 5 — deliverables
Working localhost demo; architecture + results report; a SEPARATE PR targeting `main` whose
body states plainly whether this is an **experimental evaluation** or a **production-ready
alternative**. Do not merge. Do not switch the default backend.

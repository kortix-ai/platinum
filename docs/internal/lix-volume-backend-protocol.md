# Lix volume backend — internal component protocol (EXPERIMENTAL)

> **Experimental evaluation only.** This backend is not a replacement for the JuiceFS
> data path. It is selected by configuration and defaults to OFF.

Pinned dependency: `@lix-js/sdk@0.17.1`, `@lix-js/storage-filesystem@0.17.1`,
`ghcr.io/opral/lix-server` (Rust, container-only). Sync protocol 19 / server protocol 11.

## Components

```
guest /mnt/data ──FUSE──> ptlixfs (Go)  ──unix JSON-RPC──┐
                                                          ├─> lixvold (Node, owns the repo)
control plane (Bun) ──HTTP /lixvol/v1──────────────────────┘        │
                                                                    ├─ FilesystemStorage (RocksDB)
                                                                    └─ partial_replica ─> lix-server ─> S3 uvlix/
```

`lixvold` is the **single owner** of every Lix repository: the RocksDB storage lock is
process-exclusive (`LIX_STORAGE_IN_USE`, verified on 0.17.1), so no other process may open
the same path. Every read and write from every component goes through it.

## lixvold HTTP API (`http://127.0.0.1:<port>/lixvol/v1`)

Auth: `authorization: Bearer <PT_LIX_DAEMON_TOKEN>`. Tenancy is enforced by lixvold, not by
Lix: every path is `/v1/orgs/:orgId/volumes/:volumeId/...` and the daemon refuses a volume
whose registered `org_id` differs (Lix itself has no tenancy — see the gap analysis).

| Method + path | Body | Result |
|---|---|---|
| `POST  /volumes` | `{orgId, volumeId, sizeBytes, inodeQuota}` | `{volumeId, repoPath, lixId}` |
| `DELETE /volumes/:id` | | `{deleted:true}` |
| `GET   /volumes/:id` | | `{volumeId, usageBytes, objectCount, inodeCount, branchId, headCommitId}` |
| `PUT   /volumes/:id/files?path=` | raw bytes | `{path, sizeBytes, commitId}` |
| `GET   /volumes/:id/files?path=` | | raw bytes |
| `GET   /volumes/:id/files/stat?path=` | | `{path, type, sizeBytes, etag, lastModified}` |
| `GET   /volumes/:id/files/list?path=&cursor=&limit=` | | `{path, entries[], nextCursor}` |
| `POST  /volumes/:id/files/mkdir` | `{path}` | `{path, type:'directory'}` |
| `DELETE /volumes/:id/files` | `{path, recursive}` | `{path, deleted, recursive, commitId}` |
| `POST  /volumes/:id/files/copy` | `{sourcePath, destinationPath}` | `{commitId}` |
| `POST  /volumes/:id/files/move` | `{sourcePath, destinationPath}` | `{commitId}` — **atomic** (single `UPDATE lix_file SET path`) |
| `GET   /volumes/:id/sync` | | `SyncStatus` (below) |
| `POST  /volumes/:id/sync/barrier` | `{commitId?, timeoutMs}` | `DurabilityProof` (below) |
| `GET   /volumes/:id/history?limit=&path=` | | `{entries[]}` |
| `POST  /volumes/:id/checkpoints` | `{}` | `{commitId}` — `SELECT commit_id FROM lix_create_checkpoint()` |
| `GET   /volumes/:id/checkpoints` | | `{checkpoints[]}` |
| `POST  /volumes/:id/restore` | `{commitId}` | `{restoredFiles, commitId}` — via `lix_as_of()` write-back |
| `GET   /volumes/:id/branches` | | `{branches[]}` |
| `POST  /volumes/:id/branches` | `{name, from?}` | `{branchId}` |
| `POST  /volumes/:id/branches/:branchId/merge` | `{sourceBranchId, preview?}` | `MergeBranchReceipt` |

Every unsupported operation returns HTTP 409 with
`{"error": "...", "code": "lix_unsupported_operation", "operation": "<name>", "reason": "<verbatim Lix limitation>"}`.
**No silent no-ops.**

### SyncStatus

```json
{
  "mode": "partial_replica" | "remote" | "local_only",
  "state": "inactive|running|stalled|failed|stopped",
  "appliedCursor": 0, "observedCursor": 0,
  "failures": {}, "terminalError": null,
  "localHeadCommitId": "…",
  "lastProvenRemoteCommitId": "…" | null,
  "lastProvenAt": "…" | null,
  "unprovenCommits": 3
}
```

`appliedCursor`/`observedCursor` are **inbound** server-repository cursors. They are NOT an
acknowledgement of our own writes — see the gap analysis. `lastProvenRemoteCommitId` is
produced only by the barrier below.

### DurabilityProof — the honest barrier

Lix has no API to await server confirmation for a partial replica. The barrier therefore
performs an **out-of-band server read-back of a specific commit id**:

1. Take the local head commit id (`ExecuteResult.commit.after` of the last write, or
   `SELECT commit_id FROM lix_branch WHERE id = <active>`).
2. Open a **separate `mode: "remote"` handle** against the same `lix_id` on the lix-server.
   A remote handle executes on the server; it has no local replica.
3. `SELECT id FROM lix_commit WHERE id = $1` over that remote handle, and additionally
   `SELECT length(content) FROM lix_file WHERE path = $1` for a named file when the caller
   supplied one.
4. Retry until `timeoutMs`.

```json
{ "proven": true,  "commitId": "…", "method": "remote_read_back", "elapsedMs": 412,
  "serverUrl": "…", "verifiedFiles": 1 }
{ "proven": false, "commitId": "…", "method": "remote_read_back", "elapsedMs": 30000,
  "code": "lix_durability_unproven",
  "reason": "the commit was not observable on the server within the barrier timeout" }
```

**`proven:false` is returned as an HTTP 504 with `code: lix_durability_unproven`.** The
barrier never reports success from a sleep, from `syncHealth()`, or from any status that is
not a read-back of that exact commit id on the server. If no server is configured, the
barrier returns `409 lix_no_remote_configured` — never `proven:true`.

## ptlixfs ↔ lixvold (unix socket, newline-delimited JSON)

`ptlixfs` keeps POSIX state Lix does not model in a **sidecar** file
(`<repo>/.ptlixfs/meta.json`, itself a tracked `lix_file` so it travels with history):
mode bits, uid/gid, symlink targets, hard-link groups, xattrs, mtime.

Write model: **buffer-on-open, whole-file flush on `release()`/`fsync()`**. Lix `content` is
whole bytes per row; there is no partial write, no append, and no truncate at the SQL layer.

Refused with `ENOSYS`/`EOPNOTSUPP` and logged (never silently succeeded):
`flock`, `fcntl(F_SETLK)`, `mmap(MAP_SHARED)` write-back coherence, `O_DIRECT`.

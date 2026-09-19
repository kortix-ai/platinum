# lixvold — EXPERIMENTAL Lix volume daemon

> **Experimental evaluation only.** This is not a replacement for the JuiceFS data
> path, it is not on any production path, and it defaults to OFF. Nothing here has
> run on a live host.

`lixvold` is the single owning process of every Lix volume repository on a host. It
serves the HTTP API in `docs/internal/lix-volume-backend-protocol.md` on
`127.0.0.1:${PT_LIX_DAEMON_PORT:-3094}` under `/lixvol/v1`.

It exists because Lix gives us history, checkpoints, branching and a sync protocol —
and gives us **no** tenancy, **no** quota, **no** authorization, and **no**
acknowledgement that our writes reached a server. Everything in that second list is
implemented here, at the only place that can see all of it.

```
control plane (Bun) ──HTTP /lixvol/v1──> lixvold ──┬─ FilesystemStorage (RocksDB)
guest /mnt/data ──FUSE──> ptlixfs ─────────────────┘  └─ partial_replica ─> lix-server
```

## Running it

```bash
export PT_LIX_DAEMON_TOKEN=...            # required; the daemon refuses to start without it
export PT_LIX_DATA_DIR=/var/platinum/lix  # default
bun src/index.ts
```

| Variable | Default | Meaning |
|---|---|---|
| `PT_LIX_DAEMON_TOKEN` | *(required)* | Bearer token for every route but `/health`. |
| `PT_LIX_DAEMON_TOKEN_FILE` | *(none)* | Preferred: read that token from a file instead, keeping it out of the environment. |
| `PT_LIX_DATA_DIR` | `/var/platinum/lix` | Root of all repositories. Never a JuiceFS path. |
| `PT_LIX_DAEMON_PORT` | `3094` | Bound on `127.0.0.1` only. |
| `PT_LIX_MAX_OPEN_REPOS` | `32` | LRU cap on simultaneously open repositories. |
| `PT_LIX_REPO_IDLE_CLOSE_MS` | `300000` | Idle close. |
| `PT_LIX_MAX_FILE_BYTES` | `268435456` | Hard cap on a single object. |
| `PT_LIX_SERVER_URL` | *(none)* | lix-server base URL. Without it, durability can never be proven. |
| `PT_LIX_SERVER_TOKEN` | *(none)* | Sent as `authorization: Bearer …` to the lix-server. |
| `PT_LIX_SERVER_TOKEN_FILE` | *(none)* | Preferred: read that token from a file instead. |
| `PT_LIX_BARRIER_TIMEOUT_MS` | `30000` | Default barrier deadline. |

A repository lives at `${PT_LIX_DATA_DIR}/<orgId>/<volumeId>/repo`. `loadConfig()`
refuses a data dir inside `/var/lib/platinum/juicefs`, `/var/platinum/juicefs` or
`/mnt/pt-share`, and `repoPathFor()` refuses any id that would resolve outside the
data dir.

```bash
bun test          # 62 tests; the live-server tests skip unless the two vars below are set
bunx tsc --noEmit

# Also run the tests that need a real lix-server:
PT_LIX_TEST_SERVER_URL=http://127.0.0.1:8099 \
PT_LIX_TEST_SERVER_TOKEN_FILE=/path/to/token \
  bun test test/server-durability.test.ts

# And the replica/origin tests (slower; same two vars plus):
PT_LIX_TEST_RECONNECT=1 bun test test/reconnect.test.ts
```

## What it guarantees

- **One owner.** Lix's filesystem storage takes a cross-process exclusive RocksDB
  lock — **but only when opened with `syncAllFiles: true`**. With `syncAllFiles:
  false` the lock is silently not taken and a second process destroys the repository
  (reproduced; see "Verified Lix behaviour"). `src/repo.ts` always passes `true`, so
  `lixvold` is the only process that may open a volume and a second one is refused
  with `409 lix_storage_in_use`.
- **Serialized operations.** Every operation on a volume runs under that volume's
  mutex. A whole-file write is a read-modify-write, so this is what keeps parallel
  writers from interleaving, and what makes the quota check non-racy.
- **Tenancy that does not leak.** A volume owned by another org answers `404` with
  the *same body* as a volume that does not exist. Never `403`.
- **Quota before the commit.** Byte and inode quotas are checked before the statement
  that would commit. A refused write leaves no commit behind (pinned by a test that
  compares `headCommitId` across the refusal).
- **Atomic single-file move.** One `UPDATE lix_file SET path`, one commit. The file is
  never at both paths and never at neither.
- **Deterministic etag.** `sha256` hex of the content bytes.
- **Honest failure.** Every operation Lix cannot perform is refused with `409
  lix_unsupported_operation` and the verbatim limitation. There are no silent no-ops.

## Server-backed volumes

With `PT_LIX_SERVER_URL` set, `POST /volumes` creates the repository **on the
lix-server first** (`createLix`) and uses the id the server assigns; a local
partial replica is then attached to `<base>/lix/<lixId>`. A local-only repository
would carry a locally generated `lix_id` the server has never heard of, so this
order is not optional. If the server refuses, the create fails with `502
lix_server_create_failed` and no volume is registered. `DELETE /volumes/:id` deletes
the hosted repository too (`deleteLix`) and reports `remoteDeleted` /
`remoteDeleteError` rather than leaking it silently.

The barrier opens **one** remote handle and reuses it across attempts: a handle per
attempt costs a round trip each time and loads the same connection the replica worker
is uploading through.

**The server URL is not a movable detail.** A partial replica is bound to the
authority origin it was created against. Opening the same local replica against a
different URL — even a proxy proven transparent for a remote handle — fails, in one of
two ways Lix has been observed to use: the attach is refused with
`LIX_PARTIAL_REPLICA_ADMISSION_MISMATCH: configured authority differs from durable
partial admission`, or it attaches and the first read fails with
`LIX_PARTIAL_REPLICA_OFFLINE: missing input requires a configured authority`. Creating
through a different origin is refused outright with `LIX_SERVER_PROTOCOL_ERROR:
created repository URL must match its ID and server origin`. Moving the lix-server
behind a new host, port or load balancer therefore invalidates every existing local
replica. The daemon degrades such a volume to `local_only`, names the cause in
`serverAttachError`, and marks it `uploadStalled` — it never reports a healthy
partial replica against the wrong origin.

**A replica recovers from a server outage by itself.** Measured on the evaluation
rig, with the server stopped and restarted out of band while the handle stayed open
throughout:

| | |
|---|---|
| baseline barrier | proven in 86 ms |
| server stopped, write made locally | succeeded locally, nothing on the server |
| barrier during the outage | `proven: false` after 5012 ms, `LIX_TRANSPORT_NETWORK` |
| server restarted, **same still-open handle** | the during-outage commit proven **9 ms** later |
| `syncHealth` afterwards | `state: "running"`, `failures: {}` |
| close and reopen the replica instead | proven in 4 ms |

So an outage does not strand writes and needs no intervention: the replica reconnects
and delivers. What it does mean is that between the local acknowledgement and that
delivery, the only copy is this host's disk — see the SIGKILL result below.

**Stalled replicas.** `GET /sync` reports `uploadStalled`, `stalledForMs` and
`stallSignature`, derived from `syncHealth()` — and also raised when a server is
configured but the volume fell back to `local_only`, because its writes are not
leaving the host either way. These are a **warning only**: their absence is never
evidence of durability, and their presence is not evidence of a permanent failure. A
stall right after an attach is normal and clears itself (`descriptor:
LIX_ERROR_SYNC_TRANSPORT`), and so does an outage.

`POST /volumes/:id/sync/reattach` reopens the replica, and the barrier does the same
automatically — at most once per call, only when a stall is actually reported,
flagged as `reattached: true`. Treat both as a cheap second chance that removes doubt,
not as the remedy for a stall that would otherwise be permanent: the evidence says a
stall usually is not. Neither ever counts as proof; the proof is still a server
read-back.

## What it CANNOT guarantee

Read this section before trusting anything to this backend.

1. **Durability is only ever *proven*, never assumed — and it cannot be proven at
   all without a lix-server.** Lix 0.17.1 exposes no acknowledgement of our own
   writes: `syncHealth()` reports the **inbound** cursors of the local replica worker
   (`appliedCursor`/`observedCursor`), so it can read `running` while nothing of ours
   has left the host. The barrier therefore does the only sound thing available — an
   out-of-band read-back of the exact commit id over a separate `mode: "remote"`
   handle — and:
   - with no server configured it returns `409 lix_no_remote_configured`, never
     `proven: true`;
   - if the commit is not readable on the server before the deadline it returns
     `504 lix_durability_unproven` with `proven: false`.

   There is no sleep-and-succeed path anywhere in the code.
2. **`proven: true` has been demonstrated against a real lix-server, but only on a
   dev rig.** Measured across five runs: **904, 913, 926, 1004 and 1089 ms**, first
   attempt each, with every proof independently confirmed by a separate remote handle
   in the test. `test/server-durability.test.ts` covers it and skips unless
   `PT_LIX_TEST_SERVER_URL` and `PT_LIX_TEST_SERVER_TOKEN_FILE` are set, so the
   default suite proves only the honest *failure* modes. A fake server is not
   possible: the protocol is parsed inside the Rust binding, which rejects a
   hand-built descriptor with `LIX_SERVER_PROTOCOL_ERROR`.
3. **A partial-replica attach failure degrades to local-only, loudly.** If
   `PT_LIX_SERVER_URL` is set but the replica cannot attach, the volume is opened
   local-only and `GET /sync` reports `mode: "local_only"` with `serverAttachError`
   set. It never reports replication that is not happening. A half-completed attach
   can still hold the RocksDB lock, in which case the open returns `503
   lix_server_attach_failed` naming the attach error rather than blaming a phantom
   second process.
4. **A locally acknowledged write can exist only on this host.** Measured against a
   real server: after `SIGKILL` immediately following an acknowledged `PUT`, the
   commit was **not** on the server; a fresh daemon on the same data directory then
   uploaded it and the barrier proved it. So the write survives the crash locally and
   syncs on restart, but between the local acknowledgement and the upload there is a
   window in which the only copy is that host's disk, and nothing in the local
   acknowledgement tells you you are in it. That window is exactly what the barrier
   exists to close, and the only way to know you are out of it is to call it. An
   ordinary server outage does not widen it into a loss — the replica reconnects and
   delivers — but a host lost while inside it takes the write with it.
5. **No POSIX semantics.** Lix models a file as one row of whole bytes at a unique
   path. There is no partial write, no append, no truncate, no offset write, no mode
   bits, no uid/gid, no symlink, no hard link, no xattr and no advisory lock. Every
   one of those is refused with its own reason (`src/unsupported.ts`); POSIX state is
   `ptlixfs`'s sidecar problem, not this daemon's.
6. **Whole-file I/O, in memory.** `GET` streams the response body in 64 KiB chunks,
   but the read underneath it is one whole `lix_file.content` row held in memory, and
   a `PUT` buffers the whole request body. `Range` requests are refused rather than
   implying a partial read. Large objects cost memory proportional to their size;
   `PT_LIX_MAX_FILE_BYTES` is the only backstop.
7. **No directory copy and no directory move.** Lix 0.17.1 refuses a DML predicate
   other than equality/`LIKE` on `lix_file` (`LIX_UNSUPPORTED_SQL` on
   `starts_with(...)`), so a subtree rename cannot be expressed as one atomic
   statement. Both are refused rather than emulated non-atomically.
8. **Restore is a write-back, not a branch reset.** Lix 0.17.1 has no "reset branch to
   commit". `POST /restore` reads `lix_as_of('lix_file', <commit>)` and writes those
   rows onto the live branch in one transaction, deleting files that did not exist at
   that commit. It therefore *adds* history rather than rewinding it, and it restores
   file content and the directory tree only — not anything Lix does not model.
9. **Merge always merges into the active branch.** `lix.mergeBranch()` takes only a
   source. To merge into a non-active branch the daemon switches the repository's
   active branch to the target first. That switch is unwound on every path except a
   merge that actually succeeded — a preview writes nothing, and a merge that throws
   must not leave the volume pointing somewhere nobody asked for. Only a successful
   merge leaves the target active, and the response says so in `activeBranchId`.
10. **`unprovenCommits` is capped.** It is the position of the last proven commit in
   `lix_log()`; with nothing ever proven it is the commit count, scanned up to 1000.
11. **Deleting a volume deletes its data.** `DELETE /volumes/:id` closes the handle,
    forgets the registration and removes the volume directory. There is no undo and
    no soft delete.
12. **The registry is a local JSON file.** `${PT_LIX_DATA_DIR}/registry.json`, written
    durably (temp → fsync → rename → fsync dir). It is per-host state: it does not
    replicate, and a host that loses it loses the org→volume ownership mapping.
13. **`/.lix` is invisible.** Lix's own repository namespace (its README, plugins and
    app_data) is real repository content. It is hidden from listings and excluded
    from quota, so a tenant's reported usage is smaller than the repository on disk.

## Verified Lix 0.17.1 behaviour this depends on

Everything below was reproduced on this machine against `@lix-js/sdk@0.17.1` before
being relied on.

- SQL is DataFusion-flavoured: parameters are `$1`, `$2`; there is no `sqlite_master`;
  `information_schema` works. `starts_with`, `strpos`, `substr`, `octet_length` and
  `length` are available in `SELECT`.
- `lix.execute()` returns `{columns, rows, rowsAffected, notices, commit}` where
  `commit` is `{before, after}` for a write and `null` for a read. `commit.after` is
  the anchor for the durability barrier.
- `lix_file.content` comes back as a real `Uint8Array` under the native binding and as
  an index→byte object map under others. `toBytes()` handles both.
- Writing `lix_file` auto-creates the `lix_directory` rows for every parent.
- `INSERT` onto an existing path raises `LIX_ERROR_UNIQUE`, so a `PUT` is
  exists-check + `UPDATE`/`INSERT` under the volume mutex.
- `DELETE`/`UPDATE` accept `=` and `LIKE` predicates only; `starts_with()` in a DML
  `WHERE` raises `LIX_UNSUPPORTED_SQL`. Recursive delete therefore selects ids first
  and deletes by id inside one transaction, which lands as one commit.
- `SELECT commit_id FROM lix_create_checkpoint()` is the only way to checkpoint;
  `lix_commit` is read-only.
- `lix_history('lix_file')` and `lix_as_of('lix_file', $1)` work; `lix_as_of` on a
  commit this repository does not have raises `LIX_SYNC_HISTORY_REQUIRED`, which the
  daemon maps to `404`.
- `lix_log()` returns the active branch's chain with `position` 0 at the head.
- A `mode: "remote"` handle requires a URL of exactly `<base>/lix/<uuid>` and probes
  `GET <base>/lix/v1/<uuid>/`.
- **A partial replica of a hosted repository reports its own local `lix_id`, which is
  not the id the server knows it by.** Addressing the server with the value read from
  the local `lix_key_value` fails every remote call with `LIX_NOT_FOUND` while the
  data is in fact on the server (reproduced against a real lix-server: the barrier
  timed out for 60 s on `LIX_NOT_FOUND` while an independent read-back using the
  server-assigned id found the commit immediately). `RepoHandle.lixId` is therefore
  always the registered, server-assigned id; the local one is kept as `localLixId`
  for diagnostics only.
- **`syncHealth()` is wrong in both directions.** It reports `state: "stalled"` with a
  `descriptor: LIX_ERROR_SYNC_TRANSPORT` failure immediately after a partial-replica
  open while the data propagates fine, and it has been observed reporting `state:
  "running"` with zero failures **while the server was completely down**. It is a
  hint, never a durability signal.
- A partial replica reconnects after a server outage on its own: a handle held open
  across a stop/restart delivered its during-outage commit 9 ms after the server
  returned (measured on the rig).
- **`FilesystemStorage({ syncAllFiles: false })` silently disables the cross-process
  RocksDB lock.** With it, a second process opens the same repository successfully,
  re-initializes it, and the first process's data is gone on the next open
  (reproduced). With the default `syncAllFiles: true` the second process is correctly
  refused with `LIX_STORAGE_IN_USE`. `src/repo.ts` therefore always passes `true`;
  do not "optimise" that away.

## Branches, and the one way to make a volume look empty

Lix keeps internal branches in `lix_branch` with `hidden = true` — notably `global`
(`ffffffff-ffff-7fff-bfff-ffffffffffff`). They are not volume branches, and a volume
left sitting on one reports itself **empty through every read path**: `usageBytes: 0`,
`objectCount: 0`, files 404, history empty. There is no request in this protocol that
moves the active branch, so that state used to be a dead end.

Three things keep it from happening, and one repairs it if it already did:

- `GET /volumes/:id/branches` **omits hidden branches**, so a client cannot offer one
  as a merge target. `?includeHidden=true` returns them, each marked `hidden: true`.
- A merge naming a hidden branch as target **or** source is refused with `409
  lix_hidden_branch` naming the branch and the role. It is never attempted.
- A merge that throws unwinds the active-branch switch it made.
- On open, a repository whose active branch is hidden is switched back to `main` (or
  the first non-hidden branch) and the repair is logged. A volume stranded by an
  earlier failure becomes readable again the next time it is opened.

**A preview never claims it committed.** `lix.mergeBranchPreview()` reports
`outcome: "mergeCommitted"` for a merge it did not perform. The daemon rephrases a
preview's outcome as `alreadyUpToDate` / `wouldFastForward` / `wouldCommitMerge`,
adds `wrote: false`, and keeps the raw value as `lixOutcome`. A real merge carries
`wrote: true` and Lix's own wording.

## Logging

Every response of 500 or more is logged as one line with the status, the daemon's
error code, the underlying error code, the operation, the org, the volume and the
message, followed by the stack:

```
[lixvold] ERROR status=500 code=lix_internal_error err_code="EEXIST" op="GET /orgs/acme/volumes/v1" org="acme" volume="v1" message="..."
```

A 5xx the daemon returned **deliberately** — a dependency failure (502
`lix_server_create_failed`) or an honest barrier timeout (504
`lix_durability_unproven`) — is logged as one `[lixvold] REFUSED` line with no stack,
so real faults are not buried under them. Deliberate refusals below 500 are not logged
at all: they are the API working.

Nothing that could carry a secret or file content is ever logged: no headers, no
bodies, no tokens, no file paths. A Node error code such as `EEXIST` is reported as
`lix_internal_error`, not as a Lix engine error: a broken disk is not an engine
failure.

## Operating the lix-server (evaluation rig)

Observed while testing against a real `ghcr.io/opral/lix-server`:

- **A hard kill does not self-heal.** The SlateDB cache root is not released, and the
  restarted process refuses with `SlateDB cache root <dir> is already owned by another
  lix-server process; configure a distinct SLATEDB_CACHE_DIR`, then sits in an
  unbounded `object_store` retry loop **without ever binding its port**. The failure
  mode is a process that looks alive but never becomes ready. The restart that worked
  needed **both** the configured cache directory **and** `/tmp/lix-server-slatedb-cache`
  removed.
- **Start it so it outlives its parent shell**, from a script file with `setsid … &
  disown`, and then **poll for the port** before declaring it up. A start command that
  dies with its shell leaves exactly the same symptom: something that looks alive and
  never binds.
- A server that is down this way is indistinguishable, from the client side, from one
  that is merely slow — which is why the barrier only ever believes a read-back.
- While the server is unreachable, `POST /volumes` fails with `502
  lix_server_create_failed` and no volume is registered — existing volumes keep
  serving reads and writes locally, and the barrier keeps refusing honestly.

## Layout

| File | Role |
|---|---|
| `src/index.ts` | Entrypoint: config, server, signal handling. |
| `src/server.ts` | The `/lixvol/v1` HTTP surface. |
| `src/repo.ts` | Per-volume repository owner: lazy open, LRU cap, idle close, mutex. |
| `src/files.ts` | put / get / stat / list / mkdir / delete / copy / move. |
| `src/durability.ts` | `GET /sync` and the honest barrier. |
| `src/history.ts` | History, checkpoints, restore, branches, merge. |
| `src/tenancy.ts` | Registry, token check, org ownership, quota. |
| `src/unsupported.ts` | Every refusal, with its verbatim Lix limitation. |
| `src/paths.ts` | Path normalization and the reserved `/.lix` namespace. |

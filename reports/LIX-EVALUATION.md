# Lix-backed volume backend — evaluation

Date: 2026-09-19. Branch `codex/unified-volumes-lix`. Pinned: `@lix-js/sdk@0.17.1`,
`@lix-js/storage-filesystem@0.17.1`, `ghcr.io/opral/lix-server` image `main`
(built 2026-09-18T19:59Z — see finding V-1: the server publishes **no release tag**).

> ## Verdict: EXPERIMENTAL EVALUATION ONLY. Not a production-ready alternative.
>
> This is not a judgement about polish. Six measured results make it a verdict.
>
> **1. A volume holds about 60 MiB of total content.** Past that, every write fails —
> including a four-byte one. Measured on a disk with 879 GB free, across four file shapes
> that all hit the same cumulative wall: 63 x 1 MiB, 511 x 128 KiB, 16 x 4 MiB, 4 x 16 MiB.
> Deleting content restores writability, so it is a capacity cliff rather than a brick, but
> the configured quota (8 GiB on the demo rig) is fiction. **Worse, one object above
> ~48 MiB destroys the repository permanently**: the row commits, its sync fails, and the
> repository can never be opened again, surviving a daemon restart. One acceptance run
> destroyed a volume exactly this way. This alone ends the discussion for a volume product.
>
> **2. A locally acknowledged write was absent from the server in 5 of 5 SIGKILL runs.**
> The JuiceFS backend's acknowledged write is synchronously S3-durable. Lix's is not, and
> nothing in the acknowledgement tells the caller which state they are in.
>
> **3. Two replicas writing the same file: one side's bytes were discarded**, and neither
> client was told which — both saw only an error whose own message says the commit outcome
> is unknown. Concurrent writers are the core promise of a shared volume.
>
> **4. A server-backed volume is destroyed for good at about 350 files.** Writing 16-byte
> files through the mount onto a partial replica, the first failure came at file #350 with
> `LIX_PARTIAL_READ_INTEREST_LIMIT` — at **87 KB of content**, so it is a retained-read
> *count* limit with nothing to do with bytes. After it fires, **writes, deletes and reads
> all fail permanently**, at the mount and at the daemon alike, and deleting files does not
> recover it. Sync still reports `running` with no failures. A volume that crosses that
> line must be recreated. This is the blocker for replicated mode, and it is worse than
> the capacity cliff, which is at least recoverable.
>
> **5. `syncHealth()` reported `state:"running"` with zero failures while the server was
> completely down.** The only health signal the SDK offers is not one.
>
> **6. Small files cost 66 ms each at the daemon and 23 ms through the mount, with 122x
> on-disk amplification.** A build tree, a `git clone` or a log directory is exactly the
> shape this backend is worst at.
>
> Two things the evidence does **not** support, and which earlier drafts of this report got
> wrong: a replica held open across a server outage *does* reconnect and converge (proven
> 9 ms after the server returned), and the capacity cliff is *recoverable* by deleting
> content. Both corrections are in §3.
>
> What Lix *is* good at — a real commit log per volume, with branches, merges,
> checkpoints and restore-to-a-commit — is genuinely better than anything the JuiceFS
> backend offers, and it works. That is the reason to keep this branch alive as an
> experiment rather than delete it.

Companion documents: `reports/lix-gap-analysis.md` (what Lix does not provide and who
owns each piece), `docs/internal/lix-volume-backend-protocol.md` (component contract),
`hosts/ptlixfs/README.md` (the POSIX matrix), `hosts/lix-volume-daemon/README.md`.

---

## 1. What was built

Behind the **existing** Platinum volume contracts, selected by configuration, defaulting
to off (`flags.lix_volumes_enabled = false`). The JuiceFS backend is untouched.

```
guest /mnt/data ──FUSE──> ptlixfs (Go) ──HTTP──┐
                                                ├─> lixvold (Bun/TS, sole repository owner)
control plane :3092 ──HTTP /lixvol/v1──────────┘        ├─ FilesystemStorage (RocksDB) on the host
                                                        └─ partial_replica ─> lix-server ─> S3
```

| Component | Path | What it is |
|---|---|---|
| `lixvold` | `hosts/lix-volume-daemon/` | The single owning process per repository (the RocksDB lock is cross-process exclusive). Serves file operations, the durability barrier, history, checkpoints, branches, merge, restore. Supplies tenancy, authorization and quota, none of which Lix or the Lix server provide. |
| `ptlixfs` | `hosts/ptlixfs/` | A FUSE server mapping POSIX onto whole-file rows, with a sidecar for modes, ownership, times, symlinks, hard-link groups and xattrs. Refuses what the model cannot express. |
| Control plane | `apps/api/` | `driver='lix'` on a `type='shared'` volume, behind the same routes and the same response projections. Adds `/sync`, `/sync/barrier`, `/history`, `/branches`, `/branches/:id/merge`, `/restore`. Migration `0103`. |
| Clients | `packages/sdk-ts`, `packages/sdk-py`, `packages/cli`, `apps/web` | Same method names, same commands. An unproven barrier throws, exits non-zero, and renders red. |
| Demo rig | `infra/lix-demo/` | CP on **3092**, dashboard on **3093**, database `pt_uv_lix`, own generated secrets, start/stop/reset/seed/check. |
| Benchmark | `verify/unified-volumes-bench/` | Imported from `codex/uv-bench`, rung-mismatch refusal intact. |

Isolation held throughout: database `pt_uv_lix`, ports 3092/3093/3094, object prefix
`uvlix/`, host data under a dedicated root. Configuration **refuses to admit a volume**
if the bucket is `platinum-local-storage` or the prefix does not begin `uvlix/`. No
JuiceFS mount, host agent, or sandbox that this work did not create was touched.

---

## 2. How the measurements were taken

**The lix-server does not publish a release tag.** `ghcr.io/opral/lix-server:latest`
returns HTTP 404; the tag list holds only `main` and per-commit `sha-…`/`content-…`
tags, linux/amd64 only. The `main` image was pulled by digest, its layers extracted, and
the `lix-server` binary run natively on `midday-hot-storage` (Ubuntu 24.04, kernel 6.8,
16 vCPU, 60 GB RAM). Nothing was installed system-wide on that host and no service was
started or stopped.

**Object store.** The Scaleway disposable bucket returned `AccessDenied` for the
credentials available to this session, from the Mac *and* from the Linux host, **including
at the pre-existing known-good prefix** — a pre-existing credential/bucket-policy
condition, not something this work introduced (cf. the known IP-scoped bucket-policy
behaviour on Scaleway). The lix-server was therefore backed by a single-node **Garage
v1.1.0** object store on the same Linux host. Every S3-related number below is against
that local store and is **optimistic relative to a real remote bucket**; it is labelled so.

**Runtime constraint discovered on the way.** `createLix({ server })` throws
`DataCloneError: The object can not be cloned.` from inside the SDK's own worker
(`dist/worker/entry.node.js` `postMessage`) **under Bun 1.2.21**, and the identical call
succeeds under **Bun 1.4.2** and under Node 22.14. Verified in both directions. A
server-backed volume is therefore impossible on an older Bun, with a failure that names
neither Lix nor the server — worth pinning in any deployment.

Two client positions were measured:

- **co-located** — client, lix-server and object store all on the Linux host, RTT ≈ 0.
  This is the number that isolates Lix's own cost.
- **cross-continent** — client on the Mac, server on the Linux host over Tailscale,
  measured RTT **≈ 270 ms**. Context only.

---

## 3. Measured results

### 3.1 Latency, co-located (client + server + object store on one Linux host)

| Operation | p50 | p95 | p99 | n |
|---|---|---|---|---|
| Local 4 KiB write, commit acknowledged | 22.5 ms | 26.6 ms | 27.8 ms | 50 |
| **Time to remote proof** after that write (read-back of the exact commit id) | 22.7 ms | 29.1 ms | 67.8 ms | 50 |
| Warm read, 4 KiB, through the partial replica | 11.0 ms | 11.8 ms | 20.1 ms | 50 |
| Read, 4 KiB, remote mode (a server round trip) | **1.1 ms** | 4.1 ms | 4.1 ms | 20 |
| `lix_create_checkpoint()` | 10.1 ms | 16.0 ms | 16.0 ms | 10 |
| Partial-replica open | 527 ms (single sample) | | | 1 |

**The third and fourth rows are the surprise.** Reading a 4 KiB file through the *local*
partial replica is ten times slower than asking the server over the network. The local
replica is not a cache in the sense that word usually implies; it carries a fixed
per-query overhead that dominates at small sizes. This matches the maintainers' own
published QA finding and is a property of the design, not of our adapter.

### 3.2 Latency, cross-continent (client on the Mac, ~270 ms RTT) — context only

| Operation | p50 | p95 | p99 |
|---|---|---|---|
| Local 4 KiB write | 12.6 ms | 29.1 ms | 94.9 ms |
| Time to remote proof | 603.7 ms | 1000.4 ms | 1364.4 ms |
| Warm local read | 7.2 ms | 9.0 ms | 45.6 ms |
| Remote-mode read | 154.2 ms | 309.1 ms | 309.1 ms |
| Partial-replica open | 4.0–4.5 s | | |

Time-to-proof is roughly two round trips. In this topology the barrier is a
several-hundred-millisecond operation, so it is a checkpoint primitive, not a per-write one.

### 3.3 Write amplification — the cost of a model with no partial writes

Local-only repository, one byte changed in an existing file, eight times:

| File size | Insert | Rewrite p50 | Rewrite p95 | Disk growth for 8 one-byte edits |
|---|---|---|---|---|
| 64 KiB | 5.6 ms | 5.5 ms | 7.5 ms | 0.5 MiB |
| 1 MiB | 9.4 ms | 8.4 ms | 11.1 ms | 8.0 MiB |
| 8 MiB | 26.7 ms | 32.5 ms | 34.4 ms | 32.0 MiB |

Disk growth is linear in file size × number of edits. Eight one-byte edits to an 8 MiB
file cost **32 MiB on disk**. There is no partial write to express; the model is
whole-file-per-row, so this is structural.

### 3.4 Small-file scaling and on-disk footprint

Local-only repository, 5,000 files of 512 B:

- Completed all 5,000. **Total 363.7 s.** Per insert: p50 **66.3 ms**, p95 151.8 ms, p99 159.3 ms.
- Logical bytes **2,561,308** → on disk **313,852,381** = **122.5× amplification**.
- A checkpoint did **not** compact it: 313,852,381 → 313,853,775 bytes.
- Reopen after a clean close: **286 ms**, all 5,001 files intact.

A 66 ms median for writing a 512-byte file is the number to hold on to. A `git clone`,
an `npm install`, or a build tree is thousands of small files.

### 3.5 Hard limits reached

| Limit | Result |
|---|---|
| **Total volume content ceiling** | **~60 MiB of cumulative content, after which every write fails — including a 4-byte one.** Measured on a filesystem with 879 GB free, across four shapes that all hit the same cumulative wall: 63 x 1 MiB; 511 x 128 KiB (63.9 MiB); 16 x 4 MiB (first failure at the write that would take the volume to 64 MiB, last good total 60 MiB); 4 x 16 MiB (fails on the 4th). Always `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping `LIX_READ_RESOURCE_EXHAUSTED` — *"buffered read result exceeds its byte or row budget"*. **Deleting content restores writability**, verified both at the daemon and through the FUSE mount, so it is a capacity cliff, not a brick. The configured quota is therefore fiction: `ptlixfs` now clamps `statfs` to the real capacity and reports **ENOSPC** rather than promising the configured size. **This is a property of `FilesystemStorage`, the only durable storage backend the JS SDK can use**; an in-memory repository accepted a single 140 MiB value without complaint. |
| **A single oversize object destroys the repository permanently** | Writing one object above ~48 MiB commits the row and then fails its sync, after which the repository **cannot be opened again at all** — `failed to open Lix repository: buffered read result exceeds its byte or row budget` — and it survives a daemon restart. One acceptance run destroyed a volume exactly this way. `ptlixfs` now refuses any single file above 48 MiB with **EFBIG before a byte is sent**, so a guest cannot reach it; that guard is ours, not Lix's. |
| **Maximum single file size** | 48 MiB succeeds (93 ms write+read); one 48 MiB object followed by a dozen 16-byte writes is fine. **64 MiB, 96 MiB and 128 MiB all fail** with `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping `LIX_READ_RESOURCE_EXHAUSTED` — *"buffered read result exceeds its byte or row budget"* — carrying `retryable: false` and the hint *"Do not automatically retry this request; a mutation may still have completed."* |
| **Partial-replica volume destruction** | A server-backed volume is **permanently destroyed at roughly 350 files**. At the SDK layer, 383 consecutive 512 B inserts; through the FUSE mount, 16-byte files failed first at file **#350**, at `objectCount: 351` and **87,550 bytes** — a retained-read *count* limit, unrelated to bytes. Always `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping `LIX_PARTIAL_READ_INTEREST_LIMIT`. Afterwards **writes, deletes and reads all fail**, at the mount and directly at the daemon (`DELETE` 500, `GET` 500), and **deleting files does not recover it**. `GET /sync` still reports `state: running` with no failures. The same 5,000-file workload against a **local-only** repository completed without error, so this belongs to replicated mode specifically. `ptlixfs` latches such a volume as wedged and returns `EIO` rather than `ENOSPC`, because `ENOSPC` would tell the caller to free space, which is precisely what cannot be done. |
| **lix-server open-repository cap** | The server logs `max_open_lixes=32` at boot, with a 60 s idle eviction and one SlateDB runtime per open repository. Not exceeded in testing; **NOT MEASURED** under load. |

Both failures arrive as *"the storage commit outcome is unknown"*, i.e. the client is told
the write may or may not have applied. The control plane classifies both rather than
guessing: the interest limit becomes a `409` marked not-retryable, the bare unknown
outcome a `502` that says the outcome is unknown.

### 3.6 Durability and crash behaviour

| Scenario | Result |
|---|---|
| **Process SIGKILLed immediately after a locally acknowledged write** | The commit was **absent from the server in 5 of 5 runs.** |
| The same data directory reopened by a fresh process afterwards | The replica uploaded the pending commit and the barrier then honestly proved it. The bytes are not destroyed; the exposure is the window in which they exist only on that one host, and **nothing in the local acknowledgement signals that you are in it.** |
| `close()` immediately after a write | Returned in 382 ms; the commit happened to become visible on the server 336 ms later. A race, not a guarantee — the documented contract is that close does not wait for delivery. |
| Barrier on a healthy system | **Proven in 87 ms** (co-located baseline). Independently: proven in 998 ms and 1066 ms on first attempt through the cross-continent tunnel. |

### 3.7 Outage, recovery and storage-node loss

| Scenario | Result |
|---|---|
| lix-server killed; write attempted | The local write **succeeded**. The barrier **honestly failed** with a transport error. Correct behaviour, and the reason the barrier exists. |
| **`syncHealth()` during that outage** | Reported **`state: "running"`, `failures: {}`** while the server was completely down. In a later run it did report `stalled` with transport failures. It is not a reliable signal in either direction. |
| Object store killed underneath the server | Local writes still succeeded; the barrier failed honestly. |
| **Already-open partial replica after the server returned** | **It converges.** With the server stopped, a write succeeded locally and the barrier honestly failed (`LIX_TRANSPORT_NETWORK`). The server was restarted, and the same still-open handle's during-outage commit was **proven 9 ms later**; `syncHealth` returned to `running` with no failures. Closing and reopening the replica proved it in 4 ms. *Two earlier runs appeared to show it never converging after 60 s and 240 s; both were invalid — the automation had failed to actually bring the server back, so both arms measured an unreachable server. The corrected result is the one above.* |
| **lix-server killed and restarted** | It did **not** self-heal: the restart failed with *"SlateDB cache root /tmp/lix-server-slatedb-cache is already owned by another lix-server process; configure a distinct SLATEDB_CACHE_DIR"*, then sat in an unbounded `object_store` retry loop, alive but never binding its port, until the stale cache root was removed by hand. |
| Repository restart recovery | A clean close and reopen restored every file (5,001 files of 512 B, 286 ms). After an outage, reopening showed all files including those written during it. **But see the 64 MiB content ceiling in §3.5: past it, reopening fails permanently.** |
| **The server URL is baked into a replica** | A local partial replica is bound to the authority *origin* it was created against. Reopening the same data directory against a different host or port for the same repository fails: `createLix` refuses with `LIX_SERVER_PROTOCOL_ERROR: created repository URL must match its ID and server origin`, and an existing replica's first read fails with `LIX_PARTIAL_REPLICA_OFFLINE: missing input requires a configured authority`. Controls rule out the proxy itself: a `mode:"remote"` handle through the same proxy read the commit fine, and the same data directory reopened against the real origin attached and read normally. **Putting the lix-server behind a VIP, a load balancer, or a new hostname invalidates every existing replica.** |

### 3.8 Conflict semantics and cross-replica behaviour — measured

Two independent partial replicas of the same hosted repository, in **two separate OS
processes** on the same Linux host (the realistic two-host topology; each replica has its
own storage path and its own exclusive lock):

| Test | Result |
|---|---|
| **Cross-replica visibility of a new file** | **Works.** Replica B read the file replica A had created, through the server. |
| **Concurrent overwrite of the same file from both replicas** | Both writes committed **locally** and both returned a commit id. The server converged on **replica A's bytes**. **Replica B's write is gone** — no merge, no conflict record, no event. This is the documented last-write-wins in server acceptance order, and it is destructive at whole-file granularity for any file without a plugin. |
| What the losing client was told | **Not that it lost.** Both clients' *next* operation failed with `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` — "the storage commit outcome is unknown" — rather than any signal that a write had been superseded. |
| **Two partial replicas of one repository inside a single process** | **Fails outright and reproducibly.** The first write after the second replica attaches raises `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping `LIX_READ_DEADLINE_EXCEEDED`, flagged not-retryable. Two replicas must be two processes. |

The third row is the one that matters for a shared volume. The product promise of a shared
volume is that two sandboxes can both write it. On this backend the second writer's data is
discarded, and the only thing either writer observes is an error whose own message says the
outcome is unknown.

### 3.9 POSIX behaviour and latency through the FUSE layer

Measured against the **real** `lixvold` daemon and a real Lix repository on the Linux host
(local-only mode), `n = 120`:

| Operation through the mount | p50 | p95 | p99 |
|---|---|---|---|
| 512 B create + write + close | 23.0 ms | 32.5 ms | 35.0 ms |
| 4 KiB create + write + close | 30.4 ms | 38.9 ms | 46.5 ms |
| 512 B create + write + close, **partial replica** | **228.8 ms** | **320.1 ms** | |
| 4 KiB create + write + close, **partial replica** | **242.3 ms** | **987.2 ms** | **1064 ms** |
| open + read of a recently written file | 0.6 ms | | |
| the same 512 B PUT straight at the daemon, no FUSE | 11.4 ms | | |
| bulk: 800 files | 31 s total (~39 ms/file) | | |

The mount costs roughly 2x the raw daemon operation because a create-write-close is **two**
whole-file PUTs, one at `create(2)` and one at `close(2)`. Collapsing them would make a
freshly created file invisible to another process until close, so the round trip was kept.

Attaching the volume to a real lix-server costs **~10x at p50 and ~25x at p95**, and the
tail is far less predictable — a p99 of 1.06 s for a 4 KiB file.

The full POSIX acceptance suite against the real daemon: **PASS 44, FAIL 0, NOTE 13** in
local-only mode, and **PASS 42, FAIL 0, NOTE 13** on a real partial replica (the two
missing assertions are the volume-fill section, which destroys a replica-backed volume
rather than filling it). **Every POSIX behaviour was identical in both modes; only cost and
capacity differ.** A barrier through the mounted stack proved in 112 ms on a near-empty
repository.

Four assumptions the stand-in could not settle, now answered against the real daemon:
`list` entries are `{name, path, type, sizeBytes, lastModified}` with null size and mtime
for directories and **no per-entry etag**; `GET /files` returns **no etag** (so the read
cache now takes its validator from `stat`, which computes a sha256); `mkdir` **does**
create a real, listable empty directory, because Lix 0.17.1 has a genuine `lix_directory`
table; and the quota field is `limitBytes`, not `sizeBytes`.

One gap the stand-in could never have shown: **`lixvold` cannot rename a directory** —
Lix 0.17.1 rejects a multi-row DML predicate other than equality or LIKE on `lix_file`, so
`mv somedir otherdir` is a walk of one atomic single-file move per file. It is **not
atomic**, a reader can observe the tree split across both names, and a failure partway
leaves it split with no rollback.

#### Earlier POSIX results, against an in-process stand-in

Through `ptlixfs`, against an in-process stand-in for the daemon (see §5 — the mount was
never driven by a real Lix repository):

- 16 concurrent writers to **different** files: correct.
- Concurrent writers to the **same** file within one mount: interleaved correctly, but
  only because they shared one in-memory buffer inside one process — an artefact, not a
  property of the store. Across two hosts each side PUTs the whole file and **the loser's
  bytes are gone.**
- `flock` and `fcntl(F_SETLK)` fail cleanly with ENOSYS rather than hanging; `O_DIRECT`
  returns EINVAL; `mkfifo`/`mknod`/`RENAME_EXCHANGE` are refused.
- 64 MiB whole-file flush: 83.6 ms. 2,000 small files: completed.
- Mode bits, ownership, times, symlinks, hard-link groups, xattrs and empty directories
  survived an unmount/remount — all via the sidecar, none of it visible to Lix itself.

### 3.10 CPU, memory and throughput under sustained writes

2,000 x 4 KiB inserts into a local-only repository on the Linux host (16 vCPU, 60 GB RAM),
measuring the client process that owns the Lix engine:

| | |
|---|---|
| Throughput | **28.9 files/s = 0.11 MiB/s** (69.2 s for 2,000 files) |
| RSS at open | 160 MB |
| RSS after 2,000 files | **370 MB, still climbing** — memory grows with repository size, it does not plateau |
| CPU | **104 % — one core saturated**, from 22 % at open through 85 % at 800 files |
| On-disk | **110 MiB for 7.8 MiB logical = 14.1x** |

0.11 MiB/s is the number to compare against any filesystem. Note also that this is a
*single* volume saturating a core: the daemon owns one engine per volume, so a host running
many volumes multiplies both figures.

### 3.11 Not measured

Printed literally, as required:

| Item | Status |
|---|---|
| Head-to-head latency table against the JuiceFS backend | **NOT MEASURED** — see §4 |
| Sandboxes on `allen-metal` and `pt-jfs-b` | **NOT MEASURED** — blocked, see §7 |
| Cross-host visibility with two live *mounts* (two replicas were proven; two FUSE mounts were not) | **NOT MEASURED** |
| Disk exhaustion behaviour, distinguished from the content ceiling | **NOT MEASURED** — an ext4 loopback with 156 MiB free was filled to 63 MiB of content and failed, but the identical failure occurred with 879 GB free, so the observed failure was the content ceiling and not ENOSPC. True ENOSPC behaviour below the 64 MiB ceiling is untested. |
| lix-server behaviour at its 32-open-repository cap | **NOT MEASURED** |
| Behaviour against a real remote bucket rather than a local object store | **NOT MEASURED** |
| The `lixvold` crash seen once under Bun 1.4.2 | **NOT MEASURED** — a Bun panic during load on a second volume in a process that already held a wedged one (`workers_spawned(3) workers_terminated(3)`). Observed once, not reduced to a minimal case. |

---

## 4. The comparison against JuiceFS — refused, on purpose

`verify/unified-volumes-bench/` enforces matched durability rungs
(`D0 guest-cached → D1 node-durable → D2 replica-durable → D3 s3-durable →
V1 visible-cross-sandbox → V2 visible-api`) and refuses a head-to-head table unless every
configuration shares `close_implies` and the compared rung is `measured` in all of them.

**A Lix volume can honestly claim only `close_implies: D0`, unverified.** `lixvold`
acknowledges once the Lix SDK has committed locally; nothing establishes that the commit
was fsynced before the acknowledgement, so claiming D1 would be an assumption. The
JuiceFS backend acknowledges at **D3** — `--writeback` is off, so a returned `close()`
implies S3 acceptance.

The refusal fires, and was verified firing:

```
lix (D0) vs juicefs-s3-writethrough (D3): REFUSED
  refusing to build a head-to-head latency table across configurations that
  acknowledge at different durability rungs
lix (D0) vs local-xfs (D1): REFUSED
same rung, one config without the measurement: REFUSED
```

It was not bypassed. **The head-to-head latency table is `NOT MEASURED`.** Publishing one
would require equalising the rungs — either measuring JuiceFS with `--writeback` on (D0/D1)
or measuring Lix per-write-barriered (D3-equivalent), the latter costing a server round
trip on every write. Both are legitimate follow-ups; neither was run.

What *can* be said without a table: at D3-equivalent, Lix pays a full barrier round trip
per write (22.7 ms p50 co-located against a local object store, 604 ms p50
cross-continent) where JuiceFS pays nothing extra because its `close()` already was that.

---

## 5. What is and is not verified

**Verified by execution against a real lix-server and the pinned SDK:** the repository and
file model; the exclusive storage lock; checkpoints, history, `lix_as_of`, undo, branches;
partial-replica attach; the barrier proving a named commit end to end; every latency,
amplification and limit number in §3; every crash, outage and conflict result in §3.6–§3.8.

**Verified through a real FUSE mount over the real daemon**, in both local-only and
partial-replica mode: the full POSIX acceptance suite, the capacity cliff and its recovery,
the permanent wedge and its non-recovery, per-operation latency in both modes, and a
durability barrier through the whole mounted stack. The seam that was untested in the first
draft of this report — the filesystem driven by a real Lix repository rather than a
stand-in — is now closed, and closing it overturned four of the adapter's assumptions and
found a limit (the replica wedge) that no earlier layer had seen.

**Verified through the control plane on the demo rig**: volume create, the whole external
file surface (upload, list, stat, download, mkdir, copy, move, delete — each byte-compared
against its fixture), sync status, the barrier's honest refusal with no server configured,
history, branches, branch create, merge with preview, checkpoint, and restore-to-a-commit
demonstrably bringing back an older file version — plus the dashboard rendering an unproven
barrier as a red failure rather than a success. The rig's own seed script downloads every
file it uploads and compares the bytes, so a partial seed cannot be reported as a good one.

Six defects were found only because the rig ran against the real daemon rather than a mock,
and each is fixed: the control plane addressed the daemon at the wrong path; it forwarded
relative paths to an API that requires absolute ones, and returned absolute ones back to the
tenant; the byte reservation was pinned to the other driver, so every write was refused for a
volume that existed; the history projection first leaked internal paths and then, once
filtered, ate the tenant's own uploads because every upload stages and renames; and a failed
merge into an internal branch left the volume's data invisible with no public way back.

**Not verified at all:** anything involving a sandbox, a compute host, two live mounts at
once, a real remote bucket, or sustained multi-volume load.

## 6. Running it

```bash
cd infra/lix-demo
./reset.sh    # (re)create pt_uv_lix and apply BOTH migration lanes
./start.sh    # lixvold :3094, control plane :3092, dashboard :3093
./seed.sh     # org, API key, a lix volume, fixtures uploaded and byte-verified
./check.sh    # 12 checks, including exactly-one-listener per port
./stop.sh     # signals only the pids it started
```

`start.sh` refuses to run if 3092/3093/3094 are already bound and never adopts or kills a
process it did not start; `reset.sh` refuses any database name but `pt_uv_lix*`. Secrets are
generated on first start into an untracked `.run/cp.env`. The rig needs no object storage
and no Lix server: with none configured, the durability barrier correctly answers
**409 `lix_no_remote_configured`** rather than pretending.

## 7. Blocked

Step 3 asked for sandbox tests on `allen-metal` and `pt-jfs-b`. Both compute hosts
currently poll another control plane, and the instruction was explicit: do not repoint
them. **This work is blocked on that repoint** for: in-guest mounts, cross-host
visibility, persistence across a sandbox shutdown, and anything that needs a real virtio-fs
path. Everything that could be done without them — local, and on the Linux storage host —
was done.

---

## 8. What would have to change for a production verdict

Not a wish list; the specific blockers, in order.

1. **A server-backed volume must not be destroyed by its 350th file.** The single hardest
   blocker: replicated mode is the only mode with any remote durability at all, and crossing
   the limit is irreversible rather than merely full.
2. **A volume must hold more than 60 MiB.** A limit of `FilesystemStorage`, the only durable
   backend the JS SDK can use, and not configurable from our side.
3. **One oversize object must not be able to destroy a repository.** Today a single write
   above ~48 MiB leaves a repository that can never be opened again.
4. **A write acknowledgement API.** Until a partial replica can await server confirmation,
   every durable write costs an out-of-band round trip and every un-barriered write sits in
   a window the caller cannot see.
5. **A released, pinnable server.** No tag corresponds to SDK 0.17.1, while the protocol
   version is a mandatory header and the docs require upgrading clients and servers
   together.
6. **Small-file cost.** 66 ms per 512-byte file at the daemon, 23 ms through the mount and
   229 ms through a replica-backed mount, with 122x on-disk amplification and 0.11 MiB/s
   sustained — ruling out the ordinary workloads a sandbox volume sees.
7. **A health signal that reflects reality.** It reported healthy while the server was down,
   and healthy again on a volume that was permanently wedged.
8. **Conflict semantics better than whole-file last-write-wins**, which today deletes the
   loser's bytes with no event a tenant can observe.

All eight are upstream. None can be worked around from our side without weakening a
guarantee, which is exactly what this evaluation was told not to do. Two we have
*contained* rather than fixed: `ptlixfs` refuses an oversize file with `EFBIG` before a byte
is sent, and latches a wedged volume so it reports `EIO` rather than inviting a caller to
free space that cannot be freed. Containment keeps a guest from reaching the cliff; it does
not move the cliff.

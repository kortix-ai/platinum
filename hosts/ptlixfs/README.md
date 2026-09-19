# ptlixfs — a FUSE filesystem over a Lix volume

**EXPERIMENTAL.** This is an evaluation backend for the unified-volumes work. It is
not a replacement for the JuiceFS data path, it is selected by configuration, and it
defaults to off. Read this whole file before putting anything you care about on it.

`ptlixfs` mounts one Lix volume, served by the `lixvold` daemon
(`docs/internal/lix-volume-backend-protocol.md`), as a POSIX filesystem.

```
ptlixfs -mountpoint /mnt/data \
        -daemon-url http://127.0.0.1:3094 \
        -token-file /etc/platinum/lixvol.token \
        -org org_123 -volume vol_456
```

## Measured limits of the real backend

Everything in this section was measured through `lixvold` on a real Lix
repository (`@lix-js/sdk` 0.17.1), not inferred and not measured against a fake.

| Limit | Measured | What the guest sees |
|---|---|---|
| **Usable capacity, `local_only`** | **~60 MiB of total content.** 60 MiB of objects: fine. The write taking the total to 64 MiB fails, and so does every write after it, including a four-byte one. Reproduced identically with one 64 MiB object and with sixteen 4 MiB objects, so the cliff is on the volume's total content, not on any one file. | `ENOSPC`. **Deleting files clears it**, so it genuinely is a full filesystem — which is why `statfs` reports 60 MiB rather than the configured quota. |
| **Usable capacity, `partial_replica`** | **~350 objects, whatever their size.** 16-byte files through the mount failed at **file #350** — 87 KB of content in total, nowhere near the byte budget. This is a retained-read-interest count limit, not a size limit. | `ENOSPC` at first, then `EIO` — see the next row. **This one does NOT recover.** |
| Engine error at the `local_only` cliff | `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping `LIX_READ_RESOURCE_EXHAUSTED`, "buffered read result exceeds its byte or row budget" | `ENOSPC` |
| Engine error at the `partial_replica` cliff | `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping **`LIX_PARTIAL_READ_INTEREST_LIMIT`**, "retained logical read interests exceed configured count or byte budget" | `ENOSPC`, then `EIO` once a delete has failed too |
| **A wedged partial replica is not recoverable** | past the limit, **writes, deletes AND reads all fail** — `rm` returns ENOSPC, and even `head` on an existing file returns ENOSPC. `sync` reports `state: running` with no failures, so the uploader is not the problem; the repository itself is wedged. | ptlixfs reports `ENOSPC` until a **delete** fails with the same code. That is proof that freeing space is impossible, so from that point everything is **`EIO`** with a loud one-time log. ENOSPC would be a lie: it tells the caller to free space, and freeing is exactly what cannot be done. Recreate the volume. |
| **Directory rename is not atomic** | lixvold refuses a directory move outright (Lix 0.17.1 cannot repath a subtree in one statement), so ptlixfs walks the tree and issues one atomic single-file move per file | the directory is **not at exactly one name throughout**: a concurrent reader can see the tree split across both names, a failure partway leaves it permanently split with no rollback, and it costs O(files) round trips. Every such rename logs it. `-strict-rename` returns `EOPNOTSUPP` instead |
| **A single file bigger than the volume** | cannot be stored at any time | `EFBIG`, refused by ptlixfs **before a byte is sent** (`-max-file-bytes`, default 48 MiB) |
| **Committing an oversized object is unrecoverable** | a 64 MiB object written directly at the daemon commits the row, fails its storage sync, and then the repository **cannot be reopened at all** — `failed to open Lix repository: buffered read result exceeds its byte or row budget`, surviving a daemon restart. The volume is destroyed. | ptlixfs's pre-flight refusal exists to make this unreachable from inside the mount. Do not disable it. |
| Latency, 512 B create+write+close, `local_only` | p50 **23.0 ms**, p95 32.5 ms (n=120) | — |
| Latency, 4 KiB create+write+close, `local_only` | p50 **30.4 ms**, p95 38.9 ms (n=120) | — |
| Latency, 512 B create+write+close, `partial_replica` | p50 **228.8 ms**, p95 320.1 ms (n=120) | **~10x the local-only cost.** |
| Latency, 4 KiB create+write+close, `partial_replica` | p50 **242.3 ms**, p95 **987.2 ms**, p99 1064 ms (n=120) | the p95 is 25x the local-only p95; replica write latency is not just higher, it is far less predictable |
| Same 512 B write straight at the daemon, no FUSE | p50 11.4 ms | ptlixfs costs ~2x because a create-write-close is **two** whole-file PUTs: one to create the file at `create(2)` and one to write the content at `close(2)`. Collapsing them would make a freshly created file invisible to another process until close, so the round trip is kept. |
| Open+read of a recently written file | p50 0.6 ms | served from the buffer or the etag-validated cache |
| Bulk create | 800 files in 31 s (~39 ms/file) | |

**What this backend is therefore good for:** a `local_only` volume holding tens
of megabytes of whole files that are written once and read often, where the Lix
history is the point.

**What it is not usable for:** anything needing more than ~60 MiB; a database, a
build tree or a log; and — today — **any `partial_replica` workload with more
than a couple of hundred files**, because crossing that limit destroys the
volume irreversibly rather than merely filling it.

## The one fact everything else follows from

Lix is not a filesystem. It models a file as a **row**:

```sql
lix_file(id, path, directory_id, name, content)
```

`content` is whole bytes. There is no partial write, no append, no truncate, no
ranged read, no symlink, no mode, no owner, no xattr, no hard link, no lock, and no
multi-file transaction at the SQL layer. Every POSIX behaviour below is therefore
one of three things:

- **real** — it maps onto something Lix actually has (a path, whole content, an
  atomic path update);
- **emulated** — ptlixfs reconstructs it from a sidecar object or from a whole-file
  rewrite, with a cost and a visible seam, both stated below;
- **refused** — it returns a real errno. It is never silently accepted.

Nothing in this filesystem quietly succeeds where the backing store cannot deliver.

## POSIX feature matrix

| POSIX feature | Supported | How | What is **NOT** guaranteed |
|---|---|---|---|
| `open`/`read` | yes | whole file is fetched on `open` and served from memory | the whole file is resident while any fd is open; a 64 MiB file costs 64 MiB of RSS. No ranged read exists in Lix |
| `write` (sequential) | yes | buffered in memory, flushed as one whole-file `PUT` | nothing is on the daemon until `close`/`fsync`. `close()` can fail with `ENOSPC`/`EIO`: **a program that ignores `close()`'s return value will lose data here** |
| `pwrite` (random offset) | yes | applied to the in-memory buffer, then the **whole file** is rewritten | O(filesize) per flush. Changing one byte of a 64 MiB file moves 64 MiB |
| sparse write past EOF | yes | the hole is materialised as real zero bytes | there are no holes. A 1-byte write at offset 1 GiB produces a 1 GiB object |
| `append` / `O_APPEND` | emulated | read-modify-write of the whole file | **not atomic.** Two appenders are a lost-update race. N appends to an F-byte file move O(N·F) bytes |
| `ftruncate` | yes | `GET`, resize in memory, whole-file `PUT` (truncate-to-0 skips the `GET`) | O(filesize) except for truncate-to-zero |
| `fsync` | partial | flushes the buffer and the sidecar; returns when lixvold acknowledges | proves only that the **local** Lix repository committed. It does **not** prove the commit reached the lix-server. Only the daemon's `/sync/barrier` proves that, and no `fsync` flag can ask for it |
| `mkdir`/`rmdir` | yes | daemon `mkdir`, which inserts a real `lix_directory` row | Lix 0.17.1 **does** model directories in their own table, so an empty directory is a real, listable row and is visible to any other Lix client (verified on a live repository). ptlixfs additionally records it in the sidecar, which is belt-and-braces, not load-bearing |
| `readdir` | yes | daemon `list` (paged), merged with sidecar-only children | not a snapshot: a concurrent remote write can appear or vanish mid-listing |
| `rename`, a **file** | yes | the daemon's **atomic** move (one `UPDATE lix_file SET path`) | the sidecar move that carries the mode bits is a **second, separate** write. A crash between them leaves correct data with stale metadata. If the destination exists the daemon refuses to clobber (`lix_destination_exists`), so ptlixfs deletes then moves — a visible non-atomic window. `RENAME_EXCHANGE`/`RENAME_WHITEOUT` → `EINVAL` (verified: `renameat2` returns EINVAL for EXCHANGE and EEXIST for NOREPLACE) |
| `rename`, a **directory** | emulated, **not atomic** | lixvold refuses it outright — Lix 0.17.1 cannot repath a subtree in one statement — so ptlixfs walks the tree and issues one atomic single-file move per file | **the directory is not at exactly one name throughout.** A concurrent reader can see the tree split across both names; a failure partway leaves it permanently split and ptlixfs does not roll back. It is O(files) round trips. Every such rename logs the fact. `-strict-rename` returns `EOPNOTSUPP` instead |
| `unlink` | yes | daemon delete | an unlinked-but-open fd keeps working and its writes are discarded at close (as POSIX requires) |
| `stat` size/mtime | yes | size from the daemon (or the dirty buffer); mtime from the sidecar, falling back to the commit time | mtime is only as fresh as the last sidecar flush (debounced, default 250 ms / 2 s hard deadline) |
| `chmod`/`chown`/`utimes` | emulated | stored in the sidecar `/.ptlixfs/meta.json` | Lix has no mode, owner or time column. These exist **only** while the sidecar exists. Losing or hand-editing it loses every mode in the volume |
| `symlink`/`readlink` | emulated | target stored in the sidecar **and** as the row's content | `S_IFLNK` lives only in the sidecar. Any other reader of the Lix repository sees a regular file containing the target text |
| `link` (hard link) | emulated | sidecar link group: shared inode number and `st_nlink`; content fanned out to every member on flush | **not one inode.** Two names are two rows with two copies. A write is visible at the other names only **after flush**, not on the next read. Concurrent writes through different names are last-flusher-wins. A crash mid-fan-out leaves the names disagreeing |
| xattr get/set/list/remove | emulated | stored in the sidecar (binary-safe, base64 in JSON) | same fate as the sidecar. Not visible to any other Lix client |
| `statfs` | yes | the daemon's usage, with the total clamped to the engine's real capacity | the configured quota (`limitBytes`, which may be gigabytes) is **not** the capacity: the engine stops committing at ~64 MiB. `df` therefore reports the smaller of the two, so a caller that checks free space gets a number that will be honoured. `-max-volume-bytes -1` reports the raw quota instead |
| `flock(2)` | **refused** | `ENOSYS` | see *Locking* below |
| `fcntl(F_SETLK/F_SETLKW)` | **refused** | `ENOSYS` | see *Locking* below |
| `mmap(MAP_SHARED)` write coherence | **not provided** | mapping works; write-back reaches this mount's buffer at `msync`/`munmap` | the page cache is per-kernel. Another host sees nothing until the flush, and its own mapping is a different cache. There is no coherence protocol |
| `O_DIRECT` | **refused** | `EINVAL` | ptlixfs always buffers: every read is a whole-row `SELECT`, every write a whole-row `UPDATE`. There is no unbuffered path to offer |
| multi-writer, same file, **different hosts** | **no** | — | each host flushes the whole file. The second `PUT` replaces the first wholesale. **Last writer wins, and the loser's bytes are gone** |
| multi-writer, same file, same host | partial | the writers share one in-memory buffer, so byte-range writes interleave correctly | this is an artefact of sharing one process, not a property of the store. Do not design around it |
| device nodes, FIFOs, sockets (`mknod`/`mkfifo`) | **no** | not implemented → `ENOTSUP` (verified on a live mount) | a `lix_file` row has no device number and no kernel object behind it |
| suid/sgid/sticky enforcement | **no** | the bits round-trip through the sidecar, but the mount is `nosuid` | do not rely on them for privilege |
| `fallocate(2)` | **no** | → `ENOTSUP` (verified) | glibc's `posix_fallocate(3)` then falls back to *writing zeros*, which does extend the file — at whole-file flush cost, not as a cheap reservation. There is nothing to preallocate |

## Locking — read this before you assume anything

`flock` and `fcntl` locking return **`ENOSYS`** by default, and that is deliberate.

Lix offers no lock a guest can take. The repository lock `lixvold` holds is
process-exclusive for the *daemon* (`LIX_STORAGE_IN_USE`); it is not a per-file lock
and it says nothing about a second host. An advisory lock implemented locally would
be a lock only between processes on this one machine — and two sandboxes on two hosts
sharing the volume would both "hold" it and both proceed. That is worse than no lock,
because the caller believes it is protected.

So we refuse, promptly (the acceptance script asserts the refusal is immediate and
not a hang).

`-node-local-locks` exists for the case where you genuinely know every user of the
volume is on this host. It leaves the kernel to service locks itself, which is a real
lock between local processes and **no lock at all** against any other host. It is off
by default and logs a warning when on.

## Write amplification, concretely

One flush is a whole-file `PUT`. That gives:

| pattern | bytes on the wire |
|---|---|
| write a new F-byte file | F |
| change one byte of an F-byte file | F |
| N appends of a line to a file that grows to F | ~N·F/2 |
| `ftruncate` an F-byte file to F−1 | 2F (a `GET` and a `PUT`) |
| `ftruncate` to 0 | 0 read + 0 written |

`TestAppendByRewriteCost` in `fs/buffer_test.go` asserts the O(N²) append cost in
executable form, so this table cannot quietly go out of date.

**Do not put a database, a log that is appended to in a loop, or a build tree's
object files on this filesystem.** It is suited to whole-file workloads: writing an
artifact once, reading it many times, and keeping the Lix history of it.

## Consistency and caching

- Kernel entry/attr caches are set to **1 second**. Negative lookups are never cached,
  because another host can create a path at any moment.
- The read cache for closed files is etag-validated on every open. **`GET /files`
  returns no etag** (verified: only `content-type` and `content-length`), so the
  validator comes from `GET /files/stat`, which does compute one — a sha256 of the
  content. Content with no validator is never cached.  Capped by `-read-cache-bytes`.
- `GET /files/list` entries are `{name, path, type, sizeBytes, lastModified}` with
  `sizeBytes`/`lastModified` null for a directory and **no per-entry etag**, so a
  readdir cannot be used to validate cached content either. `nextCursor` is `null`
  when the listing is complete, and is an opaque base64url cursor otherwise.
- There is **no invalidation channel** from lixvold. A remote change is noticed at the
  next stat, which is at worst one attr-timeout late.

## The sidecar

Everything Lix cannot model lives in one tracked object inside the volume:

```
/.ptlixfs/meta.json
```

It is a `lix_file` like any other, so it is versioned and travels with Lix history: a
restore to an older commit restores the modes along with the data. It holds mode bits,
uid/gid, atime/mtime/ctime, symlink targets, hard-link groups, xattrs and pinned inode
numbers.

- It is **invisible and unwritable** from inside the mount. A guest that could write it
  could forge the ownership and mode of every file in the volume.
- Writes to it are **debounced** (`-meta-debounce` / `-meta-max-delay`), because a
  single object is rewritten in full on every change. Changes that exist *only* in the
  sidecar (a symlink, an xattr, a link group) are flushed immediately instead, since no
  data write would otherwise make them durable.
- It is written in a **different commit** from the data it describes. There is no
  multi-file transaction in the lixvold API, so a crash between the two can leave new
  content with old metadata. This is a real, unavoidable seam.

## Errors

lixvold's `lix_unsupported_operation` envelope (HTTP 409) is surfaced as
**`EOPNOTSUPP`** and logged with the daemon's verbatim `reason`. It is never retried
and never swallowed.

Mappings, all taken from codes the live daemon actually emits:

| daemon code | errno |
|---|---|
| `lix_not_found` (404) | `ENOENT` |
| `lix_already_exists`, `lix_destination_exists` | `EEXIST` |
| `lix_directory_not_empty` | `ENOTEMPTY` |
| `lix_not_a_directory` | `ENOTDIR` |
| `lix_is_a_directory` | `EISDIR` |
| `lix_quota_exceeded` | `ENOSPC` |
| `lix_object_too_large` | `EFBIG` |
| `lix_invalid_request` (400) | `EINVAL` |
| `lix_unauthorized` (401/403) | `EACCES` |
| `lix_unsupported_operation` (409) | `EOPNOTSUPP`, never retried |
| `lix_engine_error` + `LIX_READ_RESOURCE_EXHAUSTED` / `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` | `ENOSPC` — the volume is at its capacity cliff, not corrupt |
| any other `lix_engine_error` | `EIO` |
| timeout | `ETIMEDOUT` |

5xx and 429 are retried with exponential backoff and full jitter, **except** the
terminal engine codes above: retrying those cannot succeed and would re-send the
whole body.

5xx and 429 are retried with exponential backoff and full jitter. `move` is the one
non-idempotent call: if a retry finds the source gone, the client checks whether the
destination landed before reporting `ENOENT`.

## Security

- The bearer token is read from `-token-file` only. It is never a flag value, never an
  environment variable, never logged, and never included in an error string
  (`TestErrorStringNeverCarriesTheToken` asserts this). A group- or world-readable
  token file is warned about.
- `/.ptlixfs` is refused for every namespace operation from inside the mount.
- `-allow-other` is off by default.

## Layout

```
main.go                       flag parsing, mount, signal handling
client/                       typed HTTP client for the lixvold API + retry/backoff
fs/path.go                    POSIX path <-> lix_file path mapping and validation
fs/meta.go                    the sidecar: codec + debounced write-back store
fs/buffer.go                  whole-file buffer primitives + etag-validated read cache
fs/volume.go                  mount options, errno mapping
fs/node.go                    namespace operations (lookup, mkdir, rename, link, xattr, statfs, locks)
fs/file.go                    open/read/write/flush/release/fsync — the write model
testsupport/fakelixvold/      in-memory stand-in for the daemon (TEST FIXTURE, not Lix)
cmd/fake-lixvold/             that fixture as a standalone binary, for the acceptance run
test/posix-acceptance.sh      what a mounted ptlixfs actually does, recorded
```

## Building and testing

```bash
cd hosts/ptlixfs
go build ./...
go test ./...            # mount tests need Linux + /dev/fuse; they skip elsewhere
```

The FUSE mount tests (`fs/mount_test.go`, `//go:build linux`) run against
`fakelixvold`, **not** against Lix, so they are fast and need no Node/Bun. They
prove what ptlixfs does with a daemon that behaves as the protocol describes.

### Against the real daemon and a real Lix repository

This has been done, and the numbers in *Measured limits* come from it. Run
`lixvold` (Bun, `PT_LIX_DATA_DIR` pointing somewhere scratch), create a volume,
point ptlixfs at it and run the same acceptance script. Latest result on
Ubuntu 24.04 / kernel 6.8, `@lix-js/sdk` 0.17.1, local-only mode:

```
PASS 44   FAIL 0   NOTE 13
```

### Against a partial replica (server-backed)

Also done, against a real `lix-server`. Volume creation reports
`mode: "partial_replica"`, sync reaches `state: running` with no failures, and
`POST /sync/barrier` returns a genuine `proven: true` by remote read-back in
~118 ms.

```
SKIP_VOLUME_FILL=1 MANY_FILES=150 test/posix-acceptance.sh /mnt/lix
PASS 42   FAIL 0   NOTE 13
```

Every POSIX behaviour that works on a local-only volume works identically on a
replica. What differs is not correctness but cost and capacity: writes are
**~10x slower** (see the latency rows above), and the volume holds only about
**350 objects** before it is destroyed.

`SKIP_VOLUME_FILL=1` matters: the volume-capacity section of the acceptance
script is **destructive on a replica**. On a local-only volume it fills to the
cliff and then deletes its way back out; on a replica nothing can be deleted
afterwards, so it wedges the volume and every later section fails as a
consequence. That run scores `PASS 39 FAIL 4` and the four failures are all
that one cause.

### Minimum Bun version

**lixvold requires Bun >= 1.4.2.** Under Bun 1.2.21, `createLix({ server })`
throws `DataCloneError: The object can not be cloned.` from inside
`@lix-js/sdk/dist/worker/entry.node.js`'s `postMessage`, so **no server-backed
volume can be created at all**; the identical call succeeds under Bun 1.4.2 and
under Node 22.14. If partial-replica mode appears completely broken, check the
Bun version before anything else.

One further caveat, observed once and not yet reduced to a minimal case: after a
volume had been wedged by `LIX_PARTIAL_READ_INTEREST_LIMIT` and kept returning
the error, the lixvold process itself **crashed** under Bun 1.4.2 (a Bun panic,
`workers_spawned(3) workers_terminated(3)`) during subsequent load on a
different volume in the same daemon. Treat a wedged volume as something to
delete promptly rather than leave mounted.

## Flags

| flag | default | meaning |
|---|---|---|
| `-mountpoint` | — | directory to mount on (required) |
| `-daemon-url` | `http://127.0.0.1:3094` | lixvold base URL |
| `-token-file` | — | file holding the bearer token (required) |
| `-org`, `-volume` | — | tenancy scope (required) |
| `-allow-other` | false | allow other users into the mount |
| `-debug` | false | log every FUSE operation |
| `-read-cache-bytes` | 256 MiB | cap for the closed-file read cache; 0 disables |
| `-quota-bytes`, `-quota-inodes` | 0 | statfs fallback when the daemon reports no quota |
| `-max-file-bytes` | 48 MiB | per-file ceiling, refused with EFBIG before anything is sent. `-1` disables |
| `-max-volume-bytes` | 60 MiB | capacity statfs reports, clamping the daemon's quota to what the engine will honour. `-1` reports the quota as-is |
| `-strict-rename` | false | refuse a directory rename with EOPNOTSUPP instead of emulating it non-atomically |
| `-uid`, `-gid` | caller's | owner for objects with no sidecar record |
| `-op-timeout` | 2m | timeout for one daemon call |
| `-meta-debounce`, `-meta-max-delay` | 250ms, 2s | sidecar write-back pacing |
| `-retry-attempts` | 4 | attempts for a retryable daemon failure |
| `-node-local-locks` | false | **unsafe across hosts** — see *Locking* |

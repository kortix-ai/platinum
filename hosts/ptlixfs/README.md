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
| **Usable capacity of a volume** | **~60 MiB of total content.** 60 MiB of objects: writes fine. The write that takes the total to 64 MiB fails, and so does every write after it, including a four-byte one. Reproduced identically with one 64 MiB object and with sixteen 4 MiB objects, so the cliff is on the volume's total content, not on any one file. | `ENOSPC`. Deleting files makes the volume writable again, so it behaves as a full filesystem — which is why ptlixfs reports it as one, and why `statfs` reports 60 MiB rather than the configured quota. |
| Engine error at the cliff | `LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN` wrapping `LIX_READ_RESOURCE_EXHAUSTED`, "buffered read result exceeds its byte or row budget" | mapped to `ENOSPC`, logged once with the real cause |
| **A single file bigger than the volume** | cannot be stored at any time | `EFBIG`, refused by ptlixfs **before a byte is sent** (`-max-file-bytes`, default 48 MiB) |
| **Committing an oversized object is unrecoverable** | a 64 MiB object written directly at the daemon commits the row, fails its storage sync, and then the repository **cannot be reopened at all** — `failed to open Lix repository: buffered read result exceeds its byte or row budget`, surviving a daemon restart. The volume is destroyed. | ptlixfs's pre-flight refusal exists to make this unreachable from inside the mount. Do not disable it. |
| Latency, 512 B create+write+close | p50 **23.0 ms**, p95 32.5 ms (n=120) | — |
| Latency, 4 KiB create+write+close | p50 **30.4 ms**, p95 38.9 ms (n=120) | — |
| Same 512 B write straight at the daemon, no FUSE | p50 11.4 ms | ptlixfs costs ~2x because a create-write-close is **two** whole-file PUTs: one to create the file at `create(2)` and one to write the content at `close(2)`. Collapsing them would make a freshly created file invisible to another process until close, so the round trip is kept. |
| Open+read of a recently written file | p50 0.6 ms | served from the buffer or the etag-validated cache |
| Bulk create | 800 files in 31 s (~39 ms/file) | |

**What this backend is therefore good for:** a volume holding tens of megabytes
of whole files that are written once and read often, where the Lix history is
the point. **What it is not usable for:** anything that needs more than ~60 MiB,
a database, a build tree, or a log.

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

**Partial-replica mode is currently untestable end to end.** `lixvold` creates a
server-backed volume with `createLix({ server })`, and under Bun 1.2.21 that call
throws `DataCloneError: The object can not be cloned.` from inside
`@lix-js/sdk/dist/worker/entry.node.js`'s `postMessage`. The identical call
succeeds under Node 22.14, so it is a Bun/SDK worker incompatibility rather than
anything in lixvold's own logic — but it means no volume can be created against a
lix-server, and therefore ptlixfs has never been mounted on a partial replica. The
`LIX_PARTIAL_READ_INTEREST_LIMIT` that is reported to stop small-file writes after
a few hundred files on a partial replica is consequently **unverified through the
mount**: ptlixfs would surface it as `EIO` today, and it is an open question
whether `ENOSPC` would be the more honest answer.

### End-to-end acceptance against a real mount

```bash
go build -o /tmp/ptlixfs . && go build -o /tmp/fake-lixvold ./cmd/fake-lixvold
head -c 32 /dev/urandom | base64 > /tmp/tok && chmod 600 /tmp/tok

/tmp/fake-lixvold -addr 127.0.0.1:13094 -token-file /tmp/tok \
                  -org org_test -volume vol_test -quota-bytes $((8<<30)) &
mkdir -p /tmp/mnt
/tmp/ptlixfs -mountpoint /tmp/mnt -daemon-url http://127.0.0.1:13094 \
             -token-file /tmp/tok -org org_test -volume vol_test &

test/posix-acceptance.sh /tmp/mnt
```

The script exercises create/read/write, pwrite, sparse writes, append-by-rewrite,
truncate, rename, mkdir/rmdir, symlink, hard link, chmod/utimes, xattrs, a 64 MiB file,
2000 small files, concurrent writers to different files and to the same file, `flock`,
`fcntl`, `O_DIRECT` and `mmap`. It reports `PASS` / `FAIL` / `NOTE`, where a `NOTE` is a
behaviour Lix cannot provide and the script records what actually happened instead. It
exits non-zero only on a `FAIL`.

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

# EXPERIMENTAL EVALUATION — a Lix-backed volume backend. Do not merge, do not enable.

**This is an experimental evaluation, not a production-ready alternative.** It is
off by default (`flags.lix_volumes_enabled` = false), changes no default backend,
and shares no database, port, bucket prefix or storage directory with the JuiceFS
implementation. It is opened so the measurements are reviewable, not so the code
ships.

## The verdict, first

Usable as an experiment for tens of megabytes of write-once/read-often files where
version history is the point. **Not usable as a general volume backend.** The
ending is not latency — it is a replica wedge at 350 files.

## What was measured, on real hardware

| Finding | Measurement |
|---|---|
| Capacity cliff | A volume dies at **~60 MiB** of total content, regardless of file shape, on a disk with 879 GB free. The configured 8 GiB quota is fiction. Deleting content recovers it. |
| Permanent destruction | One object above **~48 MiB** makes the repository **unopenable forever**, surviving a daemon restart. One acceptance run lost a volume exactly this way. |
| **Replica wedge — the blocker** | A server-backed volume is **permanently destroyed at 350 files / 87 KB** — a retained-read *count* limit, not bytes. Afterwards reads, writes **and deletes** all fail, at the mount and at the daemon. Deletion cannot recover it. Sync still reports `running`. |
| Durability | A locally acknowledged write was **absent from the server in 5 of 5 SIGKILL runs**. |
| Conflicts | Two replicas overwriting one file: **one side's bytes silently discarded** — no merge, no conflict record, neither client informed. |
| Health signal | `syncHealth()` reported `running` with the server **completely down**, and again on a permanently wedged volume. |
| Throughput | **0.11 MiB/s** sustained, one core saturated, RSS 160→370 MB and climbing, 122× on-disk amplification. |

Two earlier claims were **corrected** rather than left standing: a replica held open
across a server outage *does* reconnect (9 ms after restart), and the local capacity
cliff *is* recoverable by deleting content. The replica wedge is not.

## What Lix does not provide, and we therefore had to build

Lix is a version-control system over a SQL database. It is not a filesystem, and
its server README states it "deliberately does not implement product authentication,
authorization, tenancy, billing, or repository discovery."

1. **`hosts/ptlixfs/`** — a Go FUSE server mapping POSIX onto whole-file rows, plus
   a sidecar for everything Lix does not model: modes, ownership, symlinks, hard
   links, xattrs. It **cannot** provide advisory locks, mmap coherence, atomic
   append, or partial writes.
2. **`hosts/lix-volume-daemon/`** — `lixvold`, the sole owning process per repository
   (the storage lock is cross-process exclusive), supplying the tenancy, authz and
   quota Lix omits.
3. **An honest durability barrier.** Lix has **no API to await server confirmation** —
   the docs state plainly that *"a partial replica has no public API to await server
   confirmation"* and that closing one *"stops its background worker without waiting
   for network delivery."* So the barrier takes the exact commit id and reads it back
   through a separate remote-mode handle executing **on the server**. No timer, no
   sleep, no status-derived success. Unprovable returns **504 `lix_durability_unproven`**;
   no server returns **409**, not a pass.

**No guarantee was weakened to make Lix fit.** Where it cannot meet a guarantee the
JuiceFS backend meets, that is stated rather than papered over.

## The comparison is refused, not skipped

**The head-to-head latency table is `NOT MEASURED`.** A Lix volume can honestly claim
only `close_implies: D0`, unverified; JuiceFS acknowledges at `D3` (S3-durable). The
shared harness's `assertComparable()` throws on a rung mismatch. It was probed
independently and **was not bypassed**.

Comparing an unverified local ack against a synchronous remote durable write would
have produced a flattering number and a false conclusion.

## Also not measured

Sandbox tests on both compute hosts (they were serving another control plane and were
not repointed for this branch), cross-host mounts, disk exhaustion below the ceiling,
and behaviour against a real remote bucket — the disposable Scaleway bucket returned
`AccessDenied` from both the Mac and the storage host, including at its pre-existing
known-good prefix. That is a pre-existing credential/bucket-policy condition, not
something this work introduced.

## Operational notes

- `ghcr.io/opral/lix-server:latest` is a **404** — the server publishes no release
  tag, so it cannot be pinned to SDK 0.17.1.
- `createLix({server})` throws `DataCloneError` from inside the SDK's own worker on
  Bun 1.2.21 and works on 1.4.2 — a hard minimum-version constraint whose error
  message names neither Lix nor the server.
- A pre-existing footgun found here, unrelated to Lix: `sharedVolumeQuota.int.test.ts`
  overwrites the real `limits.org_overrides` row on teardown. It wiped 54 entries;
  they were backed up and restored and verified present.

## Demo

`infra/lix-demo/` — CP :3092, dashboard :3093, database `pt_uv_lix`, daemon :3094,
bucket prefix `uvlix/`. `reset/start/seed/check/stop`; `check.sh` reports 12 PASS.
Left stopped. Ports 3082/3083 and every unrelated process untouched.

## What this branch is good for

Lix's genuine strength is a real per-volume commit log: history, checkpoints,
restore-to-a-commit, branches and merges. That is better than anything the JuiceFS
backend offers today, and it is the only reason to keep this code. Revisit if Lix
gains a server-acknowledgement API and a stable protocol.

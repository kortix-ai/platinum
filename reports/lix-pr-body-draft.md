# PR body draft — DO NOT OPEN THIS PR

Target: `main`. Branch: `codex/unified-volumes-lix`. **Draft only — not to be opened,
merged, or pushed.** Reproduce the body below verbatim if and when it is opened.

---

**This is an experimental evaluation, not a production-ready alternative. It does not
change the default volume backend and must not be enabled anywhere real.**

Adds a Lix-backed volume backend behind the existing Volumes API, SDK and CLI contracts,
selected by `flags.lix_volumes_enabled`, which defaults to off. The JuiceFS backend and
every other driver are unchanged.

## Why experimental, in six measured results

- **A volume holds about 60 MiB of total content.** Past that every write fails, including
  a four-byte one. Measured on a disk with 879 GB free, across four file shapes that all
  hit the same cumulative wall. Deleting content restores writability, so it is a capacity
  cliff rather than a brick — but the configured quota is fiction. **And one object above
  ~48 MiB destroys the repository permanently**: it can never be opened again, surviving a
  daemon restart. One acceptance run destroyed a volume exactly that way.
- **A locally acknowledged write was absent from the server in 5 of 5 SIGKILL runs.** A
  JuiceFS acknowledged write is synchronously S3-durable; this one is not, and the
  acknowledgement does not say so.
- **Two replicas writing the same file: one side's bytes were discarded**, and neither
  client was told which. Concurrent writers are the core promise of a shared volume.
- **A server-backed volume is permanently destroyed at about 350 files.** Through the
  mount, 16-byte files failed first at file #350 — at 87 KB, so it is a retained-read count
  limit, not a byte limit. Afterwards writes, deletes **and reads** all fail, at the mount
  and at the daemon, and deleting files does not recover it. Sync still reports healthy.
- **`syncHealth()` reported `running` with no failures while the server was completely
  down.** The only health signal the SDK offers is not one.
- **Small files cost 66 ms each at the daemon and 23 ms through the mount, with 122x
  on-disk amplification**, and sustained writes run at **0.11 MiB/s while saturating a
  core**, with RSS climbing to 370 MB over 2,000 files and still rising. A build tree or a
  `git clone` is the shape this is worst at.

Two things the evidence does *not* support, and which earlier drafts got wrong: a replica
held open across a server outage does reconnect and converge (proven 9 ms after the server
returned), and the local capacity cliff is recoverable by deleting content. The
partial-replica wedge is not.

Attaching a volume to a server also costs ~10x the median write latency and ~25x the p95.

Operationally: the server publishes **no release tag** — `ghcr.io/opral/lix-server:latest`
is a 404 — so it cannot be pinned against the SDK version we pinned; a replica is
permanently bound to the server origin it was created against, so putting the server behind
a VIP invalidates every existing replica; and creating a server-backed volume fails with a
`DataCloneError` from inside the SDK's own worker on Bun 1.2.21 while succeeding on 1.4.2.

## What is genuinely good

A real per-volume commit log: history, checkpoints, restore to a commit, branches and
merges, all working on the pinned version, all things the JuiceFS backend does not offer.
That is the reason to keep this branch rather than delete it.

## What it contains

- `hosts/lix-volume-daemon/` — `lixvold`, the single owning process per repository (the
  storage lock is cross-process exclusive). It supplies the tenancy, authorization and quota
  that Lix and the Lix server deliberately do not.
- `hosts/ptlixfs/` — a FUSE server mapping POSIX onto whole-file rows, with a sidecar for
  modes, ownership, times, symlinks, hard links and xattrs. What the model cannot express is
  refused with a real errno, never faked.
- `apps/api/` — `driver='lix'` on a shared volume behind unchanged request and response
  shapes, plus `/sync`, `/sync/barrier`, `/history`, `/branches`, `/branches/:id/merge`,
  `/restore`. Migration `0103` is expand-only.
- SDKs, CLI and dashboard: same method names and commands. An unproven durability result
  throws, exits non-zero, and renders as a failure.
- `infra/lix-demo/` — a localhost rig on 3092/3093 against its own `pt_uv_lix` database.
- `verify/unified-volumes-bench/` imported with its rung-mismatch refusal intact.

## The durability barrier

Lix has no API to await server confirmation for a partial replica, and `syncHealth()`'s
cursors are inbound. `POST /v1/volumes/:id/sync/barrier` therefore proves delivery out of
band: it takes the exact commit id of the write and reads that commit back through a
separate remote-mode handle that executes on the server. There is no timer, no sleep, and
no status-derived success anywhere on that path. An unprovable commit is **504
`lix_durability_unproven`**; no configured server is **409**, not a pass.

## Guarantees this backend does not meet that JuiceFS does

Stated rather than quietly weakened: an acknowledged write is not durable in object
storage; loss of the compute host loses un-barriered writes; there are no partial writes,
no atomic append and no advisory locks; multi-writer on one file is destructive
last-write-wins rather than merely unsafe; one process may own a repository; POSIX modes,
ownership, symlinks and xattrs live in a sidecar that Lix's own diff, merge and restore
ignore. Full list in `reports/lix-gap-analysis.md` §5.

## Not measured

The head-to-head latency table against JuiceFS is **NOT MEASURED**: the harness refuses it
because the two backends acknowledge at different durability rungs (Lix `D0`, JuiceFS
`D3`), and the refusal was not bypassed. Also not measured: sandboxes on the two compute
hosts (blocked — both currently poll another control plane and were deliberately not
repointed), cross-host visibility through two live FUSE mounts, disk exhaustion, sustained
CPU and RAM, and behaviour against a real remote bucket rather than the local object store
used here. Cross-replica visibility and conflict resolution *were* measured, between two
independent replicas in separate processes.

The guest-facing filesystem has been exercised only against an in-process stand-in for the
daemon. It has never been driven by a real Lix repository. That is the largest untested
seam in the branch.

## Review notes

- Default behaviour is unchanged with the flag off; that is the property to check first.
- Configuration refuses to admit a volume unless the object prefix starts with `uvlix/`
  and the bucket is not `platinum-local-storage`.
- Migration `0103` must be applied before any control plane that can write `driver='lix'`.
- Full evaluation: `reports/LIX-EVALUATION.md`. Gap analysis: `reports/lix-gap-analysis.md`.

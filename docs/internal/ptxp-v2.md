# PTXP v2: one durable computer, split by what each byte is worth

Status: accepted direction, 2026-10-28 (§12 is the north star). Owner: Marko. Nothing here is built
unless it says "today". Read against origin/main `d6e230474` (#2036). It
revises the state model and autopilot in [`ptxp.md`](ptxp.md); where the two
disagree, this page wins once it is accepted, and `ptxp.md` is updated to match.

## Executive summary

**What failed.** Today each box keeps everything on one root volume: the OS
and tools, the user's code, every cache, `node_modules` and Docker data. All of
it is versioned and replicated on the same schedule. On `main` that added up to
about 4.2M files. The save path's file index then hit its cap, saves failed
silently for about 4 hours, and the stop dropped 14.6 GB of work
([`root-disk-unsaved.md`](root-disk-unsaved.md)). The work that actually
matters (repositories and uncommitted changes) is a few GB, and it was lost
because tens of GB of rebuildable data shared its disk. `main2` still has the
same layout: 65 GB used of 79, 2.41M inodes, 57 suna worktrees of which 49 are
clean, and a load of 16.8 on 8 vCPU (measured today, below).

**The decision.** Split each box into four stores, one per durability class,
and give each store its own save, replication and fork rules:

| Store | Holds | Save | Survives host loss | Fork |
|---|---|---|---|---|
| **work** volume | repos, `.git`, worktrees, uncommitted changes | every ≤ 10 s; **RPO ≤ 60 s enforced** | yes, ≤ 60 s lost | copied as it is now (copy-on-write) |
| **machine** volume (root) | OS, `/opt/pt`, installed tools | on stop, hourly, `ptxp save` | yes, to its last save | copied as it is now (copy-on-write) |
| **home** volume (today) | logins, agent sessions, settings | as today | yes | the same volume, shared |
| **scratch** disk (new) | caches, package stores, `node_modules`, build output, Docker, dev databases | **never** | **no, it is rebuilt** | instant copy on the same host, else empty |

Running processes are not saved. After a restart, the shells, agents and
services that were running are reopened from a session record.

**Compute model.** Every window and agent goes to **one elastic box**. The box
grows CPU and RAM live under load and shrinks when idle. A second box is made
only when the first is at its size cap, or when isolation is asked for. That
second box is a copy-on-write fork of the first box's machine and work as they
are now. Its results come back through git and are never merged as files.
Nothing waits on a question with a timeout. Compute is implicit (§11):
the user has one computer on Platinum, and machines (boxes) sit underneath
with auto-generated names. Windows land on the primary machine, which the
system chooses and moves by itself after a rescue. Names are handles for
scripts, and a retired machine never shows up as a choice.

**Effort and asks.** About **7 engineer-weeks of platform work** (scratch disk,
work volume with one writer, save never blocked by the file index, RPO
enforcement, live resize validated) plus about 3 weeks of ptxp work, in four
phases. Phase 0 is ptxp-only and starts now. `main2` moves over with no data
loss and about 2 minutes of quiet time. Founder decisions needed:
- **Go.**
- A price for scratch disk.
- Turning on `PT_LIVE_RESIZE=root` in each lane after validation.
- Deploying `fix/vol-stale-mount-merge` before anything relies on the shared
  home.

Live shared `/work` across boxes, which needs node share and shared-fs-10k, is
**deferred and gated**. It is not needed for the single-user product.

## Phases at a glance

| Phase | What | Who | Effort | Done when (measured) |
|---|---|---|---|---|
| **P0 Hygiene now** | worktree GC, one package store + prune, Docker prune, rename/retire, window never auto-creates, create lock, resumable setup, client RPO watch, implicit compute CLI (§11) | ptxp | 1 wk | main2 root < 1.2M files and < 40 GB; 0 auto-created boxes; save age p99 ≤ 60 s for 3 days |
| **P1 Split storage** | scratch disk, single-writer work volume, index off the save path, RPO enforcement; migrate main2 | platform + ptxp | 5 eng-wk platform, 1 wk ptxp | work commit p95 ≤ 5 s; unsaved age p99 ≤ 60 s for 7 days; files per commit p95 ≤ 5k; host-loss drill loses ≤ 60 s |
| **P2 Elastic box** | live CPU/RAM validated and on for root boxes; autopilot grows and shrinks | platform + ptxp | 1 eng-wk + 0.5 wk | 4→16 vCPU live in ≤ 15 s with 0 process restarts; window → prompt p50 ≤ 0.6 s, 0 questions |
| **P3 Fork-at-now, identity, restore** | fork = machine + work as they are now, scratch copied on the same host; `ptxp land`; handles; session restore | ptxp + 2 days API | 1.5 wk | fork p50 ≤ 6 s (same host, `node_modules` ready); restart → sessions back ≤ 10 s after boot |
| **P4 Gated** | node-shared `/work` for boxes on the same host; peer flush (RPO 0 for fsync) | platform | see shared-fs-10k F1; S2 ≈ 2–3 wk | the workspace benchmark ≤ 1.5× local; chaos drill RPO 0 |

---

## 1. Today: what the evidence says

| Fact | Evidence |
|---|---|
| A root-volume save is block-level. Dirty 1 MiB blocks go to a content-addressed image, a background commit runs 10 s after the first write, and commits are at least 5 s apart. File count does not limit the blocks. | `hosts/host-agent/internal/vold/types.go:1-21`; `apps/api/src/vol/mounts.ts:645` (`ROOT_POLICY`); `vold/commit.go:1732-1747` |
| The **file index** is built on the save path. A delta driven by dirty inode blocks falls back to a full diff when it cannot place every change, or past 16,384 dirty blocks. That fallback hit the path cap (256 MiB, now 1 GiB) and made the whole save fail. | `hosts/host-agent/internal/volimg/delta.go:26-47, 441-462`; `volimg/walkcap.go:12-24`; #2028 |
| A failed save backs off from 30 s up to 15 min. After #2028 it never drops writes, and the next start is refused (`root_volume_unsaved`). | `vold/commit.go:2065-2073`; `apps/api/src/vol/rootVolume.ts:287-318` |
| Nothing on a box is excluded from saving. There is no exclude list. `/var/cache/pt`, `/tmp` (a loop ext4 file `/var/lib/pt-tmp.ext4`) and `/var/lib/docker` all live on the root volume and are saved. | no exclude in `vold/` or `volimg/`; `hosts/host-agent/cmd/host-agent/pt-tmp-migrate.sh:26-48`; `ptxp/image/setup.sh:157-159` (Docker sets no `data-root`); main2 `findmnt /tmp` = `/dev/loop0` |
| Caches are on `/work`, which is on the root volume: `XDG_CACHE_HOME`, `PNPM_STORE_DIR`, npm/bun/uv/go caches → `/work/.cache`. Nothing is ever garbage-collected. | `ptxp/image/setup.sh:97-142`; no prune anywhere in `ptxp/` |
| There is no unsaved local disk for a sandbox. `/run` is a tmpfs. | `hosts/invm-agent/cmd/invm-agent/platformboot_cleanroot.go:136-141` |
| Flush levels `node` and `peer` exist. Neither survives host loss until manifest replay (S2) is built. Off by default. | `hosts/host-agent/internal/vold/flushdur.go`; [`vold-flush-durability.md`](vold-flush-durability.md) |
| A fork commits a running source first (waiting up to 120 s), then copies metadata only (blocks shared). **Other mounts are attached by reference, not copied.** | `apps/api/src/api/sandboxes.ts:1727-1767, 1655-1665`; `apps/api/src/vol/service.ts:289-330` |
| One writer per root volume is enforced: generation fencing, `409 root_volume_in_use`. A non-root private mount commits through a **merge**, and a stale private mount's merge has already deleted about 12k files. That fix is not deployed. | `rootVolume.ts:10-14, 216-247`; `ptxp.md` Known issues; branch `origin/fix/vol-stale-mount-merge` |
| Disk is thin. The device is the size of the plan cap and holes are not stored. Root disks are billed by unique bytes stored. Autogrow triggers at 90% (+50%, ≥ 10 GB, up to the cap). Root disks booted before #2036 grow at their next start. | `apps/api/src/vol/mounts.ts:867-876`; `apps/api/src/diskGrow.ts:66-77`; `billingFinalize.ts:583-589`; `volumeMetering.ts:7-12` |
| Live CPU/RAM resize is built but off (`PT_LIVE_RESIZE`, headroom fixed at cold boot, max 16 vCPU / 32 GiB) and not validated on a real host. Per-box caps: t2 8/16, t3+ 16/32. | `hosts/host-agent/cmd/host-agent/live_resize.go:67-127`; `apps/api/src/liveResize.ts:75-94`; `apps/api/src/config.ts:954-963`; [`live-resize.md`](live-resize.md) |
| Root-volume boxes never memory-snapshot. A stop is a final commit plus teardown, so processes die. | `cmd/host-agent/main.go:4438-4442`; `sandboxes.ts:7746, 7899`; `cmd/host-agent/vol_root.go:48-81` |
| The busy gate's 10 s timeout picks "new" when the box is busy. The new name is the lowest free `<box>-N` from one listing, with nothing reserved. A 409 `name_taken` is not retried. | `ptxp/crates/ptxp/src/newwin.rs:31-44, 324-337`; `ptxp-term/src/newwin.rs:141-159, 248-255`; `ptxp-api/src/error.rs:59-65`; `apps/api/src/api/sandboxes.ts:4091-4097` |
| Setup uploads a 7.2 MB binary (2.6 MB gzipped) through `PUT /files`, which is admitted by the upload spool (32 active, `503 overloaded`). The client gives up after 60 s and leaves a box that is running but not set up. Create already honours `Idempotency-Key`. | `ptxp/crates/ptxp/src/setup.rs:60-150`; `apps/api/src/fileUploadSpool.ts:70-131`; `ptxp-api/src/client.rs:12, 443-452`; `sandboxes.ts:2994-3006` |
| Boxes are sandbox rows. Names are unique among live rows and can be renamed (`PATCH {name}`). A root mount cannot be pointed at another volume. There is no retired or hidden state, and the box listing shows every state except deleted. | `apps/api/src/db/schema.ts:1146`; `sandboxes.ts:5108-5161, 4823-4834`; `ptxp-api/src/boxes.rs:50-66, 188-301` |
| Sessions are held shells (`ptxp hold`, 4 MiB ring). They survive a dropped link. After a restart they come back only through `ptxp resize`. | `ptxp/crates/ptxp-term/src/hold.rs:1-93`; `ptxp/crates/ptxp/src/commands.rs:1483-1551` |

**Measured on main2 today** (read-only `ptxp exec`):
- root 79 GB, 65 GB used (88%), 2,412,030 inodes;
- home is a separate block device (`/dev/vdb`, 14 GB, 22k inodes);
- `/work/.cache` 8.7 GB, `/opt/pt` 11 GB;
- suna has 57 worktrees (51 under `suna/.claude/worktrees`): 8 have uncommitted changes and 6 have `node_modules`;
- suna has 15,088 tracked files and a 1.2 GB `.git`;
- pnpm 8.11.0 in every repo;
- 8 vCPU / 15 GiB with load 16.8 (the box is saturated).

The user measured: suna plus agent worktrees 28 GB, two 4.8 GB pnpm stores,
Docker 6 GB.

**Diagnosis:**
1. **The save path does work in proportion to the whole tree.** The file
   index on the save path costs that much, so any box with enough files can
   stall its own saves.
2. **One volume carries four durability classes.** A failure caused by
   rebuildable bytes therefore takes precious bytes down with it.
3. **New boxes come from a stale machine.** `/work` sits inside the machine,
   so a box made from a 2-day-old save gets 2-day-old code.
4. **Compute is fixed in size.** Pressure therefore turns into more boxes
   (and races) instead of a bigger box.

## 2. State model by durability class

### Decision

Each box is made of **four stores plus memory**:

| Class | What (explicitly) | Store | Versioned | Saved | Replicated | Shared across boxes | Stop | Host loss | Fork |
|---|---|---|---|---|---|---|---|---|---|
| **Work** (precious) | repos, `.git`, every worktree including agent worktrees, uncommitted and untracked source, `.env*` files, `/work/.pt` (leases, services, session records) | **work volume** `work-<box id>` at `/work`, a block ext4 with **one writer** | yes | background commit 10 s after the first write, then at least every 5 s while dirty; RPO ≤ 60 s (enforcement below) | S3 (L2 when present); `peer` flush in P4 | per box; a fork copies it as it is now; live sharing is P4 | kept (final commit, never dropped) | ≤ 60 s lost | CoW copy as it is now |
| **Machine** | OS, apt packages, `/opt/pt` toolchains, global npm/bun/cargo binaries, `/etc` | **root volume** `root-…` (today), forked from the reference `ptxp-machine` | yes | on stop, hourly, `ptxp save` (tags `ref-vN`) | S3 | the reference (read-only fork source) | kept | last commit (≤ 1 h); worst case the reference | CoW copy as it is now |
| **Identity** | logins, agent sessions and memory, settings, shell history, Desktop | **home volume** (today) | yes | as today | S3 | every box, by reference (node share when on; private + `fresh.rs` guard until the stale-merge fix ships) | kept | ≤ last commit | the same volume |
| **Rebuildable** | the pnpm/npm/bun/uv/go/cargo caches and stores, `node_modules`, `.next` `.turbo` `dist` `target` `*.tsbuildinfo`, Docker (`data-root`, images, containers and their volumes), dev database data dirs (pt-postgres, local Supabase), `/tmp`, Playwright browsers downloaded at runtime | **scratch disk** at `/scratch`, a sparse file on the host's XFS data root, attached as a second virtio-blk disk | **no** | **never** | **no** | per box (a per-host read-only package cache comes later) | kept on that host for 7 days; a start prefers that host | **lost and rebuilt** (`pnpm install`, `docker pull`, migrations + seed) | same host: reflink copy (instant, CoW); other host: empty |
| **Running** | shells, agents, dev servers, dockerd, postgres | RAM | no | no | no | no | gone; **session record** restores them (§5) | gone; same | not carried |

Everything rebuildable lives on scratch. Work and machine therefore hold only
bytes that cannot be regenerated, and their save cost scales with **what
changed in source**, not with the size of the dependency tree.

### How rebuildable data gets onto scratch (routing)

There is no filesystem magic. Routing uses tool configuration, links and a
safety net. Box setup writes this map, and the box agent enforces it every
30 s:

| Thing | Routing |
|---|---|
| Caches | `XDG_CACHE_HOME=/scratch/cache`. npm, bun, uv, pip, go, turbo and mise caches go under it. |
| Package stores | **one** `PNPM_STORE_DIR=/scratch/pnpm-store`, the same for every pnpm major (pnpm puts each major's format in its own `vN` subfolder, so one dir is the most that can be shared). `pnpm store prune` runs weekly. |
| `node_modules` | A **link** `<project>/node_modules → /scratch/nm/<path-hash>`. The box agent creates it on first sight of a `package.json` with no `node_modules`, at worktree creation (a `post-checkout` hook plus the `pnpm worktree create` wrapper), and on demand (`ptxp work localize`, which exists today, `ptxp/crates/ptxp/src/work.rs`). Because the store and `node_modules` are on the same filesystem, pnpm hard-links again; today it copies (`work.rs:95-115`). pnpm's global virtual store becomes an option in P2 if a repo moves to pnpm ≥ 10.12. |
| Build output | The same links for `.next`, `.turbo`, `target`, `dist`, `out`, `.vite`, `coverage`, `*.tsbuildinfo` dirs. They are added to `.git/info/exclude` as today. |
| Docker | `daemon.json` `"data-root": "/scratch/docker"` |
| Databases | `PT_POSTGRES_DATA=/scratch/pg` and Docker volumes (on scratch through `data-root`). A data dir that must survive is opted in with `ptxp keep <path>`, which moves it to `/work/.pt/keep/` (saved crash-consistent through the commit freeze; Postgres recovers by WAL). |
| `/tmp` | a folder on scratch (`/scratch/tmp`, bind-mounted at boot), never the root volume |
| **Safety net** | Each work commit reports its top changed directories (vold already computes changed paths for the index). Any directory with ≥ 50k changed files or ≥ 1 GB in a day, whose name is in the rebuildable list, is localized automatically. Any other such directory shows a warning in `ptxp status` and the box context. |

Rejected:
- **An exclude list inside vold** (skip paths at commit). Commits are
  block-level ext4 images, so excluding paths would turn it into a file-level
  store.
- **One volume with per-path classes through nodefs.** That only works on
  FUSE, which is shared-fs-10k F1 (4 eng-wk) and has unmeasured performance;
  it stays the P4 route.
- **A separate *saved* "cache" volume.** It still uploads the churn, and it
  still has to be indexed and billed.
- **tmpfs for caches.** It costs RAM, and 10–30 GB is not affordable.

### RPO for work: ≤ 60 s, enforced

> **Superseded by M0** ([`vol-rpo.md`](vol-rpo.md)): the bound is now 60 s
> for work, machine and home alike, on by default for every org. It is
> enforced by a host-side crash-consistent cut at 15 s that never waits on
> the guest, and by backpressure in proportion to the projected unsaved age
> (from 30 s). It alerts at 45 s (at risk) and 60 s (breach), and pages at
> 5 minutes. The limits below are the older hosts' behaviour, kept for
> reference.

- **Measure.** vold tracks, per mount, `unsaved_age_s` (now minus the oldest
  write not yet in a commit) and `dirty_bytes`. It reports both in the mount
  heartbeat. The API exposes them on the sandbox as `work_disk`, shaped like
  `root_disk` (`apps/api/src/vol/rootDisk.ts:15-26`).
- **Keep it small by construction.** With rebuildable data on scratch, a work
  commit holds source edits: KB to MB, a few hundred files.
- **Never blocked by the index.** A commit is accepted when its blocks and
  `image.json` are durable. The file index is built afterwards and on its own:
  a failed or too-large index marks the commit `index_pending` and is retried,
  but it never fails the save, holds a stop, or refuses a start. A fork or a
  files read of a commit without an index builds it on demand. This removes
  the `tree_too_large` failure class for good.
- **Alerts:**
  - unsaved age > 60 s: a warning line in the window title, `ptxp status` and `/run/pt/context.md`;
  - > 5 min: an ops alert `vold.rpo_breach` with mount, host and the last error (#2028's `vold.mount_stranded` covers only the closed case);
  - a dashboard of p99 unsaved age per lane.
- **Backpressure.** Past 15 min unsaved, or 4 GiB dirty, vold slows the work
  device's writes. It caps queue depth and adds latency, the way a full disk
  cache would. Unsaved data therefore cannot grow without bound while the
  cause is fixed. Writes never fail and the guest never sees EIO.
- **Never discard.** #2028's rule applies to every single-writer mount, not
  only root: a closed mount keeps its overlay until it commits. Writes are
  dropped only on an explicit discard, a fenced generation or a deleted
  volume.
- **P4: RPO 0 for fsync.** The `peer` flush level plus manifest replay (S2)
  makes acked fsyncs survive host loss
  ([`vold-flush-durability.md`](vold-flush-durability.md)).

## 3. Sizing

### Decision

| Resource | Rule |
|---|---|
| **Machine (root) disk** | Thin. The device is booted at the plan cap (today's #2036). The filesystem starts at 40 GB and autogrows at 90% (+50%) up to the cap. It is billed by unique bytes stored. Expected to stay ≤ 20 GB once caches leave it (`/opt/pt` is 11 GB). |
| **Work volume** | Thin, the same mechanics as root: the device at the cap and the filesystem growing. It starts at 20 GB and autogrows to the cap. It is billed by unique bytes. Expected: suna `.git` 1.2 GB plus about 15k files per live worktree. |
| **Scratch** | A sparse file, 100 GB by default and up to 400 GB, growing by itself at 90%. It is billed **by allocated bytes** while it exists, at a non-replicated rate (proposal: 36 µ$/GB-h, half the disk rate in `config.ts:437-442`; founder to set). It is evicted 7 days after stop, or earlier, oldest first, under host disk pressure (hosts have about 7.5 TB XFS each, [`host-disk-layout.md`](../host-disk-layout.md)). |
| **CPU / RAM** | **Boot small, grow live.** The floor is 4 vCPU / 8 GiB. Headroom goes up to the tier's per-box cap (t3: 16/32) and is reserved at cold boot (`live_resize.go`). Grow by doubling when CPU PSI `some avg10` > 25 or load per CPU > 0.85 holds for 60 s, or memory PSI > 10 or MemAvailable < 15% holds for 30 s (the thresholds `newwin.rs` already uses). Shrink by halving after 15 min under 25% use, never below the floor and never by restart. Billing follows the landed size (`liveResize.ts`). |
| **Grow before fork** | A busy box is **grown first**. A second box is made only when the box is at its cap and still saturated for 5 min, or when isolation is asked for. |
| **Caps** | The tier's per-box cap (`config.ts:954-963`). **Ask:** raise the t3+ per-box cap for root-volume boxes to 32 vCPU / 64 GiB. A host has 96 threads and 377 GB ([`host-disk-layout.md`](../host-disk-layout.md)), and one 32c box is cheaper to run than two 16c boxes that each need their own scratch and install. |

Rejected:
- **Fat fixed boxes (today's R28 default, 16c/32g).** They bill
  allocation all day.
- **Disk sized by provisioning.** That is how the 80 GB wall happened.
- **Restart to resize.** It kills processes, so autopilot could never do it
  under a live session.

## 4. Compute scaling and the window model

### Decision

1. **A window or agent opens on the user's current box, instantly, every time.**
   There is no question and no timeout that picks an action. The gate's probe
   stays, but only to inform: when the box is saturated **and at its cap**,
   the window opens on the box and prints one line, `your computer is at
   16 vCPU and saturated — ptxp new gives a task its own machine, forked from
   now (~6 s)`. §11 gives the line before P2 and says which box is "the
   user's current box" (the primary). The old prompt
   is still available as `new-window = ask`, but its timeout always means
   "here".
2. **A bigger box is the first response to load.** Autopilot (the link daemon,
   `ptxp/crates/ptxp/src/autopilot.rs`) grows the box live under the
   thresholds in §3. Until live resize is on (P2), it never restarts a box
   that has a session or agent attached.
3. **Another box only for these:**
   - **cap reached**: autopilot offers it, and creates it itself only for
     `scale --for-agent` requests under the existing spend guards;
   - **isolation**: `ptxp new`, `ptxp fork`;
   - **a different machine**: `ptxp new --machine ref-vK`.
4. **Another box sees current code by fork-at-now.**
   - Its machine and work are CoW forks of the source's root and work
     volumes, each committed first. A work commit is small, so this is
     sub-second plus about 4 s of boot (measured fork 5.3–9.1 s today,
     `ptxp.md` Measured).
   - Its scratch is a reflink copy when it lands on the same host, which the
     scheduler prefers (`scheduler.ts:995-1044` `preferHostIds`). So
     `node_modules` and the stores are ready at once.
   - The reference (`ptxp-machine`) is used **only** for brand-new boxes and
     recovery. A box therefore never boots with stale repositories, because
     work is never in the reference.
5. **Results come back through git, never by file merge.**
   - `ptxp land <box> [repo]` runs `git fetch` from the fork's repo into the
     source, over the link (`git fetch "ext::ptxp exec <box> -- git-upload-pack /work/<repo>"`).
     It lists new branches and commits, and the user or agent merges with git.
   - Uncommitted changes stay on the fork until they are committed.
   - Two boxes never write the same work volume. That makes the stale-merge
     data-loss class impossible by construction for work.
6. **Creation is single-flight and idempotent.**
   - Boxes are created only by an explicit command or by the one autopilot
     daemon. A window never creates one.
   - A local create lock (`~/.local/state/ptxp/create.lock`) and an
     `Idempotency-Key` (`sandboxes.ts:2994-3006`) are used.
   - On `409 name_taken` it takes the next free name.
7. **A box is ready only when it is set up.**
   - The box fetches its own ptxp binary by sha from the release CDN
     (`/ptxp/releases`, which needs the read token go-ahead, `ptxp.md` Known
     issues), or the template has it baked in. A client upload is only the
     fallback, retried for up to 5 min.
   - A box whose setup did not finish is labelled `setup: pending` and resumes
     setup on the next attach. It is never handed to a window half set up.

Rejected:
- **Shared live `/work` as the default now.**
  - It needs node share on for the org and FUSE performance within 1.5×
    local (unmeasured).
  - Across hosts it needs shared-fs-10k F2–F4 (about 20 eng-wk) for git to be
    correct.
  - It inherits the merge path that already lost about 12k files.
  - It stays P4, gated by the benchmark, for boxes on the same host.
- **One box per window.** It multiplies installs, scratch and cost.
- **The timeout-driven busy prompt.** A walk-away answer must never create
  billable compute.

## 5. Identity: names are handles

### Decision

- **A box is a handle `name → {sandbox, machine volume, work volume}`.**
  - The handle is the sandbox name `box-<name>` plus metadata `pt.box`.
  - Volumes are named by the box's **id**, not its name (`work-<box id>`,
    `root-…`). Renaming a box therefore never renames storage.
  - `ptxp rename <a> <b>` = `PATCH {name}` (`sandboxes.ts:5108-5161`, which
    exists) plus the metadata.
- **Re-point after a rescue: `ptxp repoint main --to main2`.**
  1. Stop `main` and rename it `retired-main-<yyyymmdd>`, with metadata
     `pt.retired=<ts>`.
  2. Rename `main2` to `main`.
  3. Move the default box (`ptxp use`).

  Nothing is deleted. §11 makes this unnecessary for users: the primary
  moves by itself, and `repoint` stays only as a hidden advanced command.
- **No stale picks.**
  - Pickers, the busy line, `ptxp ls` and the web list show only handles
    without `pt.retired`.
  - `ptxp ls --all` shows retired boxes.
  - A retired box is deleted after 14 days. Its volumes are kept 30 days
    after that unless the user says otherwise.
- **Platform (2 days).**
  - `PATCH /v1/sandboxes/:id` takes `metadata` (today it takes only the name).
  - `GET /v1/sandboxes?metadata.pt.retired=absent` filters on the server.
  - Until then ptxp filters on the `retired-` name prefix.

Rejected:
- **Swapping the root mount under a handle.** A root mount is fixed
  (`rootVolume.ts:44-58`), and re-pointing is a rename, which is cheaper and
  atomic per row.
- **Deleting the old box on rescue.** A rescue is exactly when a second copy
  is worth keeping.

## 6. Processes and sessions across restart

### Decision

**Make restarts rare, and make the ones that remain resume by intent.**

- **Rare.** CPU, RAM and disk change live (P2, #2036). Idle-stop never fires
  under a live window or agent (#2031), and never on the primary at all
  (2026-12-12: it runs until `ptxp stop`). The remaining causes are host
  maintenance or loss, an extra machine's idle stop, and machine restore.
- **Session record.** Every 30 s and before a stop, the box agent writes
  `/work/.pt/sessions/<box>.json`, which is saved with work. For each held
  session it records:
  - the id;
  - the cwd;
  - the foreground command;
  - the agent kind and its resumable session id (for example Claude's session
    in `~/.claude/projects`);
  - the last 2,000 lines of scrollback (also mirrored to `/scratch`).

  It also records the declared services from `/work/<repo>/.pt/services.toml`
  (`pnpm dev`, `supabase start`, …).
- **On boot the box agent restores, in this order:**
  1. dockerd and pt-postgres (from scratch, or fresh);
  2. declared services, one at a time (the `c66e080bc` ordering);
  3. each held shell in its cwd, with the scrollback reprinted dim and a line
     `restarted <time>: processes were stopped`;
  4. for an agent session, its resume command pre-typed at the prompt
     (`claude --resume <id>`) but not run. Enter resumes it.

  `restore.agents = run` makes resuming automatic for users who want it. The
  link daemon redials, and ports come back by themselves (today's behaviour).
- **Host loss.** The same restore runs from the last work commit (≤ 60 s old).
  Scratch is empty on the new host, so services start after
  `pnpm install --frozen-lockfile` (measured on suna: cold 38.4 s, warm
  15.8 s).

Rejected:
- **Memory snapshots or live migration of root-volume boxes.** They are
  refused today (`sandboxes.ts:7746`), estimated at 4–6 weeks and high risk
  (`ptxp.md`), and they still don't survive host loss.
- **Automatically re-running an agent's last step.** It can repeat a
  destructive command.

## 7. Hygiene

### Decision

The box agent runs these daily. They are also on demand with `ptxp gc
[--dry-run]`, and every action is an event.

| What | Rule | main2 today |
|---|---|---|
| **Agent worktrees** | Remove (`git worktree remove`, then its scratch `node_modules`) a worktree that is clean, whose HEAD is on a remote or merged into the default branch, and that is untouched for 7 days. A worktree that is dirty or has unpushed commits is **never** removed; it is listed in `ptxp status` after 14 days. `git worktree prune` follows. | 57 worktrees, 49 clean → most removable |
| **Package store** | One store on scratch. `pnpm store prune` weekly. Duplicate stores from older layouts are deleted after the move. | two 4.8 GB stores (user measurement) |
| **Docker** | `docker system prune --filter until=168h` plus `builder prune` weekly, on scratch | 6 GB on root |
| **Caches** | All under `/scratch/cache`. Anything under it that is not used for 30 days is removed. | 8.7 GB in `/work/.cache` |
| **Retired boxes** | §5 | stale `main` |
| **Budget line** | `ptxp status` shows work, machine and scratch bytes, and the top 5 directories by growth this week | — |

Rejected:
- **Leaving GC to the user.** 51 agent worktrees show that agents never
  clean up after themselves.
- **Deleting dirty worktrees after a time limit.** Precious data is never
  removed by a heuristic.

## 8. Platform work (order, effort)

| # | Component | Work | Effort | Phase |
|---|---|---|---|---|
| A | vold + API | **Index off the save path.** A commit acks on blocks plus `image.json`. The index is built asynchronously (`index_pending`) and never fails a save, stop or start. A fork or files read builds a missing index on demand. Extends `volimg/delta.go` and `vold/commit.go`. | 1 eng-wk | P1 |
| B | API + vold | **Single-writer data volumes.** `volumes: {"/work": {volume, exclusive: true}}` reuses the root writer fencing (generation, `assertRootWriter`, `409 volume_in_use`) for a non-root mount. Its commits fast-forward and never merge. #2028's never-discard rule is generalized to it. | 1–1.5 eng-wk | P1 |
| C | host-agent + API + billing | **Scratch disk.** `scratch_gb` on create. host-agent makes a sparse file on the XFS data root and attaches it as virtio-blk. It is kept 7 days after stop, preferred at placement, reflink-copied on a same-host fork, and evicted oldest first under pressure. It is metered by allocated bytes. | 2 eng-wk | P1 |
| D | vold + API + ops | **RPO enforcement.** `unsaved_age_s` and `dirty_bytes` in heartbeats, `work_disk` on the sandbox, the `vold.rpo_breach` alert, backpressure on the device, a dashboard | 1 eng-wk | P1 |
| E | host-agent + API | **Live resize on.** Run the validation checklist ([`live-resize.md`](live-resize.md)) on a real host, set `PT_LIVE_RESIZE=root` Development → Staging → Production, add shrink. Optional: the 32c/64g per-box cap. | 1 eng-wk | P2 |
| F | API | `PATCH` metadata plus a metadata filter on the list | 2 days | P3 |
| G | vold + API | Deploy `fix/vol-stale-mount-merge` (built). It protects the **home**, which stays multi-writer. | 1 wk to finish and roll out | before P1 ships |
| H | vold | S2 manifest replay, then `peer` flush for work (RPO 0 for fsync) | 2–3 eng-wk | P4 |
| I | vold + guest | Node-shared `/work` for boxes on the same host (shared-fs-10k F1) | 4 eng-wk | P4, gated |

Platform total for P1–P3 is A–G, **about 7 engineer-weeks**. The critical
path is A → B → (C ∥ D) → the main2 migration.

**Guest (ptxp, in `ptxp/image` and the box agent).** About 3 wk:
- the class map and its enforcement;
- `/scratch` setup (bind `/tmp`, Docker `data-root`, store);
- `ptxp gc`;
- session records and restore;
- `services.toml`;
- `ptxp land`, `rename`, `repoint`, `keep`;
- the informing gate;
- the create lock;
- self-fetched binary and resumable setup;
- autopilot grow and shrink.

**What ptxp alone can do now (P0, no platform change):**
1. worktree GC;
2. one store plus pruning;
3. Docker prune;
4. cache consolidation (still on root, but bounded);
5. rename, repoint and retire through name prefix plus `PATCH {name}`;
6. the gate never creates on a timeout;
7. the create lock and the retry on `name_taken`;
8. setup marked pending and resumed, with a 5-min upload retry;
9. a client RPO watch: warn when `root_disk.saved_at` is older than 60 s
   while there are unsaved bytes (`ptxp-api/src/root_disk.rs`);
10. session records and restore on the root volume.

## 9. Migrating main2 (no data loss, about 2 min quiet)

Preconditions: A–D are in the lane, and main2's `root_disk` reads saved
(`ptxp status`). **Nothing is deleted until step 8.**

1. **Pin a restore point.** Commit main2's root and tag it `pre-v2-<date>`.
   A tag cannot be garbage-collected.
2. **Dry run.** `ptxp migrate v2 --box main2 --dry-run` lists:
   - each repo with its HEAD, `git status --porcelain`, stash list and
     worktree list;
   - what moves to work and what goes to scratch (by the class map);
   - expected bytes and files.
3. **Hygiene first.** Run `ptxp gc` on the clean agent worktrees. It shows
   the list and needs a yes. Dirty worktrees are kept.
4. **Live copy.**
   - Create `work-<id>` and attach it at `/mnt/work-new` on the running box
     (`attach_mount`, exists).
   - `rsync -aHAX` of `/work` into it, excluding the rebuildable list.
   - Repeat until a pass copies < 50 MB.
5. **Quiet window (about 2 min).**
   - `SIGSTOP` the process groups of every session, agent and service with a
     cwd in `/work`.
   - Run the final rsync pass, then commit the work volume.
   - Verify: per repo, the HEAD, porcelain status, stash and worktree list
     match step 2, and the sha256 of every untracked non-rebuildable file
     matches.
   - Any mismatch → `SIGCONT` and abort, with nothing changed.
6. **Swap at a restart.**
   1. Rename the old `/work` on root to `/var/lib/pt/work-v1`.
   2. Restart main2 with `/work` = the work volume (exclusive) and `/scratch`
      new.
   3. Sessions restore by intent (§6).
   4. `pnpm install` per active worktree runs in the background into scratch
      (warm about 16 s on suna).
7. **Retire the stale `main`.** No rename is needed: main2 is already the
   primary (§11). The stale `main` becomes `retired-main-<date>`, which is
   automatic from P3 and `ptxp retire main` until then.
8. **After 14 days green** (RPO p99 ≤ 60 s, no restore mismatch): delete
   `/var/lib/pt/work-v1` and the root's caches in one commit, so stored bytes
   drop. Delete the retired `main`. The `pre-v2` tag is kept 30 days.

Rollback at any step before 8 is a restart on the `pre-v2` tag or on the
untouched `/var/lib/pt/work-v1`. Other boxes take the same path through
`ptxp upgrade`.

## 10. Measurements and done criteria per phase

Every number is a `ptxp` metrics event (`ptxp.md`, Metrics) and is reported
per lane against the exact SHA:

| Metric | Today | P0 target | P1 target | P2/P3 target |
|---|---|---|---|---|
| Files on the saved volumes (main2) | 2.41M (incident: 4.2M) | < 1.2M | work < 400k, root < 400k | same |
| Bytes stored, root + work (main2) | 65 GB used | < 40 GB | < 25 GB (scratch apart) | same |
| Save latency, work commit p95 | n/a (root: 2.6–4.8 s for a running disk, `ptxp.md`) | — | ≤ 5 s | ≤ 5 s |
| Unsaved age p99 | unbounded (4 h incident) | ≤ 60 s (warned) | ≤ 60 s (enforced) for 7 days | same |
| Files per commit p95 | not reported | reported | ≤ 5k | same |
| Fork time p50 | 5.3–9.1 s, code from the last save | same | same, code from now | ≤ 6 s with `node_modules` ready (same host) |
| New window → prompt p50 | 0.55 s, can block 10 s | ≤ 0.6 s, never blocks | same | same |
| Busy → more CPU | a new box (≈ 6.5 s) or nothing | — | — | live grow ≤ 15 s, 0 restarts |
| Restart → sessions back | manual (only through resize) | ≤ 15 s after boot | same | ≤ 10 s |
| Host-loss drill (work) | not drilled | — | ≤ 60 s lost | P4: 0 for fsync |
| Boxes auto-created by a timeout | ≥ 1 (incident) | 0 | 0 | 0 |

**Phase done criteria:**
- **P0:** the targets above on main2 for 3 days, plus E2E green.
- **P1:** main2 migrated, with every repo's status identical (step 5). The
  P1 targets hold for 7 days. A deliberate host-loss drill on a throwaway box
  loses ≤ 60 s of work. A 4M-file `node_modules` tree on scratch changes
  nothing in the work save latency.
- **P2:** a saturated box grows 4→16 vCPU live with 0 restarted processes. It
  shrinks back after idle. The bill follows the landed size.
- **P3:** a fork from now carries an uncommitted edit made 5 s earlier.
  `ptxp land` brings a fork's branch back. A restart restores every held
  session in its cwd. No retired box appears in any picker.
- **P4:** the gates in [`shared-fs-10k.md`](shared-fs-10k.md) (F1) and the
  flush-durability chaos drill.

## 11. Implicit compute: your computer, not boxes

Founder feedback, 2026-10-27: the `main` wording, and having to think about
compute at all, is the wrong product. The bar is a cloud dev experience where
housekeeping is automatic for every user. §4 already sends every window to
one elastic box, and §5 already treats names as handles. This section takes
the last step: the user never has to see, choose or name a box.

### Decision

1. **One identity: your computer on Platinum.**
   - What a user has is **your computer**: the home (who you are: logins,
     agents, settings), the work (repositories and uncommitted changes), and
     whatever compute runs them right now.
   - `ptxp`, `ptxp attach` and every new terminal window open on it.
   - The default UX never shows a box name, never asks "which box?", and
     never says `main`.
   - The laptop or desktop the user types on is **this computer** (or the
     local computer). It is never "your computer" in a message.
2. **Machines underneath.**
   - A box is now called a **machine** in every message. It is one sandbox,
     auto-named, and its name is only a handle for scripts and agents.
   - Machines show up only where they help:
     - the `ptxp status` line, as an aggregate (`16 CPU · 64 GB · 2 machines
       · $0.90/h`);
     - `ptxp status --machines` (`-v`), one row per machine with its role;
     - the machine context (`/run/pt/context.md`), because agents place work;
     - a hidden global `--box <name>` flag for scripts and agents.
   - Existing names (`main`, `main2`, `main-2`, …) keep resolving, through
     `--box` and through the positional names commands already take.
   - The saved OS and tools (`ptxp save`, §2's machine volume) are the
     **saved setup** in messages, so "machine" means only one thing.
3. **The primary machine is the system's choice.** A window lands on the
   **primary**. It is resolved in this order:
   1. `--box <name>`;
   2. `$PT_BOX` (on a machine: that machine);
   3. a pin (`~/.config/platinum/default-box`), written only by the hidden
      `ptxp use <name>` and ignored while it names a retired or gone machine;
   4. the automatic primary.

   The automatic primary is the newest live machine that holds the current
   work:
   - **Candidates:** machines that are not retired, not failed, and not
     **extra**. A machine is extra when it has `pt.role=extra`, which `ptxp
     new`, `fork`, `scale` and the autopilot set at create. A machine made
     before this change is extra when it is named `<other machine>-N`, the
     only name those commands ever gave.
   - **Superseded** candidates drop out. A candidate is superseded when
     another one names it in `pt.supersedes` (`ptxp fork --replace` and
     rescue tooling set this), or when it is asleep and was last used
     before another candidate was made. That second case is the signature
     of a rescue, and it is the same rule `newwin.rs` `superseded` already
     uses to keep stale machines out of the busy offer.
   - **Choice:** the recorded primary while it is still a candidate. This
     keeps it sticky, so starting or stopping something never moves windows.
     Otherwise the choice is running before asleep, then the newest.

   The choice is recorded in `~/.config/platinum/primary` by every listing.
   A new window reads that file and the box cache only, with no listing, so
   window → prompt stays ≤ 0.6 s. Each window then refreshes the record in
   the background for the next one, so a rescue made on another computer
   reaches this one at its next window, not the first (closed in P3 by a
   server-side primary).

   | Machines | Primary | Why |
   |---|---|---|
   | `main` | `main` | the only candidate |
   | `main` running, `main-1`/`main-2` running (scale) | `main` | the others are extra |
   | `main` asleep since 04:32, `main2` made at 14:48 (a rescue) | `main2` | `main` is superseded; nothing is renamed or repointed |
   | `main2` (recorded), `main` started again by hand | `main2` | the recorded primary is sticky |
   | `main` and `main2`, pin `main2` from an older `ptxp use` | `main2` | migration turns that pin into the record (item 7) |
   | everything retired except `main-3` | `main-3` | with no candidate, the newest live machine |

4. **A window opens; it never asks.**
   - On a busy primary, the window opens there and prints one line:
     `your computer is busy · cpu 92% · mem 81% · 5 sessions — this window
     opens here; ptxp new gives a task its own machine`.
   - `new-window = ask` keeps the old picker as an opt-in. `new-window =
     here` turns even the line off (`main` still parses as `here`).
   - Load is answered by growing the primary live (P2, §4.2). Extra machines
     come only from the autopilot and agents (`scale --for-agent`), or from
     `ptxp new` and `fork` when someone explicitly asks for isolation.
5. **What users address are sessions and projects.** Users address
   terminals and agents (`ptxp tabs`, `attach --tab`) and repositories under
   `/work`. They do not address machines. Every command whose box argument
   used to default to `main` now defaults to the primary.
6. **Housekeeping is automatic.**
   - `retire`, `repoint` and `use` from #2043 stay as advanced commands,
     hidden from `--help`. `rename` is a user command since 2026-10-28: the
     founder asked that users name their machines whatever they like.
   - After a rescue the primary simply moves (item 3). The superseded
     machine is retired automatically once its work is captured: its root is
     saved and the replacement was forked from it. Nothing is deleted for 14
     days (§5). This step needs metadata `PATCH` (§8 F), so it is P3. Until
     then a superseded machine is never a window's target, and `status -v`
     shows it as `superseded`.
   - A machine's idle stop follows its role, not its name: none for the
     primary line (it runs until `ptxp stop`; founder, 2026-12-12) and 30
     min for an extra machine.
7. **Migration needs zero action.**
   - The first run of the new `ptxp` turns an existing `default-box` file
     (written by `ptxp use` or `repoint`) into the primary record. It is no
     longer a pin, so a later rescue moves the primary by itself.
   - Nothing is renamed. `main`, `main2` and every older extra keep their
     names and keep resolving.
   - The running link daemon of an older build is not restarted. It keeps
     the machine it was started for until the next attach.

**Wording:**

| Before | After |
|---|---|
| `main is busy … — open this window on a new box? [Y/n]` | `your computer is busy … — this window opens here; ptxp new gives a task its own machine` |
| `⬡ main…` (slow first byte) | `⬡ your computer…` |
| `ptxp attach main` · `ptxp exec main -- cmd` | `ptxp attach` · `ptxp exec -- cmd` (`--box <name>` for one machine) |
| `Box main · running · ptxp attach main` | `your computer is running · 16 cpu · 64 GB · ptxp attach` |
| "your saved machine" | "your saved setup" |
| skill and context: "the box", "main", "the user's computer" (the laptop) | "your computer", "machines", "the user's local computer" |

**`ptxp status`, before and after** (prod shape, main2 after the rescue):

```text
before
 name   state    size            region   ports
 main   stopped  8 cpu · 15 GB   eu-west
 main2  running  16 cpu · 64 GB  eu-west  3000 5432
disk  main2  500 GB, 435 GB free · grows by itself, live, up to 500 GB when 90% full
home  home at /home/dev, shared by every box · hook on · link on

after
your computer  running · 16 CPU · 64 GB · 1 machine · $0.90/h
  disk   500 GB, 435 GB free · grows by itself, live, up to 500 GB when 90% full
  ports  3000 5432 on localhost
  home   home at /home/dev · hook on · link on

after, ptxp status -v
 machine  state    size            role        region   ports
 main2    running  16 cpu · 64 GB  primary     eu-west  3000 5432
 main     stopped  8 cpu · 15 GB   superseded  eu-west
```

**Phases:**
- **Now (P0, ptxp only, #2057, verified live on prod):** primary resolution and its record, the
  migration, the aggregate status and `-v`, the hidden `--box`, `pt.role` and
  `pt.supersedes` at create, the informing window line, and the wording in
  the CLI, the machine context and the skill.
- **P2:** "grown live when busy" becomes true (§4.2, live resize on). The
  busy line then reads `growing to 32 CPU`.
- **P3:** the server keeps the role and the supersede link (metadata
  `PATCH`, §8 F). That brings automatic retirement of a superseded machine,
  and the primary readable by the web app and by other computers.

Rejected:
- **Keeping `main` as the visible name and renaming after each rescue.**
  It is the churn the founder objected to. It also needs `repoint` at
  exactly the moment the user is least able to think about it.
- **Hiding machines completely.** Agents need handles to place work, and
  the cost line has to say what is running.
- **A server-side primary flag now.** It needs metadata `PATCH` (P3). For
  one user, the local record plus the rules above give the same answer on
  every computer that lists the same machines.

## 12. North star: the elastic Desktop

Recorded with the founder, 2026-10-28. This section is the direction every
other section serves; where an earlier section reads as "boxes", read it
through this one.

### The goal

**A seamless, autoscaling cloud dev computer with a local developer
experience.** The developer keeps working as on their laptop (editor,
`localhost`, files, agents) while the computer behind it is a (micro)VM that
grows and shrinks with the work, never runs out and never loses anything.
The developer never chooses a machine or a size and pays for exactly what the
work uses.

### Volume-first: the Desktop is the volumes

| Volume | Holds | Shared how |
|---|---|---|
| setup | OS and tools, the image every machine boots | read-only, versioned; every machine boots one version copy-on-write |
| home | logins, agent sessions, settings | many writers, merged per file (built) |
| work | repos and uncommitted changes | one writer per volume today; one live filesystem across machines in the horizontal phase |
| cache / scratch | package stores, build caches, `node_modules`, build output | per machine, never saved; later a shared content-addressed cache |

Compute is a function applied to these volumes: attached on any host,
replaced at will, sized to the moment. One Desktop per user, one main config.

### Local DX

The Desktop appears on the developer's own computer while they work:

- every port of the Desktop on `localhost` (built: the link);
- the computer's files at the same paths on the machine, `/mac`, dragged-in
  screenshots and the clipboard (built);
- terminals that survive drops, restarts and sleep (built, #2031/#2086/#2098);
- **the code synced to the developer's computer** so local editors and tools
  see it (to build: a two-way, low-latency mirror of `work` onto the local
  disk, conflict-safe, excluding `node_modules`, caches and build output).

### Phase A: vertical (first)

1. **Live resize** of CPU and RAM on the running machine, up to a
   per-machine cap (e.g. 64 vCPU / 256 GB; never more than one host).
   Built behind `PT_LIVE_RESIZE` (`docs/internal/live-resize.md`).
   Done 2026-10-30: validated on a dev host and the production canary
   (`verify/live-resize-e2e.ts`), on for root-volume machines (every PTXP
   machine): each boots at a floor of a quarter of its size and moves live
   between the floor and 8x it (64 GB: 16..128 GB, up to 32 vCPU), billed per
   second for what it has; a shrink never takes memory in use. Next: autoscale
   it (grow under load, shrink when idle) and raise the API's per-machine caps
   (16 vCPU / 64 GB today) to the ceiling.
2. **Live migration** of a running machine to a bigger or emptier host when
   it outgrows its node, and of small neighbours away to make room. Volumes
   are network-backed, so only RAM moves (pre-copy; post-copy for large
   memory). Not built: Platinum has cold moves only today. Required, not
   optional: growth must never fail because one host is full.

Done when: a running machine goes from 4 to 32 vCPU and back with no
restart, and moves to another host with its terminals, ports and agents
intact, pause under a second.

### Phase B: horizontal (later)

More machines on one Desktop, placed per **session** (a window, an agent, a
long-running service): new sessions land where there is room, sessions grow
their machine vertically, empty machines sleep. It stays one computer through
three illusions, built together:

- **one filesystem**: every machine mounts the same live `work` (one
  filesystem per host, per-file sync across hosts in about a second, git's
  index and refs leased to one machine at a time); gated on the workspace
  benchmark (within 1.5x of a local disk with caches on scratch);
- **one network**: `localhost` means the Desktop; a port opened on one
  machine is reachable from every other and from the developer's computer;
- **one process view**: sessions across machines listed, attached and
  stopped as one.

Copies of `work` (fork at now) only when a task asks for isolation.

### Team pools: one compute bill, a Desktop each

Recorded with the founder, 2026-10-29 ("that would be optimal"). It falls out
of the volume-first model: when state lives only in volumes, compute is
fungible, so a trusted team shares one pool of it the way a company shares an
office building.

- **A Desktop each.** Every person keeps their own home and work volumes,
  sessions and agents; nobody reads anyone else's Desktop. Every person's
  machine is its own VM with its own volumes: the team shares hardware and
  caches, never Desktops.
- **One pool, one bill.** The team's hosts (reserved, rented or owned) form
  one pool all members' machines prefer, billed once for the pool plus any
  overflow. The pool is sized for the team's combined peak, not the sum of
  each person's peak: developers are rarely all busy at once (typically
  30–50% concurrently), so a pooled team pays roughly a third to a half of
  dedicated per-person capacity. Example: 10 developers at 16 vCPU / 64 GB
  when busy are about €1,500/month dedicated (10 × OVH RISE-L) and about
  €450–750 pooled.
- **Shared volumes.** A team setup image (one golden toolchain, a per-person
  layer on top), a content-addressed team cache (package stores, build
  caches, Docker layers: the second install is instant and stored once), and
  optional team repos and datasets.
- **Scaling.** Vertical: a member's machine grows live while busy and shrinks
  when idle, handing capacity back to the pool. Horizontal: machines spread
  over the pool's hosts and live migration rebalances them; the pool adds
  hosts under sustained combined load and releases them when it falls;
  overflow bursts into general Platinum capacity at normal rates, so nobody
  is blocked.
- **Fair share.** Per-person floor and ceiling and a priority, so one
  member's agent swarm never starves someone typing.
- **Visibility.** A team view of who uses how much, the pool's load and cost
  per person, for insight rather than chargeback.

Exists today: per-org placement pools (the `fast` pool is granted per org),
per-person home and work volumes, live disk grow, live CPU/RAM resize (built,
off), PTXP's per-org gate. To build, after Phase A's live resize and live
migration: team pools as a product (reserved or owned hosts, preference, one
bill plus overflow), fair-share scheduling, team volumes (setup image, team
cache), per-person scoped keys (today's box key covers the whole org, which a
shared pool cannot accept), and the team view. Which hardware a pool runs on
(rented per provider, or owned in colocation) is the fleet economics question,
answered separately.

### Limits

- A single VM never spans hosts. Multi-host single-system-image VMs
  (ScaleMP, TidalScale, GiantVM) pay network-latency memory access on every
  cache miss and lose to one host for dev work. One VM tops out at one host
  (today 96 threads / 384 GB, EM-I520E); beyond that is Phase B.
- Running processes are not moved between machines (checkpoint/restore is
  fragile); whole VMs move by live migration instead.

### Performance (whatever the hypervisor)

Both Cloud Hypervisor and QEMU sit on KVM, so CPU-bound work runs at the same
speed; QEMU's advantages are mature live migration, device passthrough and
virtiofs DAX. What decides how fast a dev machine feels, in order:

1. CPU single-thread speed: the fleet's EPYC 8434P (Zen 4c) is dense and
   low-clocked; a primary for heavy dev work wants high-clock hosts.
2. Disk latency for small-file work: hot paths on local NVMe (scratch),
   multiqueue virtio-blk with io_uring and iothreads.
3. Memory: hugepage-backed, preallocated RAM for the primary; virtio-mem to
   resize.
4. Dedicated pinned vCPUs for the primary (no overcommit), host CPU model
   passed through.

### Platform direction: volumes are the source of truth, compute is stateless

The founder's direction for all of Platinum, not only PTXP: every sandbox
keeps 100% of its durable state in volumes (content-addressed chunks in object
storage, versioned, forkable); hosts hold only caches and running RAM, and any
host can be lost or wiped at any time.

- **Gains.** Host loss is never data loss (bounded by the volume's save
  window); hosts are cattle (roll, drain, replace by moving VMs); live resize
  and migration move only RAM; fork, snapshot and branch are metadata; chunks
  dedupe per org; region recovery from replicated object storage; pricing is
  compute while running plus bytes stored. It removes the incident class of
  this week (state stranded on a host, data dropped at stop, disks wedged busy).
- **Costs.** (1) Durability versus write latency is explicit: async saving is
  local-disk fast with a seconds-wide window; zero loss needs a synchronous
  journal on a second host (about +0.5–1 ms per fsync in one DC), offered per
  volume. (2) Cold blocks on a new host stream over the network: prefetch,
  regional chunk cache, warm pools, local write-back NVMe. (3) RAM is the one
  thing a crashed host takes: planned moves keep it (live migration, memory
  snapshots as volume objects), crashes restart processes from volumes with
  sessions reopened. (4) The state moves into the metadata plane (Postgres
  catalog, commits, indexes) and object storage, which become the system's
  true source of truth and bottleneck (the 2026-10-28 85 GB stall was the
  chunk catalog): highly available, horizontally scaled, fast. (5) Larger
  blast radius for a metadata or storage outage: regional isolation, caches
  that serve reads while metadata is down, backpressure instead of failure.
  (6) Single-writer fencing on every volume; many-writer data only with merge
  rules. (7) "100%" means 100% of durable state: scratch (caches,
  `node_modules`, build output) stays local and declared disposable.
- **Steps.** Converge every sandbox type onto volumes (ordinary sandboxes
  still use host-local disks plus snapshots); memory snapshots as volume
  objects; a bulletproof metadata plane; durability classes per volume
  (sync, async, scratch) with the save window enforced; live migration and
  warm pools; a continuous chaos drill that kills random hosts and proves zero
  unexplained loss.

### Prior art and what is new

Each piece exists: storage/compute separation with branchable storage (Neon,
Aurora, Snowflake), VMs live-migrated on network storage (GCP Compute Engine,
vMotion, Azure, EC2 + EBS), microVM memory snapshots and clones (CodeSandbox,
Modal, Firecracker), disposable stateless compute (Lambda), cloud dev
environments (Codespaces, Gitpod/Ona, Coder, Daytona, E2B), replicated block
storage (Ceph RBD, DRBD). Multi-host single VMs exist (ScaleMP, TidalScale)
and are unused for general workloads. Nobody combines them into a developer
computer: a full Linux machine whose durable state is versioned, branchable,
content-addressed volumes, on stateless KVM compute that resizes live,
migrates and scales to zero per second, with a local DX and agents as
first-class forks of the whole computer. The framing: **Neon, for whole
computers.** Not a new compute primitive; a new combination, and the hard
parts are the storage and metadata plane and live resize/migration.

### Future ideas (not planned; recorded so they are not lost)

Ideas from the 2026-10-28 discussion with the founder. None is committed;
each needs its own design when its time comes.

- **Compute as a function on the Desktop.** `ptxp run [--cpu N] <cmd>` and an
  agent API ("run the test suite", "give this agent its own machine"): a
  scheduler packs tasks onto warm capacity, learns each task's size from
  history, scales to zero, stays within a budget. The user asks for work, not
  machines.
- **Workers from the Desktop as it is now.** Throwaway VMs boot from the setup
  image warm (about a second), mount home, get `work` forked at now (metadata
  only), run one task, and return results as data: code as a branch or patch,
  test and build output as artifacts, new cache entries into the shared
  cache. Never by syncing a live disk back.
- **Fan-out inside tools.** Test sharding and remote build execution as opt-in
  acceleration on workers, for jobs a single machine cannot finish fast.
- **A shared content-addressed cache volume** (package stores, build caches)
  so a cold worker is as fast as a warm one.
- **Defragmentation.** Live-migrate small neighbours off a host so a machine
  can grow in place; rebalance hosts continuously.
- **Durability tiers per volume.** A synchronous "zero loss" tier (journal on a
  second host before an fsync returns) beside the async default.
- **A premium workstation tier.** High-clock hosts (EPYC 9004F / 4004 class),
  dedicated pinned vCPUs, hugepage RAM, and possibly QEMU for mature live
  migration, NVMe/NIC/GPU passthrough and virtiofs DAX.
- **Two-way local sync of `work`.** A low-latency, conflict-safe mirror of the
  code on the developer's own disk, so local editors and tools work on it
  directly (excluding `node_modules`, caches, build output).
- **Many machines on one Desktop** (Phase B) once the shared filesystem passes
  its benchmark: sessions placed anywhere, one `localhost`, one process view.

### Pricing intent

The founder wants PTXP compute priced at a 60% margin over Platinum's real
compute cost, which would be cheaper than today's list price. Open until the
real host cost and fleet utilization are measured; see `ptxp/CONTEXT.md`.

## Open questions (answers change details, not the decision)

1. **Is a `node_modules` link transparent to every tool in the author's
   repos?** Next.js, turbo, vitest and Playwright resolve real paths. P0
   checks this with `devflow-kortix.sh` on a box with links. The fallback for
   a repo that breaks is pnpm's per-project `virtual-store-dir` on scratch.
2. **What to charge for scratch.** The founder sets the price; 36 µ$/GB-h
   is the proposal.
3. **Should the 32c/64g per-box cap be a tier change, or limited to
   root-volume boxes?**

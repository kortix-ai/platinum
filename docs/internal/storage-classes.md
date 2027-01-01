# Storage classes: where every byte lives on a PTXP machine

Status: proposed 2026-11-04, for the founder's approval before it reaches
boxes that are already running (main2 among them). New boxes get it from
their image. Owner: Marko. Read this together with
[`north-star.md`](north-star.md) (storage is the product, compute is
disposable, always safe), [`ptxp-v2.md`](ptxp-v2.md) §2 (durability classes)
and [`vol-rpo.md`](vol-rpo.md) (M0, the 60 s RPO).

The founder's words, when asked whether the pnpm store should go to the
unsaved scratch disk: "not sure / in any case we need generalized rules for
all of these things. it's a bit tricky i guess". This page is those rules.
They hold for every user, repository, package manager and coding agent, and
nobody has to think about them.

## One page

**The problem.** On 2026-11-04, main2 froze three times. Each freeze came from
a burst of small-file writes: pnpm installs, a suna worktree start writing
1.9 GB of build output and caches, and cargo builds. At the time:

- `/work` (saved and versioned) was 92% full;
- the 100 GB scratch disk was empty;
- the pnpm store was at `/work/.cache/pnpm-store`;
- every worktree's `node_modules` was on `/work`.

Every rebuildable byte on a saved disk costs commit bandwidth, RPO and disk
space, and it makes a freeze likelier.

**The rule.** A byte goes on a saved disk only if nothing can rebuild it.

| What | Where | After `ptxp restart` | After a move to another host or host loss |
|---|---|---|---|
| Repos, worktrees, uncommitted work, `.env*`, `/work/.pt` | **work** volume, saved and versioned, RPO 60 s | kept | kept (at most 60 s lost) |
| Logins, agent sessions, settings, history, secrets | **home** volume, saved and versioned, RPO 60 s | kept | kept (at most 60 s lost) |
| OS, tools, toolchains, `/opt/pt`, dev databases, Docker | **machine** volume, saved and versioned, RPO 60 s | kept | kept (at most 60 s lost) |
| `node_modules`, `.next`, `.turbo`, `target`, `.venv`; the pnpm, bun and uv stores | **scratch** disk, deps filesystem at `/scratch/deps`, never saved | **kept**: mounted again at boot, works with no step | empty; reinstalled in the background, one worktree at a time, from the lockfile |
| npm, pip, go, cargo-registry, turbo and mise caches; `TMPDIR`; `__pycache__` | **scratch** disk at `/scratch/cache` and `/scratch/tmp`, never saved | kept | empty; refilled on use |
| Sockets, pid files, the control path | tmpfs (`/run`, `/run/pt`) | gone (by design) | gone |

**What moves on a running box, by itself:**

1. Every `node_modules`, `.next`, `.turbo`, `target` and `.venv` that git
   ignores and holds no tracked file of. Each is copied to the deps
   filesystem, checked that nothing wrote to it meanwhile, and swapped for a
   bind mount. The swap never happens while an install or build is running.
2. `/work/.cache` (on main2: the pnpm store and the npm, bun, go and turbo
   caches) moves to `/scratch/cache`, then the old copy is deleted.
3. cargo's registry moves to `/scratch/cache/cargo`.

Nothing else moves. Repos, uncommitted files, `.env*`, databases, Docker,
logins and agent sessions stay where they are. The rule that protects them:
**a folder moves only if it has a known build-output name, sits next to the
file that makes it, is ignored by git, and has no file git tracks.** One
command keeps any path on the saved disk: `ptxp work keep <path>`.

**What the user sees after `ptxp restart`:** nothing. The scratch disk stays
on its host, every placed folder is mounted again before any window, agent or
dockerd starts, and the worktrees work. Only after a move to another host is
the scratch disk empty. Then each worktree used in the last 7 days gets its
`pnpm install` (or bun, yarn or npm) back in the background, from its
lockfile. Build output comes back at the next build.

**Measured** on throwaway prod boxes with 16 vCPU and 64 GB, running suna, 3 worktrees, agents and cargo ([details](#before-vs-after-measured)):

| | Before | After |
|---|---|---|
| Bytes written to the saved disks | 46.4 GB | **4.4 GB** |
| Work disk's worst unsaved age | 146 s (RPO breached) | 60 s |
| Box responsiveness: exec p99 / worst | 318 ms / 9.0 s | 257 ms / 0.75 s |
| `pnpm install` / each new worktree | 290 s / about 180 s | 53 s / about 35 s |
| Time to working after `ptxp restart` | 97 s | 78 s, no reinstall |

Why bind mounts and a reflink filesystem: [Turbopack rejects a symlinked
`node_modules`](#why-bind-mounts-not-links-measured), and [hard links cannot
cross mounts, but clones can](#why-a-reflink-deps-filesystem-measured).

**Asks for the founder:**

1. Approve these rules for existing boxes, main2 included. It is one constant
   in `ptxp/crates/ptxp/src/placement.rs` (`EXISTING_BOXES`). Until then only
   new boxes, and boxes whose `/work/.pt/storage-rules` says `on`, run it.
2. No third "saved cache volume" tier for now (see
   [the third tier](#a-third-tier-a-saved-low-priority-cache-volume)).

## The classes

Each class is placed according to what a byte is worth: whether anything can
rebuild it, and what it costs to lose it.

### 1. Source and user state

Covers:

- repositories, every worktree (agent worktrees included), and uncommitted
  and untracked files;
- `.env*` files;
- `/work/.pt` (leases, session records, the placement records);
- `/work/.recovered` (the git safety net);
- `/work/.kortix` (the suna tooling's registry);
- home: logins, agent sessions and memory, shell history, settings;
- secrets: see [class 4](#4-secrets).

| Property | Value |
|---|---|
| Placement | **work** volume at `/work` (one writer, block ext4); **home** volume at `/home/dev` |
| Durability, RPO | versioned, saved to object storage; RPO ≤ 60 s under any write rate (M0) |
| Restart | kept |
| Fork | copy-on-write copy as it is now (work); the same home |
| Move, host loss | kept; at most 60 s of writes lost |
| Rehydration | none needed |
| Cost | stored bytes at the disk rate (72 µ$/GB-h), every commit's upload, and every write counted against the RPO |

### 2. Machine

Covers the OS, apt packages, `/opt/pt` (node, bun, go, rust toolchains,
global npm and cargo binaries, Playwright browsers), `/etc`, dev databases
(`/work/.data` for pt-postgres) and Docker (`/var/lib/docker`: images,
containers and their volumes).

| Property | Value |
|---|---|
| Placement | **machine** (root) volume; pt-postgres data on the work volume |
| Durability, RPO | versioned; RPO ≤ 60 s (M0) |
| Restart, move | kept |
| Fork | copy-on-write copy |
| Cost | as class 1 |

Databases and Docker stay here, as decided on 2026-10-28 (ptxp/CONTEXT.md):

- a local database is user state;
- Docker cannot split image layers (rebuildable) from volumes (user data)
  under one `data-root`.

A later step can move `image/`, `overlay2/` and `buildkit/` to scratch while
`volumes/` stays saved; see [follow-ups](#follow-ups).

### 3. Rebuildable derived data

Covers dependencies (`node_modules`, `.venv`), build output (`.next`,
`.turbo`, `target`), package stores (pnpm, bun, uv), package and toolchain
caches (npm, pip, go build and modules, cargo registry, turbo, mise), and
`__pycache__` (through `PYTHONPYCACHEPREFIX`).

| Property | Value |
|---|---|
| Placement | **scratch** disk, a sparse file on the host's data disk attached as virtio-blk. Linked data (dependencies, build output and the stores they link from) is on its **deps filesystem**, `/scratch/deps`: XFS with reflink in a sparse file on the scratch disk. Plain caches are in `/scratch/cache`. |
| Durability, RPO | **never** saved, versioned or replicated; no RPO; excluded from every commit |
| Restart (same host) | **kept**. The file stays on the host, and every placed folder is mounted again at boot (ensure, below). |
| Fork | same host: a reflink copy of the whole scratch file (`scratch_from`); other host: empty |
| Move, host loss, 7 days stopped, eviction under disk pressure | empty; rehydrated |
| Rehydration | Dependencies: in the background, one install at a time, for every `node_modules` that was installed before and whose worktree was used in the last 7 days, from its lockfile (`pnpm install --frozen-lockfile --prefer-offline`; bun, yarn and npm likewise). Build output: lazily, at the next build. Caches: on use. |
| Cost | billed by the bytes it holds, at the non-replicated rate; no commit bandwidth; no RPO cost |

### 4. Secrets

Covers API keys and logins (`~/.config`, `~/.claude`, `~/.codex`, gh, aws),
`.env*` files in repos, dotenvx keys and the box's egress CA.

| Property | Value |
|---|---|
| Placement | home volume (logins), work volume (repos' `.env*`) |
| Durability | as class 1. **Never on scratch**: a scratch disk outlives its box for 7 days on a host, it is copied to forks on that host, and it is not covered by the RPO. |
| Rule enforcing it | placement moves only build-output names. `.env*` is ignored by git, but its name is on no list, so it never moves. |

### 5. Ephemeral

Covers `/tmp` files, sockets, pid files, locks and the control path's files.

| Property | Value |
|---|---|
| Placement | `TMPDIR=/scratch/tmp` for the user's tools. `/run` and `/run/pt` are tmpfs: the control path never waits on a disk (#2713). `/tmp` itself stays the loop file the host set up (`pt-tmp-migrate.sh`, host-agent's to change). |
| Restart | gone |
| Cost | none worth stating |

## How paths are classified, automatically

The rules are one script, `ptxp/crates/ptxp/src/placement.sh`, run as root by
`ptxp agent` and the git wrapper (`placement.rs`). Nobody runs a command.

**1. Known tool conventions.** A folder is a candidate only if it has one of
these names and sits next to the file that makes it:

| Folder | Next to |
|---|---|
| `node_modules` | a lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`, `bun.lockb`), or a `package.json` at the repository root |
| `.next` | `next.config.*` |
| `.turbo` | `turbo.json` |
| `target` | the top `Cargo.toml` (the workspace root, not each member) |
| `.venv` | `uv.lock`, or an existing `.venv` next to a `pyproject.toml` |

Tools with a cache variable are routed by environment, not by moving folders
(`ptxp/crates/ptxp/src/work.rs` `env_block`):

| Tool | Variable |
|---|---|
| general | `XDG_CACHE_HOME=/scratch/cache` |
| npm | `npm_config_cache` |
| pnpm | `PNPM_STORE_DIR=/scratch/deps/store` |
| bun | `BUN_INSTALL_CACHE_DIR=/scratch/deps/bun` |
| uv | `UV_CACHE_DIR=/scratch/deps/uv`, `UV_LINK_MODE=clone` |
| pip | `PIP_CACHE_DIR` |
| go | `GOCACHE`, `GOMODCACHE` |
| turbo | `TURBO_CACHE_DIR` |
| mise | `MISE_CACHE_DIR` |
| python | `PYTHONPYCACHEPREFIX=/scratch/cache/pycache` |
| everything | `TMPDIR=/scratch/tmp` |

cargo's registry and git checkouts sit in `CARGO_HOME` next to its binaries.
They are linked to `/scratch/cache/cargo`; cargo follows a link there.

The host's generic routing for non-PTXP sandboxes (#2713, `guestScratchCaches`)
uses the same `/scratch/cache/<tool>` paths and stays off PTXP boxes (#2731),
so each box has one router.

**2. Per-repo detection from git.** A candidate is placed only if both hold:

- `git check-ignore` says the repository ignores it;
- `git ls-files` lists none of its files.

Everything git tracks, or does not ignore, is the user's. A vendored,
committed `node_modules` stays (covered by a test). So does a `dist/` someone
commits: `dist`, `build` and `out` are not on the list at all, because too
many repositories commit them.

**3. Overrides, for users and agents.** `/work/.pt/storage-rules` lives on the
saved work volume, one rule per line:

| Rule | Command | Effect |
|---|---|---|
| `keep <path>` | `ptxp work keep <path>` | stays on (or comes back to) the saved disk, and the cleanup never touches it |
| `scratch <path>` | `ptxp work scratch <path>` | one more ignored, untracked folder on scratch |
| `off` | — | placement off for this box |
| `on` | — | placement on for a box set up before the image had it |

`ptxp work placement` shows what is where, and `--plan` shows what the next
scan would do.

**When it runs:**

- **At box start (ensure):** inside `ensure_box_services`, which both `ptxp
  agent` and every window's `ptxp hold` call first, before dockerd starts and
  before the session restore. It mounts the deps filesystem and every
  recorded placement (`/work/.pt/placed`, saved with `/work`). This takes
  seconds.
- **After `git worktree add` and `git clone`:** the git wrapper calls `ptxp
  git-placed`, so the new checkout's folders are mounted before its first
  install writes anything.
- **Every 60 s while there is work, else every 10 min (scan):** finds new candidates, moves existing ones (at most 2
  per scan; 4 from 85% `/work`, 8 from 95%), frees the placements of worktrees that are gone, and reinstalls
  one dependency tree when it is due.

## One scan at a time (2026-12-03)

On 2026-12-03 main2's `/work` held ~4.7M files and was 99% full. Placement's
scan, the cleanup, other sessions' `find` and `du` and a tmp cleaner walked it
at the same time and starved each other in D state (io pressure "full"
60–67%, load 70–86). Placement's first scan after `on` took ~17 minutes and
moved one folder. So ([`workscan.rs`](../../ptxp/crates/ptxp/src/workscan.rs)):

- **One lock.** Placement's scan and the cleanup pass hold
  `/run/pt/work.lock`; one waits for the other. `ptxp work placement --plan`,
  `ptxp work keep|scratch` and `ptxp work clean` wait for it and say so. Only
  the box-start mounts (seconds) and the git wrapper's placement of one new
  checkout skip it.
- **No walk of `/work`.** Repositories are found by reading the folders
  *outside* every checkout (a checkout is never entered, nor a mount), and
  each repository's worktrees from git's own registry
  (`<common>/worktrees/*/gitdir`): no git process, no source tree. A
  worktree's candidates come from git's index (`git ls-files` of the maker
  files, [`rebuildable.sh`](../../ptxp/crates/ptxp/src/rebuildable.sh)), not
  from `find`. A maker file git does not track yet counts once committed.
- **Settled worktrees are skipped.** A worktree whose decisions were all final
  last scan (every candidate placed or kept) is not looked at again while its
  index and the rules are the same files: an idle box's scan stats a few
  hundred files.
- **Deletions are paced** ([`pace.sh`](../../ptxp/crates/ptxp/src/pace.sh)):
  batches of 500, each after io "full" pressure (avg10) is under 70% of the
  guard's ceiling (pt-guard `PSI_CEIL`, 50%), waiting at most 60 s a batch, so
  a pass is never starved either. `ionice` cannot do this: the guests' virtio
  disks use the `none` scheduler, which ignores IO priorities; the scans run
  at best-effort's lowest level, never the idle class.

## Housekeeping

Placement moves rebuildable data off `/work`; the cleanup
([`cleanup.rs`](../../ptxp/crates/ptxp/src/cleanup.rs), docs/internal/ptxp.md
"Box cleanup") removes what nobody needs any more, by the same rules, for
every box. On main2 (2026-12-03) dozens of agents' worktrees, each with its
own `node_modules`, `.next`, `.turbo` or `target`, had filled `/work`.

| Fill of `/work` | Finished worktrees (clean, HEAD on a remote, no process) | Build output of worktrees kept for their work | Caches (`/work/.cache`, `/scratch/cache`, each tool's) |
|---|---|---|---|
| under 85% (daily) | untouched 7 days | idle 3 days, no process | — |
| from 85% (at once, then every 30 min) | untouched 1 day | idle 1 day | least recently used first, down to 75% |
| from 95% (every 5 min) | untouched 1 day | idle 1 day, or no process in it for an hour; main checkouts too | the same |

Never touched: anything uncommitted, untracked or unpushed; a worktree with a
process in it (cwd, open file, command line, container mount); a locked
worktree; any path under a `keep` rule (`ptxp work keep <path>`); folders
already on the scratch disk. A worktree goes with `git worktree remove`
(never `--force`) and its branch stays; every removal is a line in
`/work/.pt/clean.log` with its branch and commit. `ptxp work clean --plan`
shows the next pass.

**Placement on for existing boxes (`EXISTING_BOXES`): not yet (2026-12-03).**
main2 opted in (`on`) at 19:32. What its log and state showed, read-only:

- The first scan took ~17 min (5 of them `apt-get install xfsprogs`: main2's
  image predates it) and moved one folder; 40 scans in the next 90 min moved
  a few folders each, with 12–43 waiting behind the box-wide "a build is
  running" check. No move failed and no deps filesystem was remade.
- Its status was invisible: `/run/pt/placement.txt` could not be written
  (fixed: #3974).
- **Moving a pnpm `node_modules` by copying multiplies it.** On `/work` the
  worktrees' `node_modules` shared their files with pnpm's store through hard
  links; `cp -a` to the deps filesystem made each a full copy (5.5–5.9 GB per
  suna worktree, `.next` 6–7 GB). In ~45 min the deps filesystem went from 24
  to 80 GB of 89 (91%) while `/work` fell only from 52% to 48%. Placement
  stops moving when the deps filesystem has no room, but builds writing into
  placed folders would then fail with no space.

Before `EXISTING_BOXES` is turned on: (1) a pnpm `node_modules` (one with a
`.modules.yaml`) moves by a reinstall from the store on the deps filesystem
(clones) instead of a copy, and only with no process in its worktree; (2)
idle worktrees' placed build output on the scratch disk is trimmed when the
deps filesystem fills, by the rules of the Housekeeping table; (3) #3974 and
#3978 have run on main2 for a day. (1) and (2) are #3992, proven on a
throwaway box; (3) waits for the release. New boxes are not affected: they place
`node_modules` before the first install, so nothing is ever copied.

## Why bind mounts, not links (measured)

A link `node_modules → /scratch/...` is the obvious design (and what `ptxp
work localize` did). On a 16 vCPU / 64 GB prod box with suna at `183aea57de`:

| `node_modules` as | `pnpm install` (warm store) | Tools |
|---|---|---|
| a symlink to scratch | 6 s, hard-linked | **broken.** Turbopack: `Could not find the Next.js package (next/package.json) … node_modules/next was removed, renamed, or has a broken symlink`. The suna docs step (Astro/Vite via blume): `No cached compile metadata found for "/scratch/nm/…"`, 24 errors. Both resolve real paths and refuse ones that leave the project. |
| a bind mount (scratch ext4) | 42 s, **copied** (nlink 1), 6.5 GB written | work: the same output as a real folder on `/work` (the control) |
| a bind mount (deps fs, XFS reflink) | **12 s** (43 s with a cold store), **cloned** | work |

A bind mount is invisible to tools: the real path stays
`/work/<repo>/node_modules/...`.

## Why a reflink deps filesystem (measured)

Linux refuses a hard link across two mounts, even of one filesystem
(`EXDEV`). The store at `/scratch/...` and a bind-mounted `node_modules` are
two mounts, so pnpm falls back to copying: 6 GB and 42 s per worktree for
suna. A reflink clone has been allowed across mounts of the same filesystem
since Linux 5.18, and the guest runs 6.8.

The deps filesystem is therefore XFS with reflink (`mkfs.xfs -m reflink=1`)
in a sparse file on the scratch disk:

- loop device with direct I/O, so pages are not cached twice;
- mounted with `discard`, so a deleted file gives its space back to the
  sparse file.

pnpm then reports `Packages are cloned from the content-addressable store`.
Measured:

- a second worktree of suna took 12 s;
- it added 210 MB to the deps filesystem, not 6 GB.

**Without `mkfs.xfs` or the `xfs` module, the deps filesystem degrades
safely.** It becomes a plain folder on the scratch disk. That is slower
(copies), but still never on a saved disk.

Why not format the scratch disk itself as XFS? Its format belongs to the host
agent (`scratch-mount.sh`), and existing scratch disks hold data. The file
inside the scratch disk works on every box today with no restart. It can
become the scratch disk's own filesystem in a later host change.

## The hard cases

**Hard links across filesystems** (pnpm store vs worktrees). This is solved
by putting the store on the deps filesystem together with every placed
folder, and cloning instead of hard-linking (above). Older shells name
`/work/.cache/pnpm-store` or `/scratch/pnpm-store`. Those paths now resolve
to the same store through links.

**Worktrees.** Worktrees are found through git (every `.git` dir or file
under `/work`), wherever an agent made them. Each worktree gets its own
placements, and the store is shared by cloning. Removal:

- `git worktree remove` (through the git safety net's guard) unmounts the
  worktree's placements first, so git can delete the worktree;
- the next scan frees their space;
- a worktree deleted with `rm -rf` fails only at its mount points (`EBUSY`),
  and the next scan detaches and frees them.

**Forks.** A fork copies work and machine as they are now. Its scratch is a
reflink copy on the same host, or empty elsewhere. The copied
`/work/.pt/placed` mounts every placement on the fork's own scratch disk:

- same host: everything is there;
- elsewhere: it is rehydrated like a move.

A fork never shares a placed folder with its source.

**A box that restarts mid-install.** The deps filesystem replays its log on
mount. A deps filesystem that does not mount at all is made again, because it
holds nothing that is anyone's only copy. A `node_modules` whose install
stopped has no finished-install marker newer than its lockfile
(`.modules.yaml`, `.package-lock.json`, `.yarn-integrity`), so it is
reinstalled in the background. A user's install that is running is never
raced: no move and no reinstall happens while any install or build runs.

**A tool that writes before the mounts are back.** Mounts come back before any
window, agent or dockerd starts. If something still wrote into an empty mount
point on `/work`, the next scan sees it is not empty and moves it like any
other folder. A placement is never mounted over files.

**Huge caches.** The scratch disk is billed by what it holds and is never
uploaded. The box's cleanup prunes it like any cache. A second store from an
older layout is deleted when nothing was installed from it.

**Caches shared across the machines of one computer.** These are not shared
today. Each machine has its own scratch, and a same-host fork gets a reflink
copy. See [follow-ups](#follow-ups) for a region-wide read-only package cache.

**Correctness: never a byte of user state on scratch by mistake.** A folder
moves only when all of these hold:

- it has a build-output name;
- it is next to its maker file;
- it is ignored by git;
- it holds no tracked file;
- no `keep` rule covers it.

The move is a copy, a check, then a swap. It is refused while a build or
install runs, or when anything was written in the last 2 minutes. If
something writes during the copy, the move is abandoned. The old folder is
deleted only after the mount is in place. Secrets, `.env*`, databases, Docker
and anything else not on the list never move. The plan mode (`ptxp work
placement --plan`) shows every decision before it is made. The test
`the_plan_places_only_ignored_untracked_rebuildable_folders` keeps these rules
true in CI.

## A third tier: a saved, low-priority cache volume

The question: should there be a third tier, a cache volume that is committed
lazily, kept across hosts, excluded from the RPO and from fork copies, and
deduplicated by CAS? Would it be better than scratch for dependencies?

**Recommendation: not now.**

- **It buys back one install after a move.** That is 43 s for suna with a
  cold store, and about 12 s for each further worktree, only on a move to
  another host or after an eviction. A restart on the same host, the common
  case, already keeps scratch.
- **It moves the churn instead of removing it.** The 5–10 GB of store and
  dependencies per box would still be uploaded, lazily. A move then
  downloads them again, which is no faster than a `pnpm install` from the
  registry at data-center speed.
- **It is a new volume class.** vold policy, API, billing, fork exclusion and
  eviction would all need work: weeks of platform work, for the rare case.

The better next step for the rare case is a **region-wide, read-only,
content-addressed package cache**, shared by every box (a follow-up below).
It makes a move's reinstall local-network fast for everyone and stores each
package once, not once per box.

## Before vs after (measured)

Throwaway 16 vCPU / 64 GB boxes in the Kortix prod org, layout v2: a work
volume, a home volume and a 100 GB scratch disk. The workload:

- suna cloned into `/work`;
- 3 worktrees made with suna's own tooling (`pnpm worktree create`);
- `next dev` (Turbopack) in each;
- 4 agents churning: edits, `git status`, session logs to the home;
- a cargo build;
- then `ptxp restart`.

`verify/experience/storage/run.py` runs it.

Measured 2026-11-04/05 on prod. Both runs use one machine shape, layout and
workload, so one row compares like with like.

| | Before (as released) | After (these rules) |
|---|---|---|
| **Bytes written to saved disks** (work + machine + home) | **46.4 GB** (work 45.1, machine 1.25, home 0.03) | **4.4 GB** (work 4.30, machine 0.01, home 0.05) |
| Bytes written to scratch (never saved) | 10.4 GB | 25.9 GB |
| `/work` used at the end | 38 GB (39%) | 3.9 GB (4%) |
| **Commit lag**: work disk's max unsaved age (target 60 s) | **146 s** (RPO breached) | **60 s** |
| Work disk's max unsaved bytes | 10.7 GB | 1.1 GB |
| Work disk under backpressure | 224 of ~280 samples | 13 of ~123 samples |
| Guest I/O pressure (`full`, avg60) at its peak | 75% | 28% |
| **Box responsiveness**: exec `true` p50 / p99 / max | 101 / **318** / 8,994 ms | 126 / **257** / 754 ms |
| suna `pnpm install` (main checkout) | 290 s | 53 s |
| Each `pnpm worktree create` | about 180 s | about 35 s |
| The whole workload | 1,396 s | 611 s |
| `ptxp restart` | 23.6 s | 27.3 s |
| **Time to working after `ptxp restart`** (restart → every worktree resolves `next` and serves, cargo no-op) | 97 s | 78 s, with all 30 placements mounted again and nothing reinstalled |

The founder's freeze showed up in the before run: the work disk sat in
backpressure for most of the run, its unsaved age reached 146 s, and the
guest's I/O was fully stalled 75% of the time. The after run kept all of
that off the saved disk.

Notes:

- A first after run (same build) recorded exec timeouts for about 11 minutes
  after its workload ended, and its boot took 48 s, not 13 s. That run
  recorded no trace, so the cause is not known. The rerun recorded every exec
  (615 over 618 s): none failed, and the worst took 754 ms. The table shows
  the rerun.
- `next dev` answers 500 on both: suna's web needs its Supabase stack, which
  the workload does not start. Turbopack compiles and serves, and the answer
  is the same before and after. A symlinked `node_modules` fails earlier
  (see above).
- `ptxp restart` keeps the scratch disk on its host, so nothing was
  reinstalled. A move to another host empties it, and the reinstall measured
  on its own is 43 s for suna with a cold store and about 12 s per further
  worktree.

**Live migration of a running box** (the path main2 takes), on a third box
with suna and a worktree installed the old way:

- the agent moved `.next` (2.3 GB) in 4 s and `node_modules` (6.1 GB) in
  43 s;
- `/work` went from 7.4 GB to 1.4 GB used;
- git status stayed clean, and `next` still resolved through
  `/work/...`;
- `ptxp restart` of that box: running again in 36 s, all 15 placements
  mounted 4 s after the box was prepared, and `pnpm install --offline` was a
  no-op;
- `git worktree remove` on a worktree with 7 placements succeeded;
- `rm -rf` of one reported `EBUSY` on its mount points, and the next scan
  freed them.

## Follow-ups

1. **Docker layers on scratch.** Move `image/`, `overlay2/`, `containers/` and
   `buildkit/` to scratch; keep `volumes/` (databases) saved. This needs
   dockerd stopped, so it happens at the next start.
2. **The deps filesystem as the scratch disk's own filesystem.** XFS reflink
   at `mkfs` time, done by the host agent (`scratch-mount.sh`), for new
   scratch disks.
3. **A region-wide read-only package cache (CAS).** It makes a move's
   reinstall fast and stores each package once.
4. **Scratch grows by usage.** It is fixed at 100 GB today, and grows only
   when a boot asks for more.
5. **Existing boxes get the new git wrapper** (the after-clone placement) at
   their next box setup. Until then the 60 s scan places new checkouts.

# The bounded RPO (M0)

**RPO** (recovery point objective): the most recent work a failure can lose,
measured in time. This document states what Platinum guarantees per
durability class, how the host enforces it without freezing the guest, how
to see it, and what it does not cover.

Research and measurements behind it:
[`research/stateful-scalable-compute.md`](../../research/stateful-scalable-compute.md)
§4.3, §5.3 and §7.6.

## The guarantee

| Class | Where | Bound on acknowledged writes lost to a host loss | Enforced by |
|---|---|---|---|
| **work** | `/work`, an exclusive single-writer volume | **≤ 60 s** (`vol.rpo_target_s`) | cut deadline, proportional backpressure, alerts |
| **machine** | `/`, the root volume | **≤ 60 s** | the same |
| **home** | `/home/dev`, a shared volume (many writers, per-file merges) | **≤ 60 s** of this machine's own writes | the same; a merged change reaches the other machines 1–3 s after its commit lands |
| **scratch** | `/scratch`, `/tmp` | never saved: all of it | nothing (by design) |

The bound holds **under any write rate**, as long as object storage and the
control plane accept commits. It is a property of the class, not of the host.

**Exactly what it means.** With `T` = `vol.rpo_target_s` (60 s):

1. A write the guest made at time `t` is in a landed commit by `t + T`, or
   the mount is past its bound and that is visible and alerted (below).
2. A host loss, a vold crash or a Cloud Hypervisor kill at any moment loses
   at most the writes of the last `T` seconds.
3. What is restored is a **crash-consistent** image: what a power loss at
   the cut would leave. ext4's journal makes it a clean filesystem, and an
   application that fsyncs (git, SQLite, Postgres) finds everything it
   fsynced before the cut. A file written without fsync may be short, as
   after a power loss.
4. The guest is **never frozen** for a cadence save of a guest that writes
   hard or does not answer, and **never fails a write** to keep the bound.
   At worst its disk gets slower.

**What it does not cover.**

- **Saves slower than the usable floor.** Backpressure never holds a guest
  under its usable floor, `max(64 MiB/s, guest disk rate / 4)`. When the
  saves drain slower than that (the commit path is down, or the saves are
  index-bound as on main2's 4.7M-file `/work`), no bound holds without
  starving the box, so the bound gives way instead: unsaved data grows by at
  most the floor less the drain each second, `vold.rpo_breach` fires at `T`,
  and `vol_rpo_breach_sustained` pages at `5 T`.
- **A cold host with a slow store.** Backpressure judges the dirty bytes by
  the drain rate the host has measured. Before any commit of at least 64 MiB
  has landed on the host, it assumes 128 MiB/s. A store slower than that can
  overshoot the bound once, until the first large commit lands (simulated in
  `TestRpoClosedLoopKeepsTheBound`).
- **fsync is not host-loss durable.** An acknowledged fsync is at most `T`
  old when lost, not zero. See [fsync that survives host loss](#fsync-that-survives-host-loss).
- **Explicit saves** (the API's commit, `ptxp save`, a stop's final commit)
  still freeze for an application-consistent image. They are not on the
  cadence path.

## How the host enforces it

All of it is in `hosts/host-agent/internal/vold`. The policy field is
`Policy.RpoTargetS` (`types.go`).

### 1. The cut never waits on the guest past the deadline (`commit.go`)

A cadence commit takes a point-in-time **epoch**, a copy-on-write switch of
the block overlay in milliseconds, and uploads it. Before M0 it first asked
the guest to `syncfs` and then to `FIFREEZE`. A guest that would not freeze
kept the mount from saving for up to 5 minutes (`CrashFallbackAfter`), and a
freeze under a hard writer held every writer for its whole write-back (the
2026-11-04 freeze storm). The control-channel wedge of 2026-11-02 stopped
saving for 20 minutes.

With a target, a cadence commit:

- **Past the cut deadline** (`rpoCutAfter` = `T/4` = 15 s since the oldest
  unsaved write) asks the guest for **nothing**. It takes the crash-consistent
  epoch from the host side (the #2494 path): the device as it stands. The
  epoch's journal replay is kept off the running guest's device
  (`shieldReplay`).
- **Unless that mount's replays are expensive** (`fixedcost.go`): when its
  crash-consistent saves have cost at least 4 s of journal replay (an EWMA),
  a cadence commit past the deadline first gives the guest's sync a quarter
  of that, 1 to 5 s. A sync that answers in time is followed by the usual
  short freeze and a consistent cut with no replay; one that does not (or a
  guest without the sync op) is cut at once. Without this a slow replay fed
  itself: prod 2026-12-03, main2's root disk, each replay ~48 s, so every
  next commit began ~50 s unsaved, past the deadline, and was cut and
  replayed again for 22 minutes, while the guest froze in 33-110 ms once it was
  finally asked.
- **Inside the deadline** asks the guest to sync, with only what is left of
  the deadline to answer. If the sync times out, the guest is writing hard
  and is cut at once. A sync that is fast but leaves dirt still gets the
  short freeze, which is cheap because the guest just proved it is.
- **A failed freeze** past the deadline is cut at once. Before the deadline
  it fails and retries, as before.
- **A host-wide stall** (4 or more mounts failing their freezes together)
  waits at most until the mount's oldest write is `T/2` old, not 10 minutes.

The crash cut needs the journal replayer (`pt-volfs`). A host without it
keeps the older path. A node replica keeps its own host-kernel freeze.

### 2. Backpressure in proportion, not a cliff (`backpressure.go`)

Every 100 ms (`rpoCheckEvery`) the mount projects its unsaved age:

```text
projected = age of the oldest unsaved write + dirty bytes / drain rate
```

`drain` is an EWMA of how fast this mount's commits move dirty bytes off the
host (`noteDrain`, commits of at least 64 MiB), over the upload only: a
chunked commit builds its file index before it uploads, a cost per commit
that slowing the writer cannot shorten, so it is left out (`uploadTime`).
Before the mount has one, the host's own estimate is used, and before that,
128 MiB/s. From `projected = T/2`
a token bucket limits the device's writes and discards. Its rate falls
geometrically:

| projected | rate allowed |
|---|---|
| ≤ `T/2` | unlimited |
| `T/2` | `min(1 GiB/s, 8 × drain)` |
| `T` | `max(drain / 4, usable)` |
| `2 T` and past | `max(drain / 16, usable)` |

`usable` is `max(64 MiB/s, guest disk rate / 4)` (`bpUsable`). The invariant:
**backpressure never holds a guest's writes under `usable`**, so it alone can
never push the guest's io "full" pressure past what a disk of that rate would.
The guest's own ceiling is pt-guard's. Before this, the floor was 4 MiB/s and
the drain counted the index: on 2026-11-05 main2's `/work` saves spent ~35 s
in the index, the drain read 14 MB/s, writes were held to 13 MB/s against a
steady dev load of tens of MB/s, and the guest sat at io PSI full 64% with
its execs timing out.

The age the brake judges leaves out the journal replay the oldest unsaved
write has waited through (crash-consistent saves; `fixedStages`), as the
drain leaves a chunked index out: no brake can shorten a replay, and braking
for it starved main2 on 2026-12-03 (writes held to ~137 MB/s at 7 MB dirty,
because the age was a replay). The breach alert still goes by the whole age,
and the at-risk warning adds the replay the next save is expected to cost
when the last one was crash-consistent, and says so.

A writer faster than the uploads settles where the allowed rate meets the
drain, inside the bound. One request is never held longer than 2 s, the guest
never sees an error, and a commit's own freeze write-back is never slowed.
Older policies without a target keep the older cliff (`BackpressureS`,
`BackpressureBytes`, about 20 MB/s).

Simulated closed loop (`TestRpoClosedLoopKeepsTheBound`): a 2 GB/s writer
with a commit every 10 s, over 10 minutes.

| Store (drain) | Estimate | Max unsaved age | The writer gets |
|---|---|---|---|
| 100 MB/s, no backpressure | – | 590 s (unbounded) | 2000 MB/s |
| 30 MB/s | measured | past `T` (alerted): a bounded breach | ≥ 64 MiB/s, the floor |
| 14 MB/s (index-bound) | measured | past `T` (alerted): a bounded breach | ≥ 64 MiB/s, the floor |
| 100 MB/s | measured | ~81 s once (the floor is ⅔ of the drain), then inside `T` | ≥ 64 MiB/s |
| 1 GB/s | measured | 34.8 s | 1005 MB/s |
| 200 MB/s | cold (128 MiB/s assumed) | 44.9 s | 204 MB/s |
| 1 GB/s | cold | 29.9 s | 998 MB/s |

### Changing one mount's target live

An operator can override one live mount's bounded RPO without a restart:

```text
PUT /internal/admin/vol/mounts/:id/rpo   {"target_s": 300 | -1 | null}
```

- `seconds` (5 to 86400) sets the target, `-1` turns the bound off for that
  mount (no throttle; its unsaved data is then unbounded, and only the alert
  remains), and `null` goes back to the configured target.
- The control plane writes `volume_mounts.rpo_target_override_s` first, then
  sends `volume.rpo` to the mount's host. vold applies it at the next check
  (`Mount.SetRpoTarget`, persisted in the mount's state, so a daemon restart
  keeps it), and every later open of the mount carries it in its policy.
- A host that does not know `volume.rpo` fails the command; the override then
  applies at the mount's next open.

### 3. On for every mount, including the ones already running

- The control plane sends `rpoTargetS` (`vol.rpo_target_s`, 60 s) in the
  policy of every root disk, every exclusive mount and every writable shared
  mount on hosts with `vol_v` ≥ 12 (`apps/api/src/vol/mounts.ts`).
  `flags.vol_rpo_enabled` now defaults to **on**.
- A host gives a policy that names no target its own default,
  `PT_VOL_RPO_TARGET_S` (60; 0 turns it off). Mounts opened before the roll
  are bounded from the moment their host rolls, without a restart.
- The org override `limits.org_overrides[orgId].volRpo = false` is an
  incident switch. The control plane then sends `rpoTargetS: -1`, which
  turns it off on the host.

## The guest's side: dirty memory and a control path that never stalls

The host's bound starts when a write reaches the host's device. A write that
is still dirty in the guest's page cache is RPO the host cannot see. Under the
kernel's defaults (`vm.dirty_ratio=20`, 30 s before writeback) a 64 GB guest
held up to 12.6 GB of it, in front of a disk rate-limited to 200 MB/s. On prod
2026-11-04 19:06–19:09 (main2) a burst filled it: the guest's sync and freeze
outran their deadlines, writers hit the hard limit, jbd2 stalled, the in-guest
agent's exec stalled with everything else, and the box was restarted by hand
with those gigabytes lost.

Layers, from cheapest to last resort (host-agent `guest_writeback.go`,
`guest_guard.go`, `pt-guard.sh`; invm-agent `control.go`). Each applies at every
cold boot, and live to every running guest after each restore, resume and host
agent start (the baseline exec):

1. **Bounded dirty memory.** `vm.dirty_bytes` = 2 s of the disk's rate,
   `dirty_background_bytes` = 0.25 s, expire 5 s, flusher every 1 s (at
   200 MB/s: 400 MB and 50 MB), and never more than 15 % / 5 % of the guest's
   RAM (a 512 MB guest: 69 MiB and 23 MiB). A sync or freeze has at most ~2 s
   to write back, writers are throttled one by one (balance_dirty_pages)
   instead of the filesystem stalling, and guest-side RPO is ≤ ~6 s on top of
   the host's.
2. **Isolation.** cgroup v2 `pt-control` (invm-agent, pt-ka, the terminal
   holder, sshd, the guard) and `pt-work` (everything else; invm-agent starts
   its exec, process and terminal children there with clone3
   `CLONE_INTO_CGROUP`, so what they fork at once is charged there too, and the
   guard sweeps every second). `cpu.weight` 1000 vs 100; `memory.min` for
   control follows what its processes use (`memory.stat` anon + file_mapped +
   kernel) plus 64 MiB, from a floor of the smaller of 256 MiB and 1/8 of RAM,
   never page cache charged to it that no one maps. The
   agent runs at `oom_score_adj` -999 (0 while it starts a command, so commands
   start at 0) and pt-ka at -900: under OOM the kernel takes a command first.
   The agent and pt-ka lock their pages: their own file up front, the rest once
   used (`MCL_ONFAULT`). The keepalive's lock and the guard live on `/run/pt`
   (tmpfs). Host-internal execs use `sh -c` with an explicit PATH, not a login
   shell that reads profile files from the disk.
3. **Pressure guard (throttle first).** `pt-guard` reads PSI, and counts it
   only while one of the guest's own virtio disks is busy (`io_ticks` in
   `/sys/block/vd*/stat`): PSI also counts waits on FUSE and network mounts,
   such as a shared volume, which a cap on the disks cannot relieve. It only
   names, caps for or stops a process writing to the disk now, and never one
   with a FUSE or network mount's file open or mapped. Once io "full"
   stays ≥ 30 % for 10 s it caps `pt-work`'s writes on every virtio disk at
   half the disk's rate (`io.max`); control is never capped. It lifts after
   30 s under 10 %. Each step is a line in `/run/pt/events`, the kernel log and
   a tmux message naming the top writer and its rate. Only if the box stays
   ≥ 80 % stalled for 180 s while capped does it stop the top writer (SIGTERM,
   then SIGKILL), with a line saying so. Tunable in `/run/pt/guard.conf`.
4. **Churn off the saved disk.** Where the box has a `/scratch` disk, pure
   caches default there (`XDG_CACHE_HOME`, npm, yarn, pip, Go, bun, uv), unless
   the user set them. Not the pnpm store (it hard-links into `node_modules`;
   on another disk every install becomes copies on the saved one), not cargo
   `target/` (a shared `CARGO_TARGET_DIR` mixes repos), not `/tmp` (needs a
   remount at boot). Those need per-repo binds: a follow-up for the PTXP image.
5. **The device cap.** `PT_VM_DISK_MBPS=200`, `PT_VM_DISK_IOPS=10000` per guest
   disk. Raising it for PTXP boxes is a host-capacity decision (see the report).
6. **The last line.** Box auto-heal, and a bounded restart (#2710: sync 2 s,
   freeze-commit 4 s, then kill and a crash-consistent commit).

## How to see it

| Where | What |
|---|---|
| API | `root_disk`, `work_disk` and (new) `home_disk` on `GET /v1/sandboxes/:id` (lists carry all three): `unsaved_age_s`, `unsaved_bytes`, `backpressure`, `rpo_target_s`, and `warning.code = unsaved_age` past the warn point (3/4 of `vol.rpo_target_s`, 45 s; `vol/policy.ts`) |
| `ptxp status` | reads `root_disk.unsaved_age_s` and its warning (`ptxp-api/src/root_disk.rs`) |
| Metrics (`/metrics`) | `aec_vol_rpo_target_s`, `aec_vol_rpo_unsaved_age_max_s`, `aec_vol_rpo_mounts_at_risk` (> 3/4 T), `aec_vol_rpo_mounts_breached` (> T), `aec_vol_rpo_mounts_backpressure`, `aec_vol_rpo_unsaved_bytes`; per mount for the 50 oldest unsaved: `aec_vol_rpo_mount_unsaved_age_s`, `aec_vol_rpo_mount_unsaved_bytes`, `aec_vol_rpo_mount_backpressure` (labels `mount_id`, `volume_id`, `path`) |
| Host alerts (Sentry) | `vold.rpo_breach` (> T), at most once an hour per mount |
| Host warnings (journal `[host-agent] WARN`) | `vold.rpo_at_risk` (projected > 3/4 T), `vold.rpo_backpressure` (braking at the target's rate or harder); once per backpressure episode and at most once an hour per mount; the episode's end is the `RPO backpressure lifted` line (how long, peak unsaved age and dirty bytes) |
| Pages (alert-cron) | `vol_rpo_breach` (warning, any live writable mount past T), `vol_rpo_breach_sustained` (critical, past 5 T: the commit path is down) |
| Host stats (vold `stats`) | per mount: `unsavedSince`, `dirtyBytes`, `throttleBps`, `drainBps`, `rpoTargetS`, `rpoCuts` |

## fsync that survives host loss

M0 bounds what a host loss costs to `T`. It does not make an acknowledged
fsync durable. A class that needs that (a database's WAL, a payment ledger)
needs a write-ahead copy off the host before the fsync returns.

**What exists.** vold's flush level `peer` (`flushdur.go`,
[`vold-flush-durability.md`](vold-flush-durability.md)): a guest flush
returns only after the blocks dirtied since the last flush, and a chained
flush manifest, are on the regional L2 (or S3 when there is no L2).

**What is missing (M3, about 3–4 weeks).**

1. **S2, manifest replay.** On a start after a host loss, the control plane
   finds the newest manifest chain past the head commit, and the new host
   applies it before the guest boots. Without it, the manifests are written
   and never read.
2. A per-volume `durability` the control plane sends (a class `fsync`
   beside `async`), with the API and `ptxp` knob.
3. Fencing of the chain by generation, so a zombie host's late manifests
   are never applied (the same CAS as `mount_fenced`).
4. A kill-the-host drill that loses zero acknowledged fsyncs.

**Cost.**

| | `commit` (today) | `peer` via L2, same DC | `peer` via S3 |
|---|---|---|---|
| fsync p50 | 0.5 ms (measured, §5.2) | about +0.5–1 ms: one in-DC round trip plus the block bytes | +20–60 ms per fsync: a PUT round trip; batched flushes amortize it |
| Throughput of an fsync-heavy writer | device speed | bounded by L2 write bandwidth | bounded by PUT latency × concurrency |
| Money | – | L2 capacity for pinned blocks until the next commit | a PUT per flush (about 2 per fsync: blocks and manifest) |
| RPO for acknowledged fsync | ≤ `T` | 0 | 0 |

Recommendation: ship it as an opt-in class for volumes that ask, once S2 and
an L2 in each region exist. Over S3 alone it is correct but makes
`npm install` and `git` (thousands of fsyncs) tens of times slower, so it
must never be the default.

## Tests and drills

- Go: `hosts/host-agent/internal/vold/fixedcost_test.go` (expensive replays
  try the guest past the deadline; the brake leaves the replay out; the
  at-risk warning counts the next one),
  `hosts/host-agent/internal/vold/rpo_test.go` (rate curve, cut
  deadline with a timed-out, wedged or absent guest, explicit commits still
  freezing, alerts, the token bucket, the closed-loop simulation),
  `asyncindex_test.go` (the older limits).
- API: `apps/api/src/vol/rpoPolicy.test.ts`, `scripts/alert-cron.test.ts`.
- Drill: `.github/workflows/rpo-drill.yml` runs `verify/rpo/drill.py` on
  throwaway boxes. The `storm` mode runs the write storms (pnpm install, a
  Linux clone, a cargo build, a 3.5 GB small-file storm, all at once on
  `/`, `/work` and `/home`) and samples `unsaved_age_s` and an in-guest
  fsync probe. The `hostloss` mode runs a timestamped fsync writer log,
  kills Cloud Hypervisor at a random moment (or restarts host-agent, or
  stops the box hard), lets the box come back from its volumes, and diffs
  the restored log against the writer's: loss must be ≤ `T`.

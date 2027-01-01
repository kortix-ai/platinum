# Platinum stateless compute: the refactor

Status: RFC rev 2, 2026-10-26. Owner: Marko. Read against platinum origin/main
`d72c74017` (2026-10-26), plus the unmerged branches `fix/vol-stale-mount-merge`
(`6e74f5049`, tip: two failing tests in `staleMountMergeGaps.int.test.ts`),
`fix/root-fork-carries-mounts` (`23fb72997`, 47 behind), `fix/root-volume-boot-env`
(`7a98104ac`, 46 behind) and `feat/live-resize` (`5dfa60eb5`, 45 behind). Built
from eight subsystem evaluations (volumes, spawn, lifecycle, host runtime,
network, control plane, quotas and identity, API surface), then revised against
three critiques (see "Critique log" at the end). Numbers marked *derived* are
arithmetic, not measurements. Refresh every SHA and file:line before
circulating or branching.

`ptxp.md` ("Goal", "State model") states what PTXP needs. `shared-fs-10k.md`
designs the shared filesystem (F0–F7). This page decides what Platinum itself
changes so that both hold, in which order, and what can be built now without a
deploy. It places `shared-fs-10k.md`'s phases and records where this page
overrides it (git classes, causal apply, sequencer placement, dependency-layer
delivery, Docker data).

## Goal

**Platinum is the substrate for a 100% volume-based computer.** Every piece of
state lives in volumes or in shared platform services: identity and home,
code workspace, installed machine, service data (Postgres, Supabase), agent
session records. A sandbox is CPU and RAM attached to them. Compute is
therefore stateless and fungible, and it scales on agent demand:

- vertical: live resize, no restart;
- horizontal: spawn or fork from a reference in seconds (later sub-second), in
  parallel;
- from 1 user × 6 sessions on one node to a team of 10,000 agents on the same
  files;
- every agent holds a credential and a budget no wider than its task.

**Done means:** a box can be killed at any moment on any host, and a new one on
any other host is the same computer within seconds, with nothing lost that was
*acknowledged at the volume's durability level*. Running processes are not
state: they are lost with the box and resumed from their records (a session
resumes from its transcript and tool-call journal; a service restarts from its
volume). Acknowledgement is defined per level, and this page never claims more
than the level a phase has shipped:

| Level | A write is acknowledged when | Survives | Available |
|---|---|---|---|
| `commit` (today, every block volume) | its background commit is in S3 (10–30 s root, cadence for others) | host loss only for committed data: **RPO = commit cadence** | now |
| `node` | guest `fsync`/FUA returns after the overlay is fsynced on host NVMe | vold or host-agent crash, host reboot; **not** host loss | S2 |
| `peer` | guest `fsync`/FUA returns after the blocks (block volume) or ops (cell) are on host NVMe **and** an L2 node (cells: and the sequencer log) | host loss: **RPO 0 for fsynced data** | S2 (block), S8 F2 (cells) |
| `s3` | chunks in S3 before the ack | region-level faults short of S3 | per path, opt-in |

Default after S2: `peer` for service volumes, the home and workspace cells;
`commit` stays allowed for roots and caches by explicit choice, and PTXP shows
the level of every mount.

## Scorecard (origin/main `d72c74017`)

Score: **3** = in a volume or shared service, host-free; **2** = in a volume
but with a host-bound tail; **1** = per box or per host, recoverable by hand;
**0** = lost on stop or host loss. RPO is on host loss.

| State | Lives today | Coupled to | RPO today | Score | Fixed in |
|---|---|---|---|---|---|
| Identity (`/home/dev`) | home volume, private mount per box (node share off in every lane) | each box's mount base; merge on commit; a stale mount's merge deleted 12,137 files; the fix branch has two open gaps; the root-volume restart boots the home at its stale `mounted_commit_id` (`vol/mounts.ts:804`, the `sandbox.create` branch, which a root-volume start uses: `sandboxes.ts:1546`) | commit cadence; a stale mount can delete acknowledged files | 2 | S0, S2 (peer), S4 |
| Workspace (`/work`) | per box root disk (PTXP detaches a private fallback; shared `/work` built behind the flag) | box | commit cadence (root) | 1 | S4 (one node), S8 (cross-node) |
| Machine (OS, tools) | root volume per box, forked from a client-maintained reference | single writer (host, generation); boot code partly frozen inside it (pt-init; the agent is replaced only with `PT_PLATFORM_AGENT=1`, off in every lane); per-box drift | commit cadence | 2 | S2, S6 (drift) |
| Service data (Postgres, Supabase) | Docker data and pt-postgres `.data` on each box's root disk | box; fork duplicates it; merged like any file; no exclusive attach, no supervisor | commit cadence; a merge can corrupt it | 1 | S2 (exclusive mode), S5 |
| Agent sessions, processes | guest RAM; transcripts on the home | box; every stop, resize, fork, host loss kills the process | process: total; transcript: home's RPO | 0 | S6 (resume records); processes stay 0 by design |
| Uncommitted writes | vold epoch overlay on host NVMe; ublk `OpFlush` acked at once (`vold/mount.go:415`) | host; `unflushed` pins the volume forever if the host dies | commit cadence, even for fsynced data | 1 | S2 |
| Env, egress CA | written into the root disk by debugfs (`/etc/pt-env`; fails on root volumes; `fix/root-volume-boot-env` would make it succeed into volume history) | root disk, then every fork and reference | n/a (secret hygiene) | 1 | S0 |
| Network identity (IP, previews, exposures) | sandbox row and per-host 10.42/16 | sandbox id and host; a replacement gets new URLs | n/a | 1 | S5 (internal), later (public) |
| Box-to-box reachability | none (l2iso drops pt-*→pt-*; peer groups are cell-only, same host) | — | n/a | 0 | S5 |
| Credentials | one org-wide 30-day key on the shared home | org; no per-box revoke | n/a | 1 | S3 |
| Budgets and quotas | org-wide SUM under an org advisory lock (skippable for unlimited-pool orgs: `limits.spawn_skip_lock_unlimited_orgs`); `sandbox_spawn_admit` in-flight cap; per-process rate buckets | org and CP process | n/a | 1 | S7, S9 |
| Hot caches, build outputs | box-local disk by design | box (correct) | lost by design | n/a | — |
| CP coordination (wake, buckets, leader loops) | one Bun process per region | CP process | n/a | 1 | S7 |
| The authority itself (volume heads, commit rows, drive log) | CP Postgres | one database; no restore drill | managed backups, untested | 1 | S1 |

Elasticity today, measured on platinum.dev: start 2.5–3.9 s, fork 5.3–9.1 s
(one 27.1 s), resize = restart 4.8–8.4 s, same-org creates serialize at
1.2–2.1 s each (scale 5 = 11.0 s; the skip-lock flag is off), host-loss
recovery ≥15 min plus a manual `/start` (legacy measured RTO 620 s).

## Target architecture

```
             agents / ptxp / SDK  ──  per-box derived keys + budget envelope
                                   │
 ┌─────────────────────────────────▼───────────────────────────────────────────┐
 │ Control plane (region)  — authority only, no bytes                          │
 │  objects: Workspace · Machine · Session · Service · Network · Box(=compute) │
 │  admission: sandbox_spawn_admit (+ batch reservation) · batch place · wake  │
 │  lifecycle: one Boot primitive {create,start,fork,resize,move,host_lost}    │
 │  fencing: host self-fence lease / provider power-off before any re-boot     │
 │  loops: sharded leader loops, worker role                                   │
 └──────────┬───────────────────────────────┬──────────────────────────────────┘
            │ commands / tickets            │ ordered op log: sequencer on its OWN
            │                               │ Postgres (F2–F5) → volseqd (F6)
 ┌──────────▼───────────────────────────────▼──────────────────────────────────┐
 │ Host (fungible)                                                             │
 │  CH VM booted from a host-versioned initramfs (platform agent, clean /run,  │
 │    env + CA over vsock to tmpfs /run/pt, contract in /run/pt/boot.json)     │
 │  vold: block volumes with durability levels (flush → NVMe + L2 = peer);     │
 │    cell replicas, one guarded applier, causal apply across cells;          │
 │    FUSE fd handoff across rolls                                             │
 │  dependency layers: read-only virtio-blk erofs + guest overlay              │
 │  edge: terminates preview/TCP/terminal with CP-signed tickets               │
 │  network: workspace network, DNS *.pt.internal                              │
 └──────────┬──────────────────────────────────────────────────────────────────┘
            ▼
   S3 (content-addressed) + L2:  volumes = all state
     machine volume (versioned reference, read-only base, per-box fork)
     home cell · gitdir cell · worktree cells · workspace cell   (shared-fs-10k)
     service volumes (exclusive lease, epoch-fenced, never merged): Postgres
       data dirs, Docker named volumes
     session records (transcript, tool-call journal, cwd) on the home
```

Rules the architecture enforces:

1. **Volumes are the only state.** Home, workspace cells, machine, service
   data, session records. Box-local disk holds only caches and box-class files
   (`/tmp`, sockets, build outputs, container image layers and container
   rootfs), lost by design.
2. **No silent downgrade.** A mount never runs private, stale or at a lower
   durability level than requested without the caller choosing it
   (`share_fallback: refuse|private`); every mount read carries
   `share_effective`, `stale` and `durability`.
3. **Four first-class objects.** `Machine` (versioned reference), `Workspace`
   (home + work cells + layout + share policy), `Session` (an agent's resume
   record and tool-call journal, bound to a workspace; resumed, not migrated),
   `Service` (exclusive-lease data volume, supervised, reachable by name).
4. **Shared filesystem per `shared-fs-10k.md`, with this page's overrides.**
   Ordered op log per cell, classes per kind of file, git lock class, cells,
   causal apply across cells; merge only as a degraded fallback.
5. **Crash-only runtime.** Platform-owned boot; `/run` on tmpfs; env and CA
   delivered per boot over vsock, never written to a volume; services declared
   and restarted by the platform; acknowledged writes survive a host at their
   level.
6. **Fence before replace.** No box, service or mount is brought up elsewhere
   until the old host is fenced (power-off confirmed, or its self-fence lease
   expired plus clock-drift margin). Late commits from a fenced generation are
   kept as quarantined side commits, never merged automatically.
7. **Contain before scale.** No batch spawn, swarm or multi-member workspace
   before per-box keys scoped to the box's owner and workspace.

## Capacity, concurrency and dependencies

**Team.** Two weeks of origin/main show about three committers and 66 commits
touching `sandboxes.ts` (9,216 lines) and `vol/mounts.ts`. Plan with 3
engineers at ~70% (incidents, on-call, reviews): ≈ 2.1 eng-wk per week.

| Phase | Eng-wk | Calendar at 3 eng (70%) | Cumulative |
|---|---|---|---|
| S0 Stop the bleeding | 6–8 | 3–4 wk | 4 wk |
| S1 Measure and recover | 5–6 | 3 wk (overlaps S0) | 6 wk |
| S2 Durable, fungible boot | 12–14 | 6–7 wk | 13 wk |
| S3 Containment | 4–5 | 2–3 wk (overlaps S2) | 15 wk |
| S4 Shared `/work` on one node | 8–9 | 4 wk | 19 wk ≈ **M1** (2027-03) |
| S5 Workspace services | 7–9 | 4 wk | 23 wk |
| S6 Vertical, sessions, drift | 9–11 | 5 wk | 28 wk ≈ **M2** (2027-05) |
| S7 Horizontal elasticity | 6–8 (+3 if ledger) | 3–4 wk | 32 wk |
| S8 Cross-node shared state (F2–F7) | 48–56 | 23–27 wk | 59 wk ≈ **M3** (2027-12) |
| S9 Delegation and budgets (rest) | 8–10 | 4–5 wk (parallel to S8, before F4) | — |
| S10 Instant compute | 12–16 | 6–8 wk | 67 wk |
| **Total** | **≈ 125–152** | **≈ 15–17 months** | |

**Concurrency rule.** At most two open branches touching `sandboxes.ts` or
`vol/mounts.ts` at any time; rebase within a week or abandon. The lifecycle
module split (S2, life R4) lands before any further create/start-path feature
(E4-style). New stateful services (sequencer cluster, volseqd, slot pools)
each need a named owner and an on-call runbook before their phase starts.

**Dependencies** (phase or item → needs):

| Needs | On |
|---|---|
| S2 boot items (clean `/run`, env over vsock, pt-services) reach existing machines | `PT_PLATFORM_AGENT=1` in the lane (S2 first item) |
| S2 automatic host-loss re-boot | S2 fencing + S2 block `peer` durability |
| S3 batch spawn, swarms | S3 containment |
| S4 shared `/work` | S0 `share_fallback`, S2 platform boot (`guest_lacks_nodefs` otherwise), node share on for the bench org (author), vold fd handoff |
| S5 services | S2 exclusive mode, S2 fencing, net N1 |
| S6 session resume | the private-merge append rule (S0b) or the F3 append class; S2 `peer` on the home |
| S8 F4+ multi-member workspaces | S9 envelopes and selectors |
| S10 slots | S2 platform boot; S10 spike; live migration additionally needs S2 `peer` |

Critical path for the user milestone (M1): S0 → S2 platform boot → S4. For 10k
(M3): S1 → S8 F2 → F3 → F4 → F6.

**Milestones, stated as what holds:**

- **M1 (after S0–S4, ≈ 36 eng-wk):** no silent loss; every mount honest about
  its mode and level; boxes replaceable after a fenced host loss with RPO 0 for
  fsynced home and service writes and RPO = commit cadence for roots that keep
  `commit`; 6 boxes of one user on **one node** share one `/work` with a
  worktree per session; the user's agents resume by the client (PTXP) after a
  box loss; org keys narrowed to the owner. Not yet: cross-node `/work`,
  platform-driven session resume, shared database.
- **M2 (after S5–S6):** one supervised Postgres/Docker per workspace on a
  service volume reachable by name; live resize; sessions resumed on any box by
  the platform from their records, with interrupted tool calls shown, never
  re-run blind.
- **M3 (after S7–S8):** a few hundred agents across nodes with git correct
  (after F4 on the Postgres sequencer); 10k after F6.

## Refactor phases

Each phase ships behind flags with kill switches, is promoted Development →
Staging → Production only on a green gate for the exact SHA, and is never
called live from flag state. Ids in brackets are the evaluations' refactor ids
(vol, spawn, life, host, net, cp, id, api). All local acceptance runs on Bun
**1.4.2** (the CI, control-plane and host pin; 1.4.3 breaks platinum's
refused-connection tests) with the edge's `testRuntime.ts` floor check.

### S0 Stop the bleeding — 6–8 eng-wk (plus the stale-mount line)

S0a can start now; S0b waits for `fix/vol-stale-mount-merge` to merge because
it edits the same merge path.

| Item | Source | Gate |
|---|---|---|
| **Stale-mount line** (other workflow, referenced): `givenBase`, cold resume pulls, gateway lock, merge-queue route, **and** its two open gaps: "given" is a fact the host reports (a commit's generation must equal the generation the host reported mounted at that commit; until the report lands, its commits queue and merge against the reported commit), and `removed_copies` filtered to vids the mount was given | `fix/vol-stale-mount-merge@6e74f5049` | `staleMountMergeGaps.int.test.ts` green, plus the branch's suite |
| **Root-volume restart remounts at head** (former E1), folded into the stale-mount line, built on its resolution of gap 1, not in parallel from main. Seam: a root-volume start queues `op: 'sandbox.create'` (`sandboxes.ts:1546`), so it hits `volMountsForCommand`'s create branch (`mounts.ts:804`) and boots every non-root mount at its stale `mounted_commit_id`. Mark the restart in the existing command payload (do not add a `boot` parameter: one already exists as a boolean), re-point with the same reported-generation rule, pass `preferHostIds` from volume affinity. A home `unflushed` on another host refuses the start (409 `home_unflushed_elsewhere`, `retry_after`) or places on that host; the box never boots without its home. Wait for every rw mount's close, not only the root's | life R1 | e2e int test reproducing the 12,137-file loss shape (upload while stopped → root-volume start → commit → no deletes) red on main, green; unflushed-elsewhere → 409, no rows written |
| **S0a** `share_fallback: refuse\|private` on every mount request; `stale` (head holds a commit after `mounted_commit_id` the mount did not write), `share_effective`, `share_fallback_reason`, `durability` on every mount read. Default `refuse` for volumes the org marks shared and for any volume with a live node-share replica (EXECUTE-NOW E4) | rule 2, api P6 part | int tests |
| **S0a** Volume health: `GET /v1/volumes/:v/health` (gateway lock holder and age, open upload intents and age, merge queue depth, mount states, stale mounts, `volume_stuck` reason) (EXECUTE-NOW E5); then owner-callable recovery routes (break a stale upload intent, release a gateway lock older than its budget, force-detach `commit=false`), audited | api P6, vol R5 | injected stale intent / held lock reported within 30 s, recovered through the route without a fork swap |
| **S0a** Env and egress CA per boot over vsock to tmpfs `/run/pt`, never written into a volume-backed root; debugfs env injection refused for volume roots (EXECUTE-NOW E3). Keep only the guestfs-jail part of `fix/root-volume-boot-env` (journal, CA steps); **do not merge its env write** | api P2, life R6 | env visible to every exec; `/etc/pt-env` absent from the root image after boot |
| **S0a** Secret history audit: list commits of every root volume, fork and reference whose image contains `/etc/pt-env` (or other injected secret files); quarantine or purge them under retention rules; the author rotates every value that landed | AGENTS.md (leaks need rotation) | audit report: 0 unquarantined commits with `/etc/pt-env` |
| **S0a** BuildDelta keyed on `(ino, i_generation)`, dirty-dirent rescan, CI on the shipped pt-volfs (EXECUTE-NOW E1) | vol R4, vol R3 (CI half) | `TestMergeFoldDeleteThenRecreate` green on 1.47.2 amd64 |
| **S0a** WebSocket relay backpressure: first a 2-day spike on Bun 1.4.2 proving the upstream (Bun client WebSockets in `sandboxProxy.ts`, `apps/edge/src/wsProxy.ts`) can be paused, or switching that leg to a raw socket; then pause/resume and close 1013 behind a flag, shipped only with a client resume-at-offset (PTXP holds shells already; net N7's offset protocol pulled forward for the terminal) | net N0, N7 part | 0 lost bytes with a slow reader; no new clean short streams; disconnect rate per slow client reported |
| **S0a** Gateway lock holder metric and merge budget cancel | vol R5 | `vol_gateway_lock_age_seconds` exported |
| **S0b** Mass-delete guard: a side commit whose planned deletes exceed `max(256, 2%)` and its own `DeltaStats.DeletedPaths` parks as `suspect_mass_delete`. Lands right after the stale-mount merge because the original trigger is still unproven | vol R1 (part 2) | 0 parks on the merge corpus; injected stale mount parks |
| **S0b** Private-merge rules for the home: keyed-JSON 3-way merge for `~/.claude.json` and `~/.config/**/*.json`, ordered append for `*.jsonl` and shell histories (shared-fs R1–R12 rules applied to the private merge, not F3 sequencer work) | vol R1, shared-fs classes | 6 boxes, 6 agents, 1 h on one home: 0 lost transcript lines, 0 conflict copies of `~/.claude.json` |
| **S0b** Forfeit an `unflushed` generation of a gone host, only after the host is fenced (S2 fencing; until then, only on author-approved manual confirmation): salvage fast-ack pending blocks from L2 first, keep the dropped overlay as a quarantined side commit (never merged automatically), bump the generation, audit event | life R3 | int test: a dead, fenced host no longer pins a box; its late commit is refused and quarantined |

### S1 Measure and recover — 5–6 eng-wk (= shared-fs F0 plus CP, fleet and DR)

| Item | Source |
|---|---|
| CP limit metrics: loop/step durations, lease age, pool acquire wait, pickup latency by op, wake hit/miss, advisory-lock waits by family, merge depth top-N; cheap `/metrics` | cp R5 |
| One host simulator (K fake hosts: heartbeat, poll, replica, stream, commit) against scratch Postgres; replays the 2026-08-13 burst and 2026-10-15 pickup tail | vol R9, spawn R4, cp R9, F0 |
| Unclip: paginate truncating LIMITs with stable order; group commit in `sequenceStream`; `mayReplicateOn` one query; incremental `adopt.json` | F0, vol R9 |
| One merge oracle for drive mode (KeepBoth, Given, SideVid, Removed, fold) shared by `bun test` and Go | vol R3 |
| FS-op census; it also counts ref operations per `fetch`, `rebase` and `cherry-pick`, and negative lookups per `tsc`/Vite resolution; `baselines.json` filled per lane | F0 |
| Measure `limits.spawn_skip_lock_unlimited_orgs` on in Development (author flips it): scale-30 pickup and lock waits, before any admission code | spawn R1 |
| DR for the authority: PITR on CP Postgres, a quarterly restore drill into a scratch cluster, and a tool that rebuilds volume heads from S3 `commit.json` and checks them against the rows | new |

Gate: every number in the scorecard has a dashboard series; 300 simulated
hosts run; baselines non-empty in Development; one restore drill completed and
heads rebuilt from S3 match for a sample of volumes.

### S2 Durable, fungible boot (a box is replaceable) — 12–14 eng-wk

| Item | Source |
|---|---|
| **First:** platform-owned boot on. `PT_PLATFORM_AGENT=1` in Development, then Staging (author; the initramfs exists: `platform_boot.go`, invm-agent `platformboot.go`). Clean-root work runs in `platformboot.go` before the hand-off to the disk's init, so it reaches every existing reference and fork: tmpfs `/run` (preserving `/var/run → /run` layouts and letting s6-overlay create `/run/s6` after the mount), stale pid/lock removal when the boot id changes, `/run/pt/boot.json` {boot_id, reason, contract} so old roots keep working (EXECUTE-NOW E2). Existing references: on first platform boot the root's old pt-init steps that the platform now owns are skipped by contract version | host R4, life R6 |
| Block-volume durability levels `commit \| node \| peer` per volume: on `REQ_FLUSH`/FUA vold acks only after the overlay blocks dirtied since the last flush are fsynced (`node`) and also on L2 with a flush manifest {generation, block→sha} (`peer`), reusing the fast-ack upload path and `volume_pending_blocks` bookkeeping. `peer` default for service volumes and the home; root default stays `commit` until the S1 numbers show the cost (EXECUTE-NOW E6 builds the vold half) | new (critique) |
| Exclusive mount mode: one writer, a second attach refused, commits fast-forward only, never merged; a conflict parks the volume. PTXP puts `/var/lib/docker/volumes` and pt-postgres data on it. The S5 Service object builds on this lease | net N4 part |
| Fencing: a host self-fence lease (host stops its VMs and refuses writes when it cannot renew), and provider power-off through the Scaleway API where available; the CP waits for power-off or lease expiry + max clock drift before placing a replacement | life R2 |
| Automatic host-loss re-boot of root-volume boxes, after fencing, replaying `peer` flush manifests | life R2 |
| Lifecycle module: one `boot()` primitive, capability table replaces nine `isRootSandbox` refusals, restart placement uses volume affinity. Lands before E4-style features | life R4 |
| One-call boot from a reference: `root_volume: {from, at}`; idempotency resolved before the fork (fork name keyed by the idempotency key); owned forks counted against a per-org pending-fork cap until S9's byte quota | api P3, spawn R2 |
| Parallel final commit and close at stop | life R7 |
| Root disk grow at next start; fix the 409 hint | api P4, life R8 (disk) |
| `pt-services`: declarative, volume-borne, supervised, quiesce before FIFREEZE | host R2 |

Gate (Development, real hosts): a root-volume box saved before S2 boots clean
with dockerd up after 20 stop/starts without client action (and the
dockerd-after-stop/start failure reproduced first on an unpatched box);
kill -9 / power off a host during pgbench on a `peer` service volume: every
committed txid present after failover; heartbeat loss → fenced → running
elsewhere ≤ 60 s; partitioning a healthy host for 30–60 s loses 0
acknowledged writes; false-positive host-lost events < 1 per 100 host-months
(measured over the S1 dashboards); fork = source (primitives contract suite,
api P11).

### S3 Containment (before any scale) — 4–5 eng-wk

| Item | Source |
|---|---|
| Key role gates: mint `*` owner/admin only; revoke own keys only | id R1 |
| Object selectors: `volume:<id>`, `volumes@owner=self`, `sandboxes@label:k=v`; one `objectAllows` | id R2, api P7 |
| A per-box key derived at create (no mint, no delete of volumes the box does not own, scoped to the owner's home and workspace), delivered over the S0 vsock env channel, revoked with the box | id R3 part |

Gate: route-table test over every `/v1/sandboxes` and `/v1/volumes` route: a
box key cannot read, write or delete another member's home or box, cannot
mint keys, cannot delete volumes it does not own.

### S4 Shared `/work` on one node — 8–9 eng-wk (shared-fs F1, split out)

| Item | Source |
|---|---|
| Node share on for one bench org in Development, then Staging (author) | — |
| F1: watch replay, `pt-fsmonitor` + ChangeJournal, holder attr caching, **negative-entry caching with invalidate-on-create for every class**, box/node classes + per-box SQLite redirect, repo git config | vol R7, F1 |
| vold FUSE fd handoff over SCM_RIGHTS on roll, and a crash-restart path that reattaches FUSE sessions (moved from F7) | F7 part |
| Workspace object, minimal schema: mount table + share policy + `fallback: refuse` | api P6 |
| Fork semantics against the Workspace: `fork {workspace: 'share' \| 'branch' \| 'snapshot'}` ('branch' = a worktree for the new box on the same workspace, 'snapshot' = fork the workspace volume); BoxSpec/CopySpec (rebase `fix/root-fork-carries-mounts`) defined after this schema | api P1, spawn R2, net N8 |
| One worktree per session by default (plain git worktrees on the shared volume); conflict copies written to `.pt/conflicts/` (in `.git/info/exclude`), never next to the file inside a worktree | ptxp R27, critique |

Gate: R27's acceptance on one node with 6 boxes; `git status`, cold
non-holder `tsc` and Vite resolution on suna and platinum ≤ 1.5× local;
HMR from another box p50 ≤ 10 ms; 0 missed watch events in 10k changes; roll
vold under a running `pnpm install` and `git status` loop with 0 ENOTCONN.

### S5 Workspace services — 7–9 eng-wk

| Item | Source |
|---|---|
| `networks` object, same host first (peer groups generalised, O(n) nft sets) | net N1 |
| Internal DNS `<box>.<net>.pt.internal` | net N3 part |
| Service object restricted to one host: exclusive leased service volume with epoch fence (S2 mode), supervisor reconcile (desired = 1), failover after fencing | net N4, api P9 |
| One data mapping: Docker named volumes and pt-postgres data directories are service volumes, bind-mounted per service and leased exclusively; only image layers and container rootfs are box class. This supersedes the "docker data → box" row of `shared-fs-10k.md` for named volumes. PTXP points `PT_POSTGRES_DATA`/`DATABASE_URL` at the service, not a per-box `.data` | critique |

Gate: the full suna Supabase stack survives a box kill with schema and data
intact; one Postgres for 6 boxes of one user over the network with 0 public
ports; service failover on host kill ≤ fence + start + WAL recovery with every
committed txid present.

Later network items (not in the user path): stable public names (N3 rest),
cross-host overlay (N2), private raw TCP (N6), data plane off the CP (N5,
cp R8), `ptxp bench --suite net` (N9).

### S6 Vertical elasticity, sessions, machine drift — 9–11 eng-wk

| Item | Source |
|---|---|
| VMM seam: `internal/vmm`, golden flag tests, CH config is the shape's single source | host R6 |
| Live CPU/RAM resize, root-only, CH-size reconcile, stop/resize lock (`feat/live-resize`) | host R1, life R8, api P10 |
| Memory honesty: hugepage reserve, KSM, free-page reporting balloon, per-VM PSS | host R3 |
| Session record + resume anywhere: a session row (workspace, cwd, agent kind, resume token); a tool-call journal on the home (append rule) with intent and outcome records; resume refuses to re-run a call whose outcome is not recorded unless marked idempotent and shows "interrupted: `<cmd>`"; box-loss events that PTXP's autopilot consumes to run `claude --resume` / `codex resume` on a box with headroom | api P8, ptxp R24 |
| Machine drift: the root's diff against its reference, limited to `/usr`, `/opt` and toolchain dirs, offered as "promote to reference"; optionally user toolchains (mise, uv, cargo, bun globals) on a shared tools volume | critique |

Gate: 4c/8g → 16c/32g live with 0 killed processes, grow p50 < 1 s; kill a box
mid-session: the session resumes elsewhere at its last acknowledged transcript
turn without user action, and an interrupted non-idempotent call is shown, not
re-run; a tool installed on any box appears on a new box after one promote and
nothing else drifts in.

### S7 Horizontal elasticity — 6–8 eng-wk (+3 if the ledger is needed)

| Item | Source |
|---|---|
| Skip-lock on for unlimited-pool orgs (S1 data), then batch spawn `POST /v1/sandboxes:batch {count, spec}`: one admission, spread placement, one host command per host | spawn R3, cp R1, api P3 |
| Reference prewarm (precondition, not a peer item) | spawn R7 |
| Finite-pool orgs: a batch reservation inside `sandbox_spawn_admit` (one conditional UPDATE for N). A separate ledger only if S1 shows that is not enough; if built: recompute as `SELECT … FOR UPDATE` on the ledger row in the same transaction as the SUM, applied as a correction delta; property test "concurrent deltas + recompute never exceed the pool" | spawn R1, cp R1, id R4 |
| Fleet-wide wake; `prefer_polling_hosts` after simulator proof | cp R2, spawn R8 |
| Durable per-org rate buckets; 403 `quota_exhausted` vs 429 | cp R7, id R8 |
| Placement as a pure ranked function + conditional `UPDATE hosts`; heartbeat out of `sandboxes.metadata` | spawn R4, cp R4, cp R6 |
| Reconciler as sharded loops; worker role | cp R3 |

Gate: 30-box `ptxp scale` in Development ≤ 2× one create (real tier); 100+
boots from one cold reference across ≥ 5 Development hosts with S3 GET rate,
L2 hit rate and time to first byte recorded; pickup p99 < 2 s with two CP
processes; on the simulator only (after S1): 1,000 boxes in < 60 s, ≥ 100
creates/s per CP.

### S8 Cross-node shared state (shared-fs F2–F7, with overrides) — 48–56 eng-wk

| Phase | What, merged from the evaluations and the critiques |
|---|---|
| pre-F2 | vol R6 one lineage record per mount; vol R2 op-carrying side commits (`ops.bin`) dual-run against image diff |
| F2 | OpCapture, full op set, host-pull streams, one guarded applier (vol R8). **Sequencer on its own Postgres cluster** (or a separate primary) with its own SLO, never the CP database. **Causal apply:** every published op carries a dependency vector `{cell: seq}` of every cell the writer had sequenced at drain time; the applier withholds an op until its local cursors reach those seqs (or hydrates those cells first); in the F3 TLA+/P model. **Read-after-write tokens:** `fsync`/`pt sync` returns `{cell: seq}`; `pt sync --wait <token>` (and an xattr read fence) blocks until applied locally; ptxp and SDK handoffs pass it. Cursor eviction past a lag or byte budget forces a `jump` re-hydrate and marks the host stale |
| F3 | Git classes split (override): truly immutable = `objects/??/<38hex>` and `pack-<hash>.{pack,idx}` (mtime changes allowed, same-name rewrite with equal bytes is a no-op); `*.keep`, `*.promisor`, `tmp_*` create-and-delete anywhere (node-local where possible); `commit-graph*`, `multi-pack-index*`, `info/*` lock class or shared LWW; `FETCH_HEAD`, `ORIG_HEAD`, `MERGE_*` per worktree (worktree cell) or node class. **Batched ref locks:** lock requests within one window from one process/session are granted in one sequencer transaction and their renames publish as one atomic op. Degraded mode: `fsync` blocks or returns `EIO` by default; journal-ack is an explicit per-cell opt-in shown as a lowered level. Checkpointer, replicas stop side-committing (vol R10) |
| F4 | Worktree cells, owner-first placement. A raw `git worktree add` becomes a cell automatically (the Hub detects mkdir under `.git/worktrees/` and routes it; a `core.hooksPath` shim is the fallback) |
| F5 | Dependency layers delivered as a read-only virtio-blk erofs per layer with a guest overlay (node/box-class upper): no FUSE request in `node_modules` |
| F6 | volseqd: **required for the 10k goal**, starts by 2027-06, ships by 2027-09; F0 data only decides whether it moves earlier |
| F7 | land service, upstream mirror, ref drift audit (fd handoff moved to S4) |

Gates are `shared-fs-10k.md`'s plus: gitfs scenario 4 runs fetch with
`--keep`, a failed fetch, `gc` and `maintenance` with 0 pages and 0 refused
deletes; a viewer on another node runs `git status` and `git fsck` in a loop
while the owner commits: 0 missing-object errors; a fetch updating 2k refs
≤ 2× local (F3); session resume on another node never sees a worktree newer
than its transcript's causal past.

### S9 Delegation and budgets (rest) — 8–10 eng-wk, before any multi-member workspace (F4+)

| Item | Source |
|---|---|
| Derived keys in general (`keys:derive`, property-tested attenuation, subtree via `root_path`) | id R3 |
| Envelopes at user, key and subtree level; hard spend stop with grace; `GET /v1/auth/me/budget` | id R4, R5, R6 |
| Volume quota by bytes for forks and cells; proportional shared-byte attribution | id R7 |

Gate: a runaway create loop stops at its envelope; enabling a multi-member
workspace is refused without these.

### S10 Instant compute — 12–16 eng-wk

| Item | Source |
|---|---|
| Spike first (1–2 wk, Development KVM host): slot boot vs shell-snapshot restore, including € per idle slot; size S10 after it | host R5, spawn R5 |
| Stateless compute slots: pre-booted CH shells versioned by guest kernel, kernel modules in the platform initramfs (not the root), hot-attach root + cells, live-resize, `switch_root`; never reused across tenants | host R5 |
| Live migration: commit, fence, attach at the destination; replicated-overlay migration only on top of S2 `peer` | host R7 |
| Autoscale on session load within envelopes | ptxp R24 |

Gate: start, fork-boot and scale-boot ≤ 0.5 s p50; autopilot holds 30
sessions with ≤ 10% idle vCPU paid.

Deferred: memory-preserving suspend (life R9, private boxes only); control
plane sharding across primaries (cp R10, only if S1 data says one primary is
the ceiling).

## EXECUTE-NOW

Built and tested on a laptop without a deploy: scratch Postgres for API int
tests, Go in Docker **unprivileged**, Bun **1.4.2**. No FUSE, no
abort-connection or mass-unmount tests on Docker Desktop. Each is one
engineer-week or less, on its own branch from current `origin/main`, no push.
They touch disjoint files, so they run in parallel; only E4 touches
`vol/mounts.ts`, which with the stale-mount line keeps to the two-branch rule.
The stale-mount line (including the root-volume restart) is excluded: it is in
progress elsewhere.

| Id | Branch | Title | Scope | Acceptance |
|---|---|---|---|---|
| E1 | `fix/vol-builddelta-reuse` | The delta index never loses a deleted-then-recreated path | `volimg/delta.go`: key on `(ino, i_generation)`, a generation change is delete + create; rescan directories with dirty dirent blocks and parents of new inodes; sampled FullIndex check on gateway drive merges fails with `index_diverged`; `tests.yml` leg building the pt-volfs helper on debian:trixie (libext2fs 1.47.2) per `infra/build-host-binaries.sh` | `TestMergeFoldDeleteThenRecreate` green on 1.47.2 amd64; table test (same-inode reuse, delete/recreate same dir, across dirs, fold chain, rename over) = FullIndex; volimg/volgw/volseq/vold suites keep passing; merge bench within 10% of 788/446 ms on a recorded host |
| E2 | `fix/platform-boot-clean-root` | Every cold boot through the platform initramfs starts from a clean `/run` | invm-agent `platformboot.go`, before hand-off: mount tmpfs on the new root's `/run` (keep a `/var/run → /run` symlink; nothing pre-created that s6-overlay owns), remove stale pid/lock files (`/var/run/*.pid`, `docker.pid`, listed lock paths) when the boot id differs from `/var/lib/pt/last-boot-id`, write `/run/pt/boot.json` {boot_id, reason, contract: 1}; host side unchanged | Go tests on fake roots: a Debian systemd-less root and an s6-overlay root with `/var/run/docker.pid` and a stale lock boot with both gone, `/run` tmpfs, s6 env writable after the mount, symlink layout preserved; existing guest-baseline guards green. Takes effect wherever `PT_PLATFORM_AGENT=1` (author) |
| E3 | `fix/boot-env-vsock` | Env and egress CA never land in a volume-backed root | host-agent: for a volume-backed root, skip debugfs env/CA injection (refuse, not fail the boot) and send env + CA bundle over the existing agent vsock channel at boot; invm-agent: write them to a tmpfs at `/run/pt` (mounted if absent), export `SSL_CERT_FILE`/`NODE_EXTRA_CA_CERTS`, `childenv.go` reads `/run/pt/env` before `/etc/pt-image-env`; plus `ptvol-audit-secrets`, a read-only Go tool listing commits whose image contains `/etc/pt-env` (input: image files, no network) | Go tests: env reaches every child; no debugfs call for a volume root (fake runner); a key failing `envKeyRE` is reported, not dropped silently; audit tool finds `/etc/pt-env` in a fixture image and not in a clean one; `cell_s3_forward_test.go` and egress CA tests green |
| E4 | `feat/vol-share-fallback` | A mount never runs private or stale silently | API: mount request field `share_fallback: 'refuse' \| 'private'` (default `refuse` for volumes with `shared` marked or a live node replica, else `private`); a refused fallback answers 409 `share_unavailable` with the reason and writes no row; every mount read gains `stale` and `durability` next to `share_effective`; SDK types and docs | int tests: refuse + `replica_elsewhere` → 409, no row; private + `flag_off` → mounted private with reason; `stale` true after an API commit the mount did not write, false after its own fast commits; `volumes.nodeShare.int` and `vol/*.int` no new failures vs the 3 known |
| E5 | `feat/vol-health` | A stuck volume says why | `GET /v1/volumes/:v/health` (read-only, `volumes:read`): gateway lock holder and age, open upload intents and age, merge queue depth and oldest item, mount states with `stale`, pending fast-ack blocks, a `stuck` verdict with reason; audit coverage entry | int tests reproduce the `home-stuck-20261025` shapes (stale upload intent, held gateway lock, mount stuck `unmounting`) and get the matching reason; healthy volume → `ok`; p95 < 50 ms on a 10k-commit fixture |
| E6 | `feat/vold-flush-durability` | A guest `fsync` can be durable before the next commit | vold `mount.go` `OpFlush`/FUA: per-volume policy `commit` (today, default) \| `node` (fsync the epoch overlay's blocks dirtied since the last flush, then ack) \| `peer` (also put those blocks on L2 through the fast-ack upload path plus a flush manifest {generation, block→sha}); dirty-since-flush set; the commit-freeze write-back exemption kept | Go tests with a fake ublk queue and in-memory L2: under `peer`, after a flush returns 0 every block written before it plus the manifest is on L2 and rebuilds the image byte-identical; `commit` policy byte-for-byte unchanged (golden); flush latency benchmark reported for each level; vold suite green |

Evidence from the first evaluation pass (scratchpad):
`/private/tmp/claude-501/-Users-markokraemer-Projects-kortix-platinum/bad4c1ff-ff8e-4697-a905-79e4c96b212b/scratchpad/eval-root-restart-mounts.patch`
(hand to the stale-mount line),
`/private/tmp/claude-501/-Users-markokraemer-Projects-kortix-platinum/bad4c1ff-ff8e-4697-a905-79e4c96b212b/scratchpad/bp/bp.ts`
(input to the E3-relay spike, not an EXECUTE-NOW item),
`/private/tmp/claude-501/-Users-markokraemer-Projects-kortix-platinum/bad4c1ff-ff8e-4697-a905-79e4c96b212b/scratchpad/scripts/stale-base.ts`.

Not chosen for now: the root-volume restart (stale-mount line); mass-delete
guard and private-merge rules (wait for the stale-mount merge, same code);
key role gates and selectors (S3, 4–5 wk, not one week); the WebSocket relay
(spike first); the old E5 ledger (duplicates `sandbox_spawn_admit` and the
skip-lock flag; measure first); one-call boot from a reference (after the
lifecycle split).

## Execution log (2026-10-26)

Each item was built on its own branch from origin/main `d72c74017`, in its own
worktree (`/Users/markokraemer/Projects/kortix/platinum-<branch with / as ->`).
Each was reviewed, and the reviewer's fixes were committed locally on top.
**Nothing was pushed, deployed or promoted.** These rows record commit state
and local test results only. They say nothing about any environment.
Every verdict is **fix-then-ship**.

| Id | Branch | Commits (impl → review fix) | Local tests | Review findings fixed | Still open |
|---|---|---|---|---|---|
| E1 | `fix/vol-builddelta-reuse` | `6ee162580` → `0679c1bb7` | `TestMergeFoldDeleteThenRecreate` red on main, green on the branch (1.47.2 amd64 emulated). Table test = FullIndex. volimg/volgw/volseq/vold pass natively on arm64 trixie (pre-existing vold TempDir flake). Merge bench +2.3%/+2.9% vs main on a Mac | high: rename lost above the dirent scan cap (now falls back to a full rescan); medium: a re-diffed child dir turned its descendants into Del ops | Index check is a sampled signal, not a gate: a retry mints a new commit id. Pick a sticky sample, or ship with `PT_VOL_INDEX_CHECK_EVERY=-1`. Lossy indexes already on main need a re-index plan. Sampled-merge latency not measured. Bench on the recorded amd64 host (788/446 ms). First run of the `go-volfs-trixie` CI leg (`PT_BUILD_DOCKER_NETWORK`, amd64 runner pin) |
| E2 | `fix/platform-boot-clean-root` | `305d29259` → `8519fb976` | 12 CleanRoot/ResolveInRoot/RunSkeleton tests pass (golang:1.22, uid 1000). Real tmpfs (debian + s6 roots) passes with `SYS_ADMIN`. invm-agent vet/test, static build and guest-baseline guards pass | high: tmpfs `/run` hid old s6 env secrets from the snapshot scrub (now deleted before the mount); medium: symlink escape in `resolveInRoot`; low: the skeleton cap dropped image dirs | Dev host with `PT_PLATFORM_AGENT=1`: `findmnt /run`, `boot.json`, dockerd stale-pid repro (B13), s6 template, cold-boot fork |
| E3 | `fix/boot-env-vsock` | `50b61bbd6` → `0ae2555ae` | 12 host-agent bootenv/run_env tests, ptvol-audit (5 + 1 skip), cell/S3-forward, egress CA, secret-boot and egress tests pass. invm-agent passes apart from a test that also fails on main (`/dev/shm` noexec) | high: after a host-agent restart, CA and env could be written onto the volume root (now a jail marker); medium: the audit missed the live CA install copies | Existing commits keep `/etc/pt-env`, and pt-init re-exports it on every boot: rotate every audit hit, and decide on a disk cleanup. Boot-time processes start before `run_env` arrives, so the initramfs agent should fetch the env first. `PT_PLATFORM_AGENT=1` on every host that boots root volumes. Check that `/run/pt` survives entrypoints that remount `/run` |
| E4 | `feat/vol-share-fallback` | `156f6f318` → `085409339` | 35 int files: 158 pass, 0 fail, 2 skip (Bun 1.4.2, scratch PG16, both migration lanes). The new `volumes.shareFallback.int` passes 6/6. TS SDK passes 200, Python 22. tsc and OpenAPI check clean | high: with the default, the kill switch or a drain answered 409 to every node attach and create (now `flag_off`/`draining`/`not_implemented` fall back to private) | Behaviour change: with xnode off, a full replica host or a closing replica, a default node attach gets 409. Every node-share caller (PTXP) must set `share_fallback`. The cost of the `stale` query on long-lived git writers. `stale` false positives. The policy is not stored on the mount row |
| E5 | `feat/vol-health` | `979365c3c` → `c39c31e3c` | health unit + int + audit-coverage tests: 30 tests pass 3/3 runs. p95 4–9 ms on 10k commits. volgw `-race` passes. The new int test fails on the original code | medium: a stuck mount was blamed on the wrong command; low: the gateway probe swept plans; low: unindexed lost-block count | The 120 s lock threshold vs real merge times. Merge error strings reach customers. Live `probe: ok` only after the host-agent rollout. Run it on `vol_01M5PD59C5K87HMEHPDSXFVKKT` (needs prod read). Query plans at production size |
| E6 | `feat/vold-flush-durability` | `9402b3b96` → `50dc8c714` | vold `-race` (79 s) and ublk pass. Golden digest matches main. Epoch-switch mutant caught 3/3. amd64 build passes (golang:1.24, no FUSE) | high: `node` was claimed to survive a reboot, but Recover deletes the overlay (doc corrected: `node` = `commit` until Recover adopts it); medium: flush heads leaked; medium: untested epoch-switch rule | `peer` turns a slow L2/S3 into a guest EIO, which can remount the guest read-only. The 1 h pin and the S3 sweep put the manifest chain at risk. Recover adoption and S2 manifest replay not built. The per-level flush-latency benchmark still needs a real host. Off by default |

The stale-mount line (`fix/vol-stale-mount-merge`) and the root-volume restart
were left to their own line, as planned. E4 and E5 touch `vol/mounts.ts` and
`vol/health.ts` but not `volMountsForCommand`'s boot branches or `commits.ts`.

## What needs the author

| Needs | For |
|---|---|
| Merge and promote the stale-mount line once `staleMountMergeGaps.int.test.ts` is green, with the root-volume restart in it | the home data-loss row |
| Do **not** merge `fix/root-volume-boot-env` as is; keep only its guestfs-jail fix | S0 secret hygiene |
| Run the secret history audit's purge or quarantine, and rotate every value found | S0 |
| `PT_PLATFORM_AGENT=1` in Development, then Staging; reproduce dockerd-down-after-stop/start on a Development root-volume box | S2 first item |
| Node share on for one bench org in Development, then Staging | S1 baselines, S4 |
| `limits.spawn_skip_lock_unlimited_orgs` on in Development for measurement | S1, S7 |
| A Development KVM host and a 5-host leg for real-host gates | S2, S4, S6, S7, S10 |
| Provider power-off API access for fencing; decide self-fence lease TTL | S2 |
| A separate Postgres cluster for the sequencer; PITR and the restore drill on CP Postgres | S1, S8 |
| Production read access to diagnose `home-stuck-20261025` | confirms E5's reasons |
| Security decisions: who may forfeit an unflushed generation; secrets bindings on fork; derived-key depth | S0b, S2, S3 |
| Billing decisions: shared-byte attribution, hard spend stop, € per idle slot | S9, S10 |
| Every deploy and promotion; live proofs per `AGENTS.md` "Definition of done" | all |

## Open questions

1. Root durability default: does `peer` on roots cost less than the S1 numbers
   suggest (flush rate × dirty blocks), so it can be the default everywhere?
2. Slot boot (S10) vs warm restore of a shell snapshot: decided by the spike.
3. Service volumes in shared-fs: keep the S2 exclusive block mode, or add a
   `service` cell class in F3?
4. Session records on the home: one cell or per-agent cells (shared-fs open
   question 7)? The S6 append rule works with either.
5. Self-fence lease vs provider power-off as the primary fence on Scaleway;
   what detection false-positive rate is acceptable per host-month?

## Critique log

Three critiques of rev 1 (A: buildability and correctness, B: plan against
the code and team, C: user order). Each problem, and how rev 2 resolves it.

| # | Sev | Problem | Resolution |
|---|---|---|---|
| A1 | blocker | Done ("nothing acknowledged lost") is unreachable for block volumes: ublk `OpFlush` acks at once (`vold/mount.go:415`); S2 gate silently redefines RPO | Durability levels defined in Goal; S2 adds block `peer` (flush → NVMe + L2 + manifest); EXECUTE-NOW E6 builds the vold half; scorecard has an RPO column; S2 gate is pgbench + power-off, every committed txid present |
| A2 | blocker | Stale-mount fix incomplete at `6e74f5049` (two failing gaps); E1 repeats "row before the host has it" and keeps silent unflushed exclusion | S0: "given" is host-reported, reported-generation rule, `removed_copies` filtered; gate = `staleMountMergeGaps.int.test.ts` green; root restart folded into that line after gap 1; 409 `home_unflushed_elsewhere` instead of booting without the home |
| A3 | blocker | Merging `fix/root-volume-boot-env` writes secrets into content-addressed history; "scrub later" cannot undo it | Not merged as is (only the jail fix); env/CA over vsock to tmpfs moved to S0 (E3); history audit, purge/quarantine, rotation by the author |
| A4 | blocker | Cross-cell causality hole: a viewer can apply a worktree's index/HEAD before the gitdir's objects | S8 F2: dependency vector per op, applier withholds until cursors reach it; in the TLA+/P model; viewer `git status`/`fsck` loop gate |
| A5 | blocker | `.git/objects/**` "immutable" is wrong (commit-graph, midx, keep, tmp_*, mtime freshen); FETCH_HEAD has no lockfile and is per-worktree | S8 F3 class split as proposed; FETCH_HEAD/ORIG_HEAD/MERGE_* per worktree; gitfs scenario 4 adds fetch `--keep`, failed fetch, gc, maintenance |
| A6 | major | Sequencer on the CP database; F6 demoted to conditional; degraded mode silently lowers RPO | Own Postgres cluster with its own SLO; degraded `fsync` blocks/EIO by default, journal-ack opt-in shown as a lowered level; F6 required, dated (start 2027-06, ship 2027-09) |
| A7 | major | Silent shared→private fallback stays live until S5 F1 | `share_fallback`, `stale`, `share_effective` in S0 (E4); rule 2 |
| A8 | major | Platform-owned boot in S8 while S2 boot fixes need it | `PT_PLATFORM_AGENT` is S2's first item; clean root in `platformboot.go` (E2); contract in `/run/pt/boot.json`; slots and migration stay in S10 |
| A9 | major | S3 scales boxes before the org-wide key is contained | New S3 Containment (role gates, selectors, per-box derived key) before S7 horizontal; rule 7; route-table gate |
| A10 | major | Host-loss re-boot and forfeit have no fencing; partitions drop acked writes | Rule 6; S2 fencing (self-fence lease or power-off) before re-boot; forfeit only after fence, with L2 salvage and quarantined side commit; partition and false-positive gates |
| A11 | major | Session survival overstated; reruns of in-flight tool calls | Milestones restated; S6 Session: tool-call journal, no blind re-run of non-idempotent calls, "interrupted" shown |
| A12 | major | FUSE metadata tax for tsc/module resolution underestimated; dep layers still cross FUSE | Negative-entry caching in S4 (F1); F5 layers as virtio-blk erofs; cold non-holder tsc + Vite in the S4 gate; census counts negative lookups |
| A13 | major | Raw `git worktree add` defeats cells; conflict copies get committed | F4: Hub auto-cells mkdir under `.git/worktrees/` (hooks shim fallback); conflict copies to `.pt/conflicts/` excluded, from S4 |
| A14 | major | Ref transactions: thousands of serial strong ops per fetch | F3 batched lock grants and atomic multi-publish; "2k-ref fetch ≤ 2× local" gate; census counts ref ops per fetch/rebase (S1) |
| A15 | major | Service-data model contradicts across docs (Docker data box class) | S5 one mapping: named volumes and pt-postgres dirs are service volumes; image layers/rootfs box class; overrides the shared-fs row; suna Supabase box-kill gate |
| A16 | major | No read-after-write barrier for orchestrators | F2 sequencer-position tokens, `pt sync --wait`, passed in ptxp/SDK handoffs; swarm-suite test |
| A17 | major | vold fd handoff in F7 makes every roll an outage once `/work` is shared | Moved to S4 with crash reattach; gate: 0 ENOTCONN under install + status loop during a roll |
| A18 | major | S3 1,000-box gate only measures CP admission | S7 real-host leg (100+ boots, ≥ 5 hosts, S3 GET, L2 hit, TTFB); prewarm a precondition; 1,000-box gate labelled simulator-only |
| A19 | minor | Ledger hot row, recompute races, over-admission | Ledger only if needed; batch reservation in `sandbox_spawn_admit`; recompute under `FOR UPDATE` as correction delta; property test (S7) |
| A20 | minor | Inode-number reuse not covered by E2 | E1 keys on `(ino, i_generation)`; same-inode-reuse table cases |
| A21 | minor | A dead cursor pins the log | Cursor eviction past lag/byte budget, forced `jump`, host marked stale (S8 F2) |
| A22 | minor | In-create forks outside quota; failure storms pile up | Per-org pending-fork cap until S9 byte quota; reaping tested under a batch failure storm (S2 item) |
| A23 | minor | Slots per kernel, migration without block replication | Slots versioned by kernel, modules in initramfs; migration = commit, fence, attach, replicated only on S2 `peer` (S10) |
| A24 | minor | No DR for the authority; stale SHAs | S1 PITR, quarterly restore drill, head rebuild from `commit.json`; SHAs refreshed to `d72c74017` / `6e74f5049` |
| B1 | blocker | E1 built in parallel with the fix branch on the same function | Folded into the stale-mount line, built on its gap-1 resolution; e2e loss-shape test; named root-cause candidate in the scorecard |
| B2 | blocker | E1 keeps the silent `continue` for unflushed-elsewhere; waits only for the root's close | 409 `home_unflushed_elsewhere` or place on that host; wait for every rw mount's close (S0) |
| B3 | major | Platform-owned boot already exists and gates node share | Acknowledged in scorecard; S2 first item; clean root in `platformboot.go`; dependency table lists it for S4 |
| B4 | major | Old E5 duplicates `sandbox_spawn_admit` and the skip-lock flag; effort unrealistic | Removed from EXECUTE-NOW; S1 measures skip-lock; S7 batch reservation inside `sandbox_spawn_admit`, ledger conditional (+3 wk) |
| B5 | major | Wrong Bun baseline (1.4.3) | All acceptance on 1.4.2 with the floor check |
| B6 | major | E3 relay may not be buildable; 1013 closes regress UX | Spike on 1.4.2 first; flag-gated; shipped only with client resume-at-offset; out of EXECUTE-NOW |
| B7 | major | Headline milestone not delivered by S0–S4 | M1/M2/M3 restated with what holds; shared `/work` is S4 with node share and platform boot |
| B8 | major | No capacity or calendar; branch rot | Capacity table (3 eng at 70%, ≈ 15–17 months); two-branch rule; lifecycle split before create-path features; owners for new services |
| B9 | major | Security mis-ordered | S3 Containment before scale and before S4's shared workspace; S9 before multi-member F4+ |
| B10 | major | Done contradicts phases; forfeit drops acked writes unfenced | Durability levels per phase; RPO per row; forfeit fenced, generation bump, audit, author policy |
| B11 | major | No early protection for single-writer service data | S2 exclusive mount mode (never merged); S5 builds on it |
| B12 | minor | E4 forks unbounded; orphan forks on idempotent retries | Pending-fork cap; idempotency resolved before the fork, fork keyed by idempotency key (S2) |
| B13 | minor | tmpfs `/run` hides s6/`/var/run` content; E6 may not fix dockerd | E2 tests s6-overlay and Debian roots, symlink layouts; author reproduces the dockerd failure before claiming the fix |
| B14 | minor | arm64 claim, CI libext2fs, bench host, simulator-dependent gates | E1 targets amd64 with a trixie CI leg and a recorded bench host; simulator gates marked "after S1" |
| B15 | minor | Slots unpriced and unproven on the 6.8 guest | S10 starts with a 1–2 wk spike including € per idle slot |
| C1 | blocker | Shared `/work` comes 5th; milestone false | F1 split out as S4 right after S0–S3; node share on for a bench org; R27 on one node gate; milestone names the model |
| C2 | blocker | Per-box DB for ~100 wk; shared `/work` makes it diverge | S5 Workspace services right after S4: same-host network, internal DNS, one supervised Postgres/Docker per workspace on exclusive service volumes; Docker data decided |
| C3 | blocker | S2 boot fixes never reach existing references | Platform boot first in S2; fixes live in `platformboot.go`; contract-version migration; gate on a pre-S2 reference |
| C4 | major | Sessions fixed last and bundled with slots | Session record + resume moved to S6 with live resize; S10 keeps only slots and migration |
| C5 | major | Home stays privately merged with one line of defence | S0b mass-delete guard right after the fix merges; keyed-JSON and ordered append in the private merge; 6-agent home gate |
| C6 | major | No user-facing fix for the stuck-volume row | Volume health in S0 (E5) plus audited recovery routes; 30 s detection gate |
| C7 | major | S2 gate contradicts done; detection unbounded | Levels defined; `peer` in S2; detection-to-running ≤ 60 s in the gate |
| C8 | major | No fork semantics for a shared workspace | `fork {workspace: share \| branch \| snapshot}` in S4; CopySpec after the Workspace schema; worktree per session default in S4 |
| C9 | major | Machine drift ignored | S6 promote-to-reference from the root diff; optional tools volume; gate |
| C10 | major | E1 seam wrong against current main | Seam corrected: root start queues `sandbox.create` (`sandboxes.ts:1546`) into `mounts.ts:804`; restart marked in the existing payload, no colliding `boot` param; references refreshed. (C's suggestion to key on `op === 'sandbox.start'` does not match the code: the root start never sends it) |
| C11 | major | Per-box credentials too late | S3 per-box derived key over the S0 vsock env channel; S9 is a prerequisite for multi-member workspaces |
| C12 | minor | Horizontal over-weighted; 1,000-box gate unreachable on real tiers | S7 after M2; skip-lock + batch spawn first; real-tier 30-box gate; 1,000 simulator-only; ledger conditional |
| C13 | minor | Network items in the wrong order for PTXP | S5 takes N1 + internal DNS only; public names, overlay, SNI later |
| C14 | minor | No dependency graph | Dependency table and critical paths per milestone |
